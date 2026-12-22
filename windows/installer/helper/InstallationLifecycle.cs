using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Win32;

namespace DevStation.Launcher;

internal static partial class SetupHost
{
    private const string UninstallParent = @"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    private const string UninstallName = "{F38C34E1-67D9-471D-B659-4BBA88712C91}_is1";
    private const string PreviewName = "DevStation (Development Preview)";
    private const string ProductName = "Local Station";
    private const string LegacyProductName = "DevStation";
    private const string JournalName = "installation-transaction.json";

    private sealed record InstallJournal(Guid Id, string Destination, string Manifest, string Phase,
        bool Desktop, bool StartMenu, bool LegacyRecovery = false);
    private sealed record SafeResult(bool ok, string state);

    private static InstallJournal ReadInstallJournal(JsonElement frame) =>
        frame.TryGetProperty("legacyRecovery", out _)
            ? StrictJson.Read<InstallJournal>(frame, "id", "destination", "manifest", "phase", "desktop", "startMenu", "legacyRecovery")
            : StrictJson.Read<InstallJournal>(frame, "id", "destination", "manifest", "phase", "desktop", "startMenu");


    private static async Task<object> InstallAsync(string operation, JsonElement request, ConfigurationStore store,
        string sid, CancellationToken stop)
    {
        string scope = Path.GetFileName(store.Root);
        bool fixture = scope.StartsWith("DevStation.StageD.", StringComparison.Ordinal);
        string uninstallName = fixture ? scope + "_is1" : UninstallName;
        string displayName = fixture ? scope : ProductName;
        using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var registry = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64);
        using var currentKey = registry.OpenSubKey(UninstallParent + "\\" + uninstallName);
        using var machineKey = machine.OpenSubKey(UninstallParent + "\\" + uninstallName);
        if (operation == "install-prerequisites")
        {
            StrictJson.Fields(request, "operation");
            _ = ChromeLauncher.Find(Path.Combine(store.Root, "Browser"), 7700);
            if (PrivateFiles.Exists(Path.Combine(store.JournalRoot, "activation.json")) || store.HasLegacy || machineKey is not null ||
                ((currentKey is not null || store.HasCurrent || !fixture && PrivateFiles.Exists(store.Root)) &&
                    !PrivateFiles.Exists(Path.Combine(store.JournalRoot, JournalName))))
                throw new SetupFailure("EXISTING_INSTALLATION");
            return new SafeResult(true, "prerequisites");
        }

        bool publish = operation == "install-publish";
        bool recover = operation is "install-legacy-preview" or "install-legacy-configure";
        bool configure = operation is "install-configure" or "install-legacy-configure";
        bool abandon = operation == "install-abandon";
        if (!publish && !configure && !abandon && operation != "install-preview" && !recover) throw new SetupFailure("INVALID_OPERATION");
        string[] common = ["operation", "destination", "manifestSha256"];
        string[] preview = recover ? ["archive", "archiveSha256", "legacyRecovery"] : ["archive", "archiveSha256"];
        bool testPause = fixture && request.TryGetProperty("testPause", out _);
        StrictJson.Fields(request, publish ? (testPause ? [..common, "uninstaller", "version", "testPause"] :
            [..common, "uninstaller", "version"]) :
            abandon ? [..common, "archive", "archiveSha256"] :
            configure ? [..common, ..preview, "desktop", "startMenu"] : [..common, ..preview]);

        string destination = Canonical(request, "destination");
        string root = destination;
        string digest = Digest(request, "manifestSha256");
        string parent = Path.GetDirectoryName(destination)!;
        string profile = SafePaths.Canonical(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
        if (!Below(destination, profile) || (fixture ? !Below(destination, Path.Combine(store.Root, "Programs")) : Below(destination, store.Root)) || Below(store.Root, destination) ||
            destination.Equals(store.Root, StringComparison.OrdinalIgnoreCase))
            throw new SetupFailure("UNSAFE_RUNTIME_PATH");
        var drive = new DriveInfo(Path.GetPathRoot(destination)!);
        if (drive.DriveType != DriveType.Fixed || drive.DriveFormat != "NTFS")
            throw new SetupFailure("UNSAFE_RUNTIME_PATH");
        using var existingParent = PinExisting(parent);
        string journalPath = Path.Combine(store.JournalRoot, JournalName);
        if (machineKey is not null || store.HasLegacy || PrivateFiles.Exists(Path.Combine(store.JournalRoot, "activation.json")) ||
            (!PrivateFiles.Exists(journalPath) && (currentKey is not null || store.HasCurrent || !fixture && PrivateFiles.Exists(store.Root))))
            throw new SetupFailure("EXISTING_INSTALLATION");
        if (!publish && !abandon) _ = ChromeLauncher.Find(Path.Combine(store.Root, "Browser"), 7700);

        store.EnsureLayout();
        using var lease = new MaintenanceChannel.Lease(store);
        var recovery = recover ? request.GetProperty("legacyRecovery") : default;
        Guid? recoveredId = recover ? LegacyRecoveryId(recovery) : null;
        bool journalExists = PrivateFiles.Exists(journalPath);
        InstallJournal journal;
        if (journalExists)
        {
            using var frame = JsonDocument.Parse(store.Files.Read(journalPath, 8192));
            journal = ReadInstallJournal(frame.RootElement);
            if (journal.Phase == "cancelled")
            {
                if (journal.Id == Guid.Empty || store.HasCurrent || currentKey is not null ||
                    PrivateFiles.Exists(StagePath(journal)) ||
                    PrivateFiles.Exists(Path.Combine(store.JournalRoot, "provisioning.json")) ||
                    PrivateFiles.Exists(Path.Combine(store.JournalRoot, "pending.bin")))
                    throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
                if (abandon) return new SafeResult(true, "cancelled");
                if (configure || publish || Directory.Exists(destination) && Directory.EnumerateFileSystemEntries(destination).Any())
                    throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
                journal = new(recoveredId ?? Guid.NewGuid(), destination, digest, "staging", false, false, recover);
                Save(journal);
            }
            if (journal.Id == Guid.Empty || journal.Manifest != digest || journal.Phase is not
                ("staging" or "staged" or "configuring" or "placing" or "ready" or "publishing"))
                throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
            if (!publish && (journal.LegacyRecovery != recover || recover && recoveredId != journal.Id))
                throw new SetupFailure("BACKUP_BINDING_MISMATCH");
            bool sameLocation = journal.Destination.Equals(destination, StringComparison.OrdinalIgnoreCase);
            if (abandon || !sameLocation)
            {
                bool canDiscard = journal.Phase is "staging" or "staged" && !store.HasCurrent && currentKey is null &&
                    !PrivateFiles.Exists(Path.Combine(store.JournalRoot, "provisioning.json")) &&
                    !PrivateFiles.Exists(Path.Combine(store.JournalRoot, "pending.bin"));
                if (!canDiscard || (abandon && !sameLocation) || (!abandon && (publish || configure)))
                    throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
                string previous = StagePath(journal);
                if (PrivateFiles.Exists(previous))
                {
                    store.Files.RequireDirectory(previous);
                    using var archive = OpenArchive(request, stop);
                    await DeleteExtraction(archive.Name, previous, stop);
                }
                journal = journal with { Destination = destination, Phase = abandon ? "cancelled" : "staging" };
                Save(journal);
                if (abandon)
                {
                    return new SafeResult(true, "cancelled");
                }
            }
        }
        else
        {
            if (publish || configure || abandon || store.HasCurrent || Directory.Exists(destination) &&
                Directory.EnumerateFileSystemEntries(destination).Any())
                throw new SetupFailure("EXISTING_INSTALLATION");
            journal = new(recoveredId ?? Guid.NewGuid(), destination, digest, "staging", false, false, recover);
            Save(journal);
        }
        var executable = Path.Combine(root, "DevStation.exe");
        if (currentKey is not null && (journal.Phase != "publishing" ||
            currentKey.GetValue("DevStationInstallationId") as string != journal.Id.ToString("N")))
            throw new SetupFailure("EXISTING_INSTALLATION");
        if (PrivateFiles.Exists(destination))
        {
            SafePaths.Verify(destination, directory: true);
            if (journal.Phase is "staging" or "staged" or "configuring" && Directory.EnumerateFileSystemEntries(destination).Any())
                throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
        }

        string stage = StagePath(journal);
        if (publish)
        {
            if (journal.Phase is not ("ready" or "publishing")) throw new SetupFailure("INSTALLATION_NOT_READY");
            VerifyInventory(root, digest, installed: true, stop: stop);
            var registration = RequireRegistration();
            string candidatePath = Path.Combine(store.JournalRoot, "candidate.json");
            var binding = InstallationActivation.For(registration, digest);
            if (!PrivateFiles.Exists(candidatePath) || InstallationActivation.Read(store, "candidate.json") != binding ||
                PrivateFiles.Exists(Path.Combine(store.Root, "State", "instance.json")))
                throw new SetupFailure("INSTALLATION_NOT_READY");
            string uninstaller = Canonical(request, "uninstaller");
            if (!Path.GetDirectoryName(uninstaller)!.Equals(Path.Combine(destination, "Maintenance"), StringComparison.OrdinalIgnoreCase) ||
                !System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(uninstaller), @"\Aunins[0-9]{3}\.exe\z"))
                throw new SetupFailure("UNSAFE_RUNTIME_PATH");
            SafePaths.Verify(uninstaller);
            SafePaths.Verify(Path.ChangeExtension(uninstaller, ".dat"));
            string version = StrictJson.Text(request, "version", 32);
            ReleaseVersion.Parse(version);
            journal = journal with { Phase = "publishing" };
            Save(journal);
            PublishRegistration(registry, journal, uninstaller, executable, version, uninstallName, displayName);
            if (testPause && request.GetProperty("testPause").GetString() == "registration") await PauseFixture();
            if (journal.Desktop) PublishLink(store, journal.Id, Environment.SpecialFolder.DesktopDirectory, executable, displayName);
            if (testPause && request.GetProperty("testPause").GetString() == "desktop") await PauseFixture();
            if (journal.StartMenu) PublishLink(store, journal.Id, Environment.SpecialFolder.Programs, executable, displayName);
            SaveInstalledManifest(store, root, digest);
            store.Files.Publish(Path.Combine(store.JournalRoot, "activation.json"), StrictJson.Write(binding), replace: false);
            return new SafeResult(true, "installed");
        }

        string package = journal.Phase is "staging" or "staged" or "configuring" ? stage : root;
        if (journal.Phase == "staging")
        {
            using var archiveFile = OpenArchive(request, stop);
            Directory.CreateDirectory(parent);
            using var pins = new DirectoryPins(parent);
            if (PrivateFiles.Exists(stage))
            {
                store.Files.RequireDirectory(stage);
                await DeleteExtraction(archiveFile.Name, stage, stop);
            }
            store.Files.EnsureDirectory(stage);
            await RunSystemTar(archiveFile.Name, stage, stop);
            VerifyInventory(stage, digest, stop: stop);
            journal = journal with { Phase = "staged" };
            Save(journal);
        }
        else if (journal.Phase is "staged" or "configuring")
        {
            store.Files.RequireDirectory(package);
            VerifyInventory(package, digest, stop: stop);
        }

        if (!store.HasCurrent && PrivateFiles.Exists(Path.Combine(store.Root, "State", "instance.json")))
            throw new SetupFailure("OWNERSHIP_UNCERTAIN");
        if (!configure) return new SafeResult(true, store.HasCurrent ? "resume" : "verified");

        if (journal.Phase is "staged" or "configuring")
        {
            ReportPackageProgress(4);
            if (request.GetProperty("desktop").GetBoolean()) RequireVacantLink(Environment.SpecialFolder.DesktopDirectory, displayName);
            if (request.GetProperty("startMenu").GetBoolean()) RequireVacantLink(Environment.SpecialFolder.Programs, displayName);
            journal = journal with { Phase = "configuring" };
            Save(journal);
            if (!store.HasCurrent)
            {
                using var web = Listen(7700);
                using var daemon = Listen(7701);
                var registration = new Registration(3, journal.Id, root,
                    ((System.Net.IPEndPoint)web.LocalEndpoint).Port, ((System.Net.IPEndPoint)daemon.LocalEndpoint).Port, Guid.NewGuid());
                using var configurationLease = store.Lock();
                if (recover)
                    await CommitLegacyRecoveryAsync(recovery, store, journal.Id, root, package, digest, registration.WebPort, registration.DaemonPort, stop);
                else store.Commit(registration, null, Token(), Key());
            }

            var current = store.Read();
            var registrationForSetup = RequireRegistration();
            var identity = LogonIdentity.Current();
            var config = new LauncherConfiguration(store.Root,
                new(registrationForSetup.InstallationId, root, registrationForSetup.WebPort, registrationForSetup.DaemonPort,
                    registrationForSetup.LegacyDatabase, registrationForSetup.Generation, registrationForSetup.NativeSqlite),
                new(registrationForSetup.LegacyDatabase?.Url(current.Secrets.RuntimePassword!) ?? "",
                    current.Secrets.DaemonAuthToken, current.Secrets.EnvironmentEncryptionKey), current.CaFile);
            using var fence = await MaintenanceWriterFence.AcquireAsync(store, config, identity, lease, stop);
            if (recover)
                await MigrateLegacySqliteAsync(store, current, config, fence, package, digest,
                    StrictJson.Text(recovery, "username", 63), SecretText(recovery, "password", 4096), stop);
            else
                await InitializeNativeSqliteAsync(store, current, fence, package, digest, stop);
        }
        var prepared = RequireRegistration();
        if (journal.Phase != "publishing")
        {
            journal = journal with { Phase = "placing", Desktop = request.GetProperty("desktop").GetBoolean(),
                StartMenu = request.GetProperty("startMenu").GetBoolean() };
            Save(journal);
        }
        if (PrivateFiles.Exists(stage))
        {
            store.Files.EnsureDirectory(root);
            using var pins = new DirectoryPins(root);
            store.Files.RequireDirectory(stage);
            VerifyInventory(root, digest, installed: true, stage, stop);
            using (var stagePins = new DirectoryPins(stage))
            {
                foreach (string entry in Directory.GetFileSystemEntries(stage))
                {
                    string target = Path.Combine(root, Path.GetFileName(entry));
                    await RuntimePlacement.MoveAsync(entry, target, stop);
                }
            }
            Directory.Delete(stage);
        }
        store.Files.RequireDirectory(root);
        VerifyInventory(root, digest, installed: true, stop: stop);
        var candidate = InstallationActivation.For(prepared, digest);
        store.Files.Publish(Path.Combine(store.JournalRoot, "candidate.json"), StrictJson.Write(candidate), replace: true);
        ReportPackageProgress(5);
        long ready = await ProbeAsync(store, executable, stop);
        if (journal.Phase != "publishing") Save(journal with { Phase = "ready" });
        return new { ok = true, state = "runtime-ready", readinessMilliseconds = ready };

        Registration RequireRegistration()
        {
            var registration = store.Read().Registration;
            if ((!registration.NativeSqlite && !recover && !publish) || registration.InstallationId != journal.Id ||
                !registration.RuntimeRoot.Equals(root, StringComparison.OrdinalIgnoreCase))
                throw new SetupFailure("CONFIGURATION_CONFLICT");
            return registration;
        }

        void Save(InstallJournal value) => store.Files.Publish(journalPath, StrictJson.Write(value), replace: PrivateFiles.Exists(journalPath));
        async Task PauseFixture()
        {
            await Task.Delay(TimeSpan.FromSeconds(90), stop);
            throw new SetupFailure("FIXTURE_INTERRUPTION_EXPIRED");
        }
    }

    private static async Task InitializeNativeSqliteAsync(ConfigurationStore store, ConfigurationGeneration current,
        MaintenanceWriterFence fence, string package, string digest, CancellationToken stop)
    {
        Guid id = current.Registration.InstallationId;
            var sqlite = new SqliteInstallationState(store, native: true);
            var generation = Guid.NewGuid();
            var selected = sqlite.Begin(fence, new(new(id, generation, SqliteInstallationState.NativeFingerprint(id)), generation));
            if (sqlite.HasSealedSelection)
                _ = sqlite.Read(id);
            else
            {
                string dbRoot = sqlite.PrepareDirectory(fence, selected.Slot);
                using var pins = new DirectoryPins(dbRoot);
                var result = await new ProvisioningClient(package, digest).CallAsync("sqlite-init",
                    new { root = dbRoot, identity = selected.Binding, key = current.Secrets.EnvironmentEncryptionKey },
                    checkpoint =>
                    {
                        fence.RequireHeld(store);
                        StrictJson.Fields(checkpoint, "action");
                        if (StrictJson.Text(checkpoint, "action", 24) != "fence") throw new SetupFailure("PROVISIONER_PROTOCOL");
                    }, stop);
                if (!result.GetProperty("ok").GetBoolean()) throw new SetupFailure("SQLITE_RECOVERY_REQUIRED");
                sqlite.Publish(fence, selected);
            }
    }

    private static async Task<object> ProvisionLauncherFixtureAsync(JsonElement request, ConfigurationStore store, Guid id, CancellationToken stop)
    {
        StrictJson.Fields(request, "runtimeRoot", "webPort", "daemonPort");
        if (id == Guid.Empty || PrivateFiles.Exists(store.Root)) throw new InvalidDataException();
        string package = Canonical(request, "runtimeRoot");
        string digest = InstallationActivation.ManifestDigest(package);
        VerifyInventory(package, digest, stop: stop);
        var registration = new Registration(3, id, package, request.GetProperty("webPort").GetInt32(),
            request.GetProperty("daemonPort").GetInt32(), Guid.NewGuid());
        store.EnsureLayout();
        using var setup = new MaintenanceChannel.Lease(store);
        using (store.Lock()) store.Commit(registration, null, Token(), Key());
        var current = store.Read();
        var config = new LauncherConfiguration(store.Root,
            new(id, package, registration.WebPort, registration.DaemonPort, null, registration.Generation, true),
            new("", current.Secrets.DaemonAuthToken, current.Secrets.EnvironmentEncryptionKey));
        using (var fence = await MaintenanceWriterFence.AcquireAsync(store, config, LogonIdentity.Current(), setup, stop))
            await InitializeNativeSqliteAsync(store, current, fence, package, digest, stop);
        store.Files.Publish(Path.Combine(store.JournalRoot, "activation.json"),
            StrictJson.Write(InstallationActivation.For(registration, digest)), false);
        return new SafeResult(true, "verified");
    }

    private static string StagePath(InstallJournal journal) =>
        Path.Combine(Path.GetDirectoryName(journal.Destination)!, ".ds-" + journal.Id.ToString("N")[..12]);

    private static FileStream OpenArchive(JsonElement request, CancellationToken stop = default)
    {
        // Inno's temporary directory can use an 8.3 path. Normalize it before verification.
        string archive = SafePaths.Canonical(StrictJson.Text(request, "archive", 1024));
        SafePaths.Verify(archive);
        var file = File.OpenRead(archive);
        try
        {
            ReportPackageProgress(1);
            int lastPercent = 0;
            long length = file.Length;
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            if (length == 0 || HashPackageFile(file, length, hash, new byte[256 * 1024], stop, read =>
                {
                    int percent = (int)Math.Min(100, read * 100 / length);
                    if (percent == lastPercent) return;
                    ReportPackageProgress(1, percent);
                    lastPercent = percent;
                }) != Digest(request, "archiveSha256"))
                throw new SetupFailure("PACKAGE_INTEGRITY");
            return file;
        }
        catch { file.Dispose(); throw; }
    }

    private static DirectoryPins PinExisting(string directory)
    {
        while (!PrivateFiles.Exists(directory))
            directory = Path.GetDirectoryName(directory) ?? throw new IOException();
        return new DirectoryPins(directory);
    }

    private static string HashPackageFile(FileStream stream, long length, IncrementalHash hash, byte[] buffer,
        CancellationToken stop, Action<long>? report = null)
    {
        long processed = 0;
        while (processed < length)
        {
            stop.ThrowIfCancellationRequested();
            int read = stream.Read(buffer.AsSpan(0, (int)Math.Min(buffer.Length, length - processed)));
            if (read == 0) throw new SetupFailure("PACKAGE_INTEGRITY");
            hash.AppendData(buffer, 0, read);
            processed += read;
            report?.Invoke(processed);
        }
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    private static void VerifyInventory(string root, string digest, bool installed = false, string? stage = null,
        CancellationToken stop = default)
    {
        stop.ThrowIfCancellationRequested();
        ReportPackageProgress(3);
        using var pins = new DirectoryPins(root);
        using var stagePins = stage is null ? null : new DirectoryPins(stage);
        string manifestRoot = stage is not null && File.Exists(Path.Combine(stage, "runtime-manifest.json")) ? stage : root;
        if (InstallationActivation.ManifestDigest(manifestRoot) != digest) throw new SetupFailure("PACKAGE_INTEGRITY");
        using var manifest = JsonDocument.Parse(SafePaths.ReadBounded(Path.Combine(manifestRoot, "runtime-manifest.json"), 16 * 1024 * 1024));
        var entries = manifest.RootElement.GetProperty("files").EnumerateArray()
            .ToDictionary(item => item.GetProperty("path").GetString()!, StringComparer.Ordinal);
        int total = entries.Count;
        int lastPercent = 0;
        byte[] buffer = new byte[256 * 1024];
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var topLevel = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        Check(root, installed);
        if (stage is not null) Check(stage, false);
        if (entries.Count != 0) throw new SetupFailure("PACKAGE_INTEGRITY");

        void Check(string tree, bool skipMaintenance)
        {
        var directories = new Stack<string>();
        directories.Push(tree);
        while (directories.TryPop(out var directory))
        {
            using var directoryPin = directory == tree ? null :
                PrivateFiles.OpenChecked(directory, true, 0x80, FileShare.ReadWrite);
            foreach (var item in new DirectoryInfo(directory).EnumerateFileSystemInfos())
            {
                stop.ThrowIfCancellationRequested();
                var attributes = item.Attributes;
                string file = item.FullName;
                if (attributes.HasFlag(FileAttributes.ReparsePoint)) throw new SetupFailure("PACKAGE_INTEGRITY");
                if (directory == tree && !topLevel.Add(Path.GetFileName(file))) throw new SetupFailure("PACKAGE_INTEGRITY");
                if (directory == tree && skipMaintenance && Path.GetFileName(file) == "Maintenance")
                {
                    if (!attributes.HasFlag(FileAttributes.Directory)) throw new SetupFailure("PACKAGE_INTEGRITY");
                    continue;
                }
                if (attributes.HasFlag(FileAttributes.Directory)) { directories.Push(file); continue; }
                string relative = Path.GetRelativePath(tree, file).Replace('\\', '/');
                if (relative == "runtime-manifest.json") continue;
                if (!entries.Remove(relative, out var entry)) throw new SetupFailure("PACKAGE_INTEGRITY");
                using var stream = new FileStream(PrivateFiles.OpenChecked(file, false, 0x80000000, FileShare.Read), FileAccess.Read);
                long size = entry.GetProperty("size").GetInt64();
                if (stream.Length != size ||
                    HashPackageFile(stream, size, hash, buffer, stop) != entry.GetProperty("sha256").GetString())
                    throw new SetupFailure("PACKAGE_INTEGRITY");
                int percent = (total - entries.Count) * 100 / total;
                if (percent != lastPercent)
                {
                    ReportPackageProgress(3, percent);
                    lastPercent = percent;
                }
            }
        }
        }
    }

    private static async Task DeleteExtraction(string archive, string folder, CancellationToken stop)
    {
        ReportPackageProgress(6);
        var start = ChildStart(Path.Combine(Environment.SystemDirectory, "tar.exe"));
        foreach (string argument in new[] { "-tf", archive }) start.ArgumentList.Add(argument);
        using var child = Process.Start(start) ?? throw new IOException();
        using var cancel = stop.Register(() => StopChild(child));
        var expected = new HashSet<string>(StringComparer.Ordinal);
        var diagnostics = child.StandardError.BaseStream.CopyToAsync(Stream.Null, stop);
        while (await child.StandardOutput.ReadLineAsync(stop) is { } line)
        {
            if (!line.StartsWith("./", StringComparison.Ordinal)) throw new SetupFailure("PACKAGE_INTEGRITY");
            for (string? path = line[2..].Replace('/', '\\'); path is { Length: > 0 }; path = Path.GetDirectoryName(path))
                expected.Add(path);
        }
        await Task.WhenAll(diagnostics, child.WaitForExitAsync(stop));
        if (child.ExitCode != 0) throw new SetupFailure("PACKAGE_INTEGRITY");
        var verified = new List<(string Path, bool Directory)>();
        void Inspect(string directory)
        {
            foreach (string item in Directory.EnumerateFileSystemEntries(directory))
            {
                stop.ThrowIfCancellationRequested();
                var attributes = File.GetAttributes(item);
                if (attributes.HasFlag(FileAttributes.ReparsePoint) || !expected.Contains(Path.GetRelativePath(folder, item)))
                    throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
                bool isDirectory = attributes.HasFlag(FileAttributes.Directory);
                if (isDirectory) Inspect(item);
                else PrivateFiles.OpenChecked(item, false, 0x80, FileShare.ReadWrite).Dispose();
                verified.Add((item, isDirectory));
            }
        }
        Inspect(folder);
        foreach (var item in verified)
        {
            stop.ThrowIfCancellationRequested();
            if (item.Directory) Directory.Delete(item.Path); else File.Delete(item.Path);
        }
        Directory.Delete(folder);
    }

    private static ProcessStartInfo ChildStart(string exe)
    {
        var start = new ProcessStartInfo(exe) { UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardError = true, RedirectStandardOutput = true,
            WorkingDirectory = Path.GetDirectoryName(exe)! };
        start.Environment.Clear();
        foreach (var pair in LauncherConfiguration.StandardEnvironment()) start.Environment.Add(pair.Key, pair.Value);
        return start;
    }

    private static async Task RunSystemTar(string archive, string stage, CancellationToken stop)
    {
        ReportPackageProgress(2);
        var start = ChildStart(Path.Combine(Environment.SystemDirectory, "tar.exe"));
        foreach (string value in new[] { "-xf", archive, "-C", stage }) start.ArgumentList.Add(value);
        using var child = Process.Start(start) ?? throw new IOException();
        using var cancel = stop.Register(() => StopChild(child));
        await Task.WhenAll(child.StandardError.BaseStream.CopyToAsync(Stream.Null, stop),
            child.StandardOutput.BaseStream.CopyToAsync(Stream.Null, stop), child.WaitForExitAsync(stop));
        if (child.ExitCode != 0) throw new SetupFailure("PACKAGE_EXTRACTION");
    }

    private static async Task<long> ProbeAsync(ConfigurationStore store, string executable, CancellationToken stop)
    {
        long started = Stopwatch.GetTimestamp();
        byte[] nonce = RandomNumberGenerator.GetBytes(32);
        string path = Path.Combine(store.JournalRoot, "probe.bin");
        store.Files.Publish(path, nonce, replace: true);
        try
        {
            var start = ChildStart(executable);
            start.ArgumentList.Add("--installation-probe");
            using var child = Process.Start(start) ?? throw new IOException();
            using var cancel = stop.Register(() => StopChild(child));
            await child.StandardInput.BaseStream.WriteAsync(nonce, stop);
            child.StandardInput.Close();
            var diagnostic = child.StandardError.ReadToEndAsync(stop);
            await Task.WhenAll(diagnostic, child.StandardOutput.BaseStream.CopyToAsync(Stream.Null, stop),
                child.WaitForExitAsync(stop));
            if (child.ExitCode != 0)
            {
                string status = (await diagnostic).Trim();
                const string prefix = "DEVSTATION_LAUNCHER ";
                string code = status.StartsWith(prefix, StringComparison.Ordinal) ? status[prefix.Length..] : "";
                throw new SetupFailure(System.Text.RegularExpressions.Regex.IsMatch(code, @"\A[A-Z_]{1,64}\z") ? code : "READINESS_FAILED");
            }
            return (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(nonce);
            File.Delete(path);
        }
    }

    private static void StopChild(Process child)
    {
        try { if (!child.HasExited) child.Kill(); }
        catch (InvalidOperationException) { }
    }

    private static void PublishRegistration(RegistryKey registry, InstallJournal journal, string uninstaller,
        string executable, string version, string uninstallName, string displayName)
    {
        using var parent = registry.CreateSubKey(UninstallParent);
        string id = journal.Id.ToString("N");
        var values = new Dictionary<string, object>
        {
            ["DevStationInstallationId"] = id, ["DisplayName"] = displayName, ["DisplayVersion"] = version,
            ["Publisher"] = displayName == ProductName ? ProductName : LegacyProductName, ["InstallLocation"] = journal.Destination, ["DisplayIcon"] = executable,
            ["UninstallString"] = "\"" + uninstaller + "\"", ["NoModify"] = 1, ["NoRepair"] = 1
        };
        using var existing = parent.OpenSubKey(uninstallName);
        if (existing is not null)
        {
            if (existing.GetValueNames().Length != values.Count || existing.SubKeyCount != 0 ||
                values.Any(pair => !Equals(existing.GetValue(pair.Key), pair.Value)))
                throw new SetupFailure("EXISTING_INSTALLATION");
            return;
        }
        string temporary = "DevStation.pending." + id;
        using (var pending = parent.CreateSubKey(temporary))
        {
            if (pending.SubKeyCount != 0 || pending.GetValueNames().Any(name =>
                !values.TryGetValue(name, out var expected) || !Equals(pending.GetValue(name), expected)))
                throw new SetupFailure("EXISTING_INSTALLATION");
            foreach (var pair in values) pending.SetValue(pair.Key, pair.Value);
            pending.Flush();
        }
        if (RegRenameKey(parent.Handle, temporary, uninstallName) != 0)
            throw new SetupFailure("REGISTRATION_FAILED");
        parent.Flush();
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int RegRenameKey(Microsoft.Win32.SafeHandles.SafeRegistryHandle key, string oldName, string newName);

    private static void PublishLink(ConfigurationStore store, Guid id, Environment.SpecialFolder folder, string executable, string displayName)
    {
        string directory = Environment.GetFolderPath(folder);
        using var pins = new DirectoryPins(directory);
        string link = Path.Combine(directory, displayName + ".lnk");
        string local = Path.Combine(store.JournalRoot, id.ToString("N") + "." + folder + ".lnk");
        try
        {
            if (!PrivateFiles.Exists(link) && !PrivateFiles.Exists(local))
                InstalledShortcut.Create(local, executable, id);
            if (!PrivateFiles.Exists(link))
            {
                RequireMatch(local);
                // Same-volume rename only. The source stays intact if a redirected folder cannot be published atomically.
                if (!MoveFileEx(local, link, 8)) throw new SetupFailure("SHORTCUT_PUBLICATION_FAILED");
            }
            RequireMatch(link);
        }
        catch (COMException) { throw new SetupFailure("SHORTCUT_PUBLICATION_FAILED"); }

        void RequireMatch(string file)
        {
            SafePaths.Verify(file);
            if (!InstalledShortcut.Matches(file, executable, id)) throw new SetupFailure("SHORTCUT_CONFLICT");
        }
    }

    private static void RequireVacantLink(Environment.SpecialFolder folder, string displayName)
    {
        string directory = Environment.GetFolderPath(folder);
        using var pins = new DirectoryPins(directory);
        if (PrivateFiles.Exists(Path.Combine(directory, displayName + ".lnk"))) throw new SetupFailure("SHORTCUT_CONFLICT");
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool MoveFileEx(string existing, string destination, uint flags);
}
