using System.Security.Cryptography;
using System.Text.Json;
using System.Diagnostics;
using Microsoft.Win32;

namespace DevStation.Launcher;

internal static partial class SetupHost
{
    private sealed record MaintenanceJournal(Guid Id, Guid Generation, string Operation, string Phase, string OldManifest,
        string NewManifest, string OldVersion, string NewVersion, Guid Work, bool Desktop, bool StartMenu);
    private sealed record RetainedInstallation(InstallationActivation Binding, string Version, bool Desktop, bool StartMenu);
    private static readonly string[] JournalFields =
        ["id", "generation", "operation", "phase", "oldManifest", "newManifest", "oldVersion", "newVersion", "work", "desktop", "startMenu"];

    private static async Task<object> MaintainAsync(string operation, JsonElement request, ConfigurationStore store, CancellationToken stop)
    {
        long started = Stopwatch.GetTimestamp();
        bool detect = operation == "maint-detect";
        bool preview = operation == "maint-preview";
        bool remove = operation == "maint-uninstall";
        bool publish = operation == "maint-publish";
        bool replace = operation == "maint-replace";
        if (!detect && !preview && !remove && !publish && !replace) throw new SetupFailure("INVALID_OPERATION");
        string scope = Path.GetFileName(store.Root);
        bool fixture = scope.StartsWith("DevStation.StageD.", StringComparison.Ordinal);
        string? fixtureCheckpoint = fixture && replace && request.TryGetProperty("testPause", out var hook) ? hook.GetString() : null;
        string[] replacementFields = ["operation", "destination", "manifestSha256", "version", "archive", "archiveSha256", "confirmation", "action"];
        if (replace && request.TryGetProperty("legacyAuthorization", out _)) replacementFields = [..replacementFields, "legacyAuthorization"];
        StrictJson.Fields(request, detect ? ["operation", "version"] :
            preview ? ["operation", "destination"] :
            remove ? ["operation", "destination", "confirmation"] :
            publish ? ["operation", "destination", "manifestSha256", "uninstaller", "version"] :
            fixtureCheckpoint is "evacuated" or "readiness-failure" ? [..replacementFields, "testPause"] : replacementFields);
        string uninstallName = fixture ? scope + "_is1" : UninstallName;
        string registryPath = UninstallParent + "\\" + uninstallName;
        using var registry = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64);
        using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var machineKey = machine.OpenSubKey(registryPath);
        if (machineKey is not null || store.HasLegacy) throw new SetupFailure("EXISTING_INSTALLATION");
        using var existing = registry.OpenSubKey(registryPath);
        // Existing DevStation registrations and owned shortcuts keep their name during an in-place upgrade.
        string? registeredName = existing?.GetValue("DisplayName") as string;
        string displayName = fixture ? scope : registeredName is PreviewName or LegacyProductName ? registeredName : ProductName;
        if (!store.HasCurrent && detect) return new SafeResult(true, "fresh");
        if (!store.HasCurrent) throw new SetupFailure("EXISTING_INSTALLATION");
        string journalPath = Path.Combine(store.JournalRoot, MaintenanceChannel.JournalName);
        string activationPath = Path.Combine(store.JournalRoot, "activation.json");
        string retainedPath = Path.Combine(store.JournalRoot, "retained-installation.json");

        var current = store.Read();
        var registration = current.Registration;
        string root = registration.RuntimeRoot;
        string executable = Path.Combine(root, "DevStation.exe");
        string parent = Path.GetDirectoryName(root)!;
        var identity = LogonIdentity.Current();
        var config = new LauncherConfiguration(store.Root,
            new(registration.InstallationId, root, registration.WebPort, registration.DaemonPort,
                registration.LegacyDatabase, registration.Generation, registration.NativeSqlite),
            new(registration.LegacyDatabase?.Url(current.Secrets.RuntimePassword!) ?? "", current.Secrets.DaemonAuthToken,
                current.Secrets.EnvironmentEncryptionKey), current.CaFile);
        var instances = new InstanceStore(config, identity);
        if (!detect && Canonical(request, "destination") != root) throw new SetupFailure("UNSAFE_RUNTIME_PATH");
        using var parentPins = PinExisting(parent);
        using var setupLock = new MaintenanceChannel.Lease(store);
        var sqliteState = new SqliteInstallationState(store, registration.NativeSqlite);
        MaintenanceWriterFence? schemaFence = null;

        MaintenanceJournal? journal = null;
        if (PrivateFiles.Exists(journalPath))
        {
            using var json = JsonDocument.Parse(store.Files.Read(journalPath, 8192));
            journal = StrictJson.Read<MaintenanceJournal>(json.RootElement, JournalFields);
            if (journal.Id != registration.InstallationId || journal.Generation != registration.Generation ||
                journal.Work == Guid.Empty || journal.Operation is not ("replace" or "remove") ||
                journal.Phase is not ("staging" or "schema-authorized" or "schema-migrating" or "evacuating" or "placing" or "ready" or "removing" or "rollback-evacuating" or "rollback-placing" or "rollback-ready"))
                throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
        }
        InstallationActivation? activation = PrivateFiles.Exists(activationPath) ? InstallationActivation.Read(store, "activation.json") : null;
        if (activation is not null && activation != InstallationActivation.For(registration, activation.ManifestSha256))
            throw new SetupFailure("CONFIGURATION_CONFLICT");
        RetainedInstallation? retained = null;
        if (PrivateFiles.Exists(retainedPath))
        {
            using var json = JsonDocument.Parse(store.Files.Read(retainedPath, 16 * 1024));
            retained = StrictJson.Read<RetainedInstallation>(json.RootElement, "binding", "version", "desktop", "startMenu");
            if (retained.Binding != InstallationActivation.For(registration, retained.Binding.ManifestSha256))
                throw new SetupFailure("CONFIGURATION_CONFLICT");
        }

        if (journal is null && activation is null && retained is null)
        {
            if (detect) return new SafeResult(true, "interrupted-install");
            throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
        }
        string oldDigest = journal?.OldManifest ?? activation?.ManifestSha256 ?? retained!.Binding.ManifestSha256;
        string oldVersion = journal?.OldVersion ?? retained?.Version ?? (existing?.GetValue("DisplayVersion") as string ??
            throw new SetupFailure("REGISTRATION_CONFLICT"));
        if (activation is not null && journal is null && existing is null) throw new SetupFailure("REGISTRATION_CONFLICT");
        if (journal is null && ReadVersion(store, root, oldDigest) != oldVersion)
            throw new SetupFailure("REGISTRATION_CONFLICT");

        string? uninstaller = existing?.GetValue("UninstallString") as string;
        if (existing is not null)
            CheckRegistration(existing, registration.InstallationId, root, displayName, executable, oldVersion,
                journal is not null ? journal.NewVersion : oldVersion);
        if (journal is null && retained is not null && activation is null && existing is not null)
            throw new SetupFailure("REGISTRATION_CONFLICT");

        if (detect)
        {
            var comparison = ReleaseVersion.Parse(StrictJson.Text(request, "version", 32))
                .CompareTo(ReleaseVersion.Parse(oldVersion));
            string mode;
            if (journal is not null) mode = journal.Operation == "remove" ? "recover-uninstall" : "recover";
            else if (comparison < 0) mode = "downgrade";
            else if (activation is null) mode = "retained";
            else if (comparison > 0) mode = "upgrade";
            else
            {
                try { VerifyInventory(root, oldDigest, installed: true, stop: stop); mode = "same-version"; }
                catch (Exception error) when (error is IOException or SetupFailure or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
                { mode = "damaged"; }
            }
            bool canRollback = sqliteState.HasSealedSelection && ReadInstalledManifest(store, oldDigest).SqliteSchema == 2 && existing is not null &&
                journal is { Operation: "replace", Phase: "placing" or "ready" or "rollback-evacuating" or "rollback-placing" or "rollback-ready" };
            return new { ok = true, state = mode, destination = root, installedVersion = oldVersion, uninstallCommand = uninstaller, canRollback,
                legacyMigration = !registration.NativeSqlite && !sqliteState.HasSealedSelection };
        }

        if (preview)
        {
            var record = instances.Read();
            if (record is null)
            {
                using var owner = instances.TryLock() ?? throw new SetupFailure("OWNERSHIP_UNCERTAIN");
                CheckPorts();
                return new { ok = true, state = "idle", confirmation = "idle", services = 0, preparing = 0, terminals = 0 };
            }
            MaintenanceChannel.Reply response;
            try { response = await MaintenanceChannel.CallAsync(store, config.Installation, record, identity, "preview", null, stop); }
            catch (Exception error) when (!stop.IsCancellationRequested &&
                error is (IOException or UnauthorizedAccessException or OperationCanceledException or System.ComponentModel.Win32Exception))
            {
                // Existing Stage D launchers can be shut down through their own authenticated UI.
                using var owner = instances.TryLock() ?? throw new SetupFailure("SHUTDOWN_IN_DEVSTATION");
                await instances.RecoverAsync(stop);
                CheckPorts();
                return new { ok = true, state = "idle", confirmation = "idle", services = 0, preparing = 0, terminals = 0 };
            }
            if (response.Status == "unavailable") throw new SetupFailure("MAINTENANCE_UNAVAILABLE");
            if (response.Status != "preview" || response.Confirmation is null || response.Workload is not { } workload)
                throw new SetupFailure("OWNERSHIP_UNCERTAIN");
            if (WorkloadCount(workload, "unknown") != 0) throw new SetupFailure("OWNERSHIP_UNCERTAIN");
            return new
            {
                ok = true, state = "active", confirmation = response.Confirmation,
                services = WorkloadCount(workload, "running"), preparing = WorkloadCount(workload, "preparing"),
                terminals = WorkloadCount(workload, "terminals"),
            };
        }

        if (publish)
        {
            if (journal is not { Phase: "ready", Operation: "replace" } ||
                Digest(request, "manifestSha256") != journal.NewManifest || StrictJson.Text(request, "version", 32) != journal.NewVersion)
                throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
            using var owner = await MaintenanceWriterFence.AcquireAsync(store, config, identity, setupLock, stop);
            schemaFence = owner;
            VerifyInventory(root, journal.NewManifest, installed: true, stop: stop);
            await VerifySchema(root, journal.NewManifest);
            var binding = InstallationActivation.For(registration, journal.NewManifest);
            if (InstallationActivation.Read(store, "candidate.json") != binding) throw new SetupFailure("INSTALLATION_NOT_READY");
            string installer = Canonical(request, "uninstaller");
            if (Path.GetDirectoryName(installer) != Path.Combine(root, "Maintenance") ||
                !System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(installer), @"\Aunins[0-9]{3}\.exe\z"))
                throw new SetupFailure("REGISTRATION_CONFLICT");
            SafePaths.Verify(installer);
            SafePaths.Verify(Path.ChangeExtension(installer, ".dat"));
            if (existing is null)
            {
                var publishJournal = new InstallJournal(registration.InstallationId, root, journal.NewManifest, "publishing", journal.Desktop, journal.StartMenu);
                PublishRegistration(registry, publishJournal, installer, executable, journal.NewVersion, uninstallName, displayName);
            }
            else
            {
                using var write = registry.OpenSubKey(registryPath, writable: true) ?? throw new SetupFailure("REGISTRATION_CONFLICT");
                write.SetValue("UninstallString", "\"" + installer + "\"");
                write.SetValue("DisplayVersion", journal.NewVersion);
                write.Flush();
            }
            if (journal.Desktop) PublishLink(store, registration.InstallationId, Environment.SpecialFolder.DesktopDirectory, executable, displayName);
            if (journal.StartMenu) PublishLink(store, registration.InstallationId, Environment.SpecialFolder.Programs, executable, displayName);
            using (var verified = registry.OpenSubKey(registryPath) ?? throw new SetupFailure("REGISTRATION_CONFLICT"))
                CheckRegistration(verified, registration.InstallationId, root, displayName, executable, journal.NewVersion, journal.NewVersion);
            SaveInstalledManifest(store, root, journal.NewManifest);
            store.Files.Publish(activationPath, StrictJson.Write(binding), replace: PrivateFiles.Exists(activationPath));
            if (PrivateFiles.Exists(retainedPath)) File.Delete(retainedPath);
            string work = Path.Combine(parent, ".ds-maint-" + journal.Work.ToString("N")[..12]);
            if (PrivateFiles.Exists(work))
            {
                store.Files.RequireDirectory(work);
                RemoveKnownTree(Path.Combine(work, "previous"), ReadInstalledManifest(store, journal.OldManifest));
                Directory.Delete(work);
            }
            File.Delete(journalPath);
            return new SafeResult(true, "installed");
        }

        string confirmation = StrictJson.Text(request, "confirmation", 36);
        string version = replace ? StrictJson.Text(request, "version", 32) : oldVersion;
        string newDigest = replace ? Digest(request, "manifestSha256") : oldDigest;
        bool rollback = replace && StrictJson.Text(request, "action", 24) == "rollback";
        if (rollback && !sqliteState.HasSealedSelection) throw new SetupFailure("SQLITE_RECOVERY_REQUIRED");
        if (ReleaseVersion.Parse(version) < ReleaseVersion.Parse(oldVersion)) throw new SetupFailure("DOWNGRADE_UNSUPPORTED");
        if (replace && !rollback && StrictJson.Text(request, "action", 24) is not ("repair" or "reinstall" or "upgrade" or "recover"))
            throw new SetupFailure("INVALID_OPERATION");
        if (rollback && (existing is null || journal is not { Operation: "replace", Phase: "placing" or "ready" or "rollback-evacuating" or "rollback-placing" or "rollback-ready" }))
            throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
        if (!rollback && journal?.Phase.StartsWith("rollback-", StringComparison.Ordinal) == true)
            throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
        if (journal is not null && (journal.Operation != (remove ? "remove" : "replace") ||
            journal.NewManifest != newDigest || journal.NewVersion != version))
            throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
        if (remove && journal is null && activation is null)
        {
            if (retained is not null && existing is null) return new SafeResult(true, "uninstalled");
            throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
        }

        var running = instances.Read();
        if (running is not null)
        {
            if (confirmation == "idle") return RejectConfirmation("launcher-started");
            var result = await MaintenanceChannel.CallAsync(store, config.Installation, running, identity, "confirm", confirmation, stop);
            if (result.Status is "changed" or "expired" or "superseded") return RejectConfirmation(result.Status);
            if (result.Status != "accepted")
                throw new SetupFailure(remove ? "MAINTENANCE_UNAVAILABLE" : "WORKLOAD_CHANGED");
        }
        else if (confirmation != "idle") return RejectConfirmation("launcher-stopped");
        using var launcherLease = await MaintenanceWriterFence.AcquireAsync(store, config, identity, setupLock, stop,
            requireCleanShutdown: running is not null);
        schemaFence = launcherLease;
        long shutdownMilliseconds = (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds;

        object RejectConfirmation(string reason)
        {
            if (!remove) throw new SetupFailure("WORKLOAD_CHANGED");
            return new { ok = false, code = "WORKLOAD_CHANGED", reason };
        }

        if (journal is null)
        {
            bool desktop = VerifyLink(Environment.SpecialFolder.DesktopDirectory);
            bool menu = VerifyLink(Environment.SpecialFolder.Programs);
            string initialJournal = Path.Combine(store.JournalRoot, "installation-transaction.json");
            if (PrivateFiles.Exists(initialJournal))
            {
                using var initial = JsonDocument.Parse(store.Files.Read(initialJournal, 8192));
                var ownership = ReadInstallJournal(initial.RootElement);
                if (ownership.Id != registration.InstallationId || ownership.Destination != root)
                    throw new SetupFailure("CONFIGURATION_CONFLICT");
                desktop |= ownership.Desktop;
                menu |= ownership.StartMenu;
            }
            desktop = retained?.Desktop ?? desktop;
            menu = retained?.StartMenu ?? menu;
            if (activation is not null)
                SaveInstalledManifest(store, root, oldDigest, useSaved: true);
            journal = new(registration.InstallationId, registration.Generation, remove ? "remove" : "replace", "staging",
                oldDigest, newDigest, oldVersion, version, Guid.NewGuid(), desktop, menu);
            Save(journal);
        }

        string scratch = Path.Combine(parent, ".ds-maint-" + journal.Work.ToString("N")[..12]);
        string staged = Path.Combine(scratch, "next");
        string previous = Path.Combine(scratch, "previous");
        Directory.CreateDirectory(parent);
        using var destinationParent = new DirectoryPins(parent);
        store.Files.EnsureDirectory(scratch);
        store.Files.EnsureDirectory(previous);
        var oldInventory = ReadInstalledManifest(store, journal.OldManifest);
        if (rollback)
        {
            if (oldInventory.SqliteSchema != 2) throw new SetupFailure("SQLITE_INCOMPATIBLE_RUNTIME");
            string rejected = Path.Combine(scratch, "rejected");
            if (journal.Phase is "placing" or "ready")
            {
                // A damaged or incomplete previous package is never a valid rollback target.
                VerifyInventory(previous, journal.OldManifest, stop: stop);
                VerifyInventory(root, journal.NewManifest, installed: true, stop: stop);
                if (!oldInventory.SchemaFiles.SequenceEqual(ReadInventory(root, journal.NewManifest).SchemaFiles))
                    throw new SetupFailure("VERIFIED_BACKUP_REQUIRED");
                await VerifySchema(previous, journal.OldManifest);
                await VerifySchema(root, journal.NewManifest);
                SaveInstalledManifest(store, root, journal.NewManifest);
                Save(journal = journal with { Phase = "rollback-evacuating" });
            }
            if (journal.Phase == "rollback-evacuating")
            {
                store.Files.EnsureDirectory(rejected);
                if (PrivateFiles.Exists(activationPath)) File.Delete(activationPath);
                VerifyInventory(root, journal.NewManifest, installed: true, rejected, stop: stop);
                string manifestRoot = File.Exists(Path.Combine(rejected, "runtime-manifest.json")) ? rejected : root;
                MoveKnownEntries(root, rejected, ReadInventory(manifestRoot, journal.NewManifest));
                Save(journal = journal with { Phase = "rollback-placing" });
            }
            var restored = InstallationActivation.For(registration, journal.OldManifest);
            if (journal.Phase == "rollback-placing")
            {
                VerifyInventory(root, journal.OldManifest, installed: true, previous, stop: stop);
                MoveKnownEntries(previous, root, oldInventory);
                VerifyInventory(root, journal.OldManifest, installed: true, stop: stop);
                await VerifySchema(root, journal.OldManifest);
                store.Files.Publish(Path.Combine(store.JournalRoot, "candidate.json"), StrictJson.Write(restored), replace: true);
                launcherLease.Dispose();
                await ProbeAsync(store, executable, stop);
                Save(journal = journal with { Phase = "rollback-ready" });
            }
            else
            {
                VerifyInventory(root, journal.OldManifest, installed: true, stop: stop);
                await VerifySchema(root, journal.OldManifest);
                if (InstallationActivation.Read(store, "candidate.json") != restored)
                    throw new SetupFailure("INSTALLATION_NOT_READY");
            }
            using var write = registry.OpenSubKey(registryPath, writable: true) ?? throw new SetupFailure("REGISTRATION_CONFLICT");
            write.SetValue("DisplayVersion", journal.OldVersion);
            write.Flush();
            if (PrivateFiles.Exists(activationPath))
            {
                if (InstallationActivation.Read(store, "activation.json") != restored)
                    throw new SetupFailure("CONFIGURATION_CONFLICT");
            }
            else store.Files.Publish(activationPath, StrictJson.Write(restored), replace: false);
            RemoveKnownTree(rejected, ReadInstalledManifest(store, journal.NewManifest));
            if (Directory.Exists(previous)) Directory.Delete(previous);
            Directory.Delete(scratch);
            File.Delete(journalPath);
            return new SafeResult(true, "rolled-back");
        }
        if (journal.Phase == "staging" && replace)
        {
            using var archive = OpenArchive(request, stop);
            if (PrivateFiles.Exists(staged))
            {
                store.Files.RequireDirectory(staged);
                await DeleteExtraction(archive.Name, staged, stop);
            }
            store.Files.EnsureDirectory(staged);
            await RunSystemTar(archive.Name, staged, stop);
            VerifyInventory(staged, journal.NewManifest, stop: stop);
            if (ReadVersion(store, staged, journal.NewManifest) != journal.NewVersion)
                throw new SetupFailure("PACKAGE_INTEGRITY");
            if (!registration.NativeSqlite && !sqliteState.HasSealedSelection)
            {
                if (!request.TryGetProperty("legacyAuthorization", out var authorization))
                    throw new SetupFailure("SQLITE_LEGACY_AUTHORIZATION_REQUIRED");
                StrictJson.Fields(authorization, "username", "password");
                await MigrateLegacySqliteAsync(store, current, config, launcherLease, staged, journal.NewManifest,
                    StrictJson.Text(authorization, "username", 63), SecretText(authorization, "password", 4096), stop);
            }
            await VerifySchema(staged, journal.NewManifest, upgrade: true);
        }
        else if (journal.Phase is "schema-authorized" or "schema-migrating")
            throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");

        if (journal.Phase is "staging" or "schema-authorized" or "schema-migrating")
        {
            Save(journal = journal with { Phase = "evacuating" });
        }
        if (PrivateFiles.Exists(activationPath)) File.Delete(activationPath);
        if (journal.Phase == "evacuating")
        {
            if (PrivateFiles.Exists(root))
            {
                store.Files.RequireDirectory(root);
                CheckKnownTree(root, previous, oldInventory, remove, stop);
                MoveKnownEntries(root, previous, oldInventory);
            }
            Save(journal = journal with { Phase = remove ? "removing" : "placing" });
            if (fixtureCheckpoint == "evacuated")
            {
                await Task.Delay(TimeSpan.FromSeconds(90), stop);
                throw new SetupFailure("FIXTURE_INTERRUPTION_EXPIRED");
            }
        }
        if (remove)
        {
            var binding = InstallationActivation.For(registration, journal.OldManifest);
            store.Files.Publish(retainedPath, StrictJson.Write(new RetainedInstallation(binding, oldVersion, journal.Desktop, journal.StartMenu)),
                replace: PrivateFiles.Exists(retainedPath));
            if (journal.Desktop) RemoveLink(Environment.SpecialFolder.DesktopDirectory);
            if (journal.StartMenu) RemoveLink(Environment.SpecialFolder.Programs);
            RemoveKnownTree(previous, oldInventory);
            if (Directory.Exists(scratch)) Directory.Delete(scratch);
            if (existing is not null) registry.DeleteSubKey(registryPath);
            File.Delete(journalPath);
            return new { ok = true, state = "uninstalled", shutdownMilliseconds,
                operationMilliseconds = (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds };
        }

        if (journal.Phase == "placing" && PrivateFiles.Exists(staged))
        {
            store.Files.EnsureDirectory(root);
            VerifyInventory(root, newDigest, installed: true, staged, stop: stop);
            var replacement = ReadInventory(File.Exists(Path.Combine(staged, "runtime-manifest.json")) ? staged : root, newDigest);
            MoveKnownEntries(staged, root, replacement);
            Directory.Delete(staged);
        }
        VerifyInventory(root, newDigest, installed: true, stop: stop);
        var candidate = InstallationActivation.For(registration, newDigest);
        store.Files.Publish(Path.Combine(store.JournalRoot, "candidate.json"), StrictJson.Write(candidate), replace: true);
        if (fixtureCheckpoint == "readiness-failure") throw new SetupFailure("FIXTURE_READINESS_FAILURE");
        // The setup lease and recovery journal keep ordinary activation blocked while the probe acquires owner.lock.
        launcherLease.Dispose();
        long readiness = await ProbeAsync(store, executable, stop);
        Save(journal with { Phase = "ready" });
        return new { ok = true, state = "runtime-ready", readinessMilliseconds = readiness, shutdownMilliseconds,
            operationMilliseconds = (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds };

        void Save(MaintenanceJournal value) => store.Files.Publish(journalPath, StrictJson.Write(value), replace: PrivateFiles.Exists(journalPath));

        void CheckPorts()
        {
            if (TcpOwnership.PortOccupied(registration.WebPort) || TcpOwnership.PortOccupied(registration.DaemonPort))
                throw new SetupFailure("OWNERSHIP_UNCERTAIN");
        }

        async Task VerifySchema(string path, string digest, bool upgrade = false)
        {
            var provisioner = new ProvisioningClient(path, digest);
            if (ReadInventory(path, digest).SqliteSchema != 2) throw new SetupFailure("SQLITE_INCOMPATIBLE_RUNTIME");
            var selected = sqliteState.Read(registration.InstallationId) ?? throw new SetupFailure("SQLITE_RECOVERY_REQUIRED");
            if (registration.LegacyDatabase is { } source) selected.Binding.CheckSource(registration.InstallationId, source);
            var fence = schemaFence ?? throw new SetupFailure("OWNERSHIP_UNCERTAIN");
            fence.RequireHeld(store);
            string selectedRoot = sqliteState.DirectoryFor(selected.Slot);
            using var pins = new DirectoryPins(selectedRoot);
            var result = await provisioner.CallAsync(upgrade ? "sqlite-upgrade" : "sqlite-verify", new {
                root = selectedRoot, identity = selected.Binding, key = current.Secrets.EnvironmentEncryptionKey
            }, checkpoint =>
            {
                fence.RequireHeld(store);
                StrictJson.Fields(checkpoint, "action");
                string action = StrictJson.Text(checkpoint, "action", 24);
                if (action == "verify-rollback") sqliteState.RequireStoragePolicy(registration.InstallationId, selected.Binding);
                else if (action != "fence") throw new SetupFailure("PROVISIONER_PROTOCOL");
            }, stop);
            fence.RequireHeld(store);
            if (!result.GetProperty("ok").GetBoolean()) throw new SetupFailure("SQLITE_RECOVERY_REQUIRED");
        }

        bool VerifyLink(Environment.SpecialFolder kind)
        {
            string path = Path.Combine(Environment.GetFolderPath(kind), displayName + ".lnk");
            if (!PrivateFiles.Exists(path)) return false;
            SafePaths.Verify(path);
            if (!InstalledShortcut.Matches(path, executable, registration.InstallationId)) throw new SetupFailure("SHORTCUT_CONFLICT");
            return true;
        }

        void RemoveLink(Environment.SpecialFolder kind)
        {
            string path = Path.Combine(Environment.GetFolderPath(kind), displayName + ".lnk");
            using var pins = new DirectoryPins(Path.GetDirectoryName(path)!);
            if (VerifyLink(kind)) File.Delete(path);
        }
    }

    private static int WorkloadCount(JsonElement workload, string name) => workload.GetProperty(name).GetProperty("count").GetInt32();

    private static void CheckRegistration(RegistryKey current, Guid id, string root, string displayName,
        string executable, string oldVersion, string newVersion)
    {
        string? command = current.GetValue("UninstallString") as string;
        const int ExpectedValues = 9;
        if (current.SubKeyCount != 0 || current.GetValueNames().Length != ExpectedValues ||
            current.GetValue("DevStationInstallationId") as string != id.ToString("N") ||
            current.GetValue("DisplayName") as string != displayName ||
            current.GetValue("InstallLocation") as string != root || current.GetValue("DisplayIcon") as string != executable ||
            current.GetValue("Publisher") as string != (displayName == ProductName ? ProductName : LegacyProductName) ||
            !Equals(current.GetValue("NoModify"), 1) || !Equals(current.GetValue("NoRepair"), 1) ||
            current.GetValue("DisplayVersion") as string is not { } version || version != oldVersion && version != newVersion ||
            command is null || !command.StartsWith('"') || !command.EndsWith('"') ||
            Path.GetDirectoryName(command[1..^1]) != Path.Combine(root, "Maintenance") ||
            !System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(command[1..^1]), @"\Aunins[0-9]{3}\.exe\z"))
            throw new SetupFailure("REGISTRATION_CONFLICT");
    }

    private sealed record MaintenanceInventory(Dictionary<string, (string Hash, long Size)> Files, HashSet<string> Directories, string[] SchemaFiles, int SqliteSchema)
    {
        internal string[] TopLevel => Files.Keys.Select(path => path.Split('/')[0])
            .Append("runtime-manifest.json").Distinct(StringComparer.OrdinalIgnoreCase).Order().ToArray();
    }

    private static MaintenanceInventory ParseInventory(byte[] bytes, string digest)
    {
        if (StrictJson.Digest(bytes) != digest) throw new SetupFailure("PACKAGE_INTEGRITY");
        using var manifest = JsonDocument.Parse(bytes);
        var files = new Dictionary<string, (string Hash, long Size)>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in manifest.RootElement.GetProperty("files").EnumerateArray())
        {
            string path = entry.GetProperty("path").GetString() ?? throw new InvalidDataException();
            if (path.Split('/').Any(part => part is "" or "." or ".." || part.IndexOfAny(['\\', ':']) >= 0) ||
                path.StartsWith("Maintenance", StringComparison.OrdinalIgnoreCase) ||
                !files.TryAdd(path, (entry.GetProperty("sha256").GetString()!, entry.GetProperty("size").GetInt64())))
                throw new SetupFailure("PACKAGE_INTEGRITY");
        }
        int format = manifest.RootElement.GetProperty("formatVersion").GetInt32();
        int sqliteSchema = format == 3 ? manifest.RootElement.GetProperty("sqliteSchema").GetInt32() : 0;
        var schema = files.Where(file => sqliteSchema is 1 or 2 ? file.Key.StartsWith("prisma/sqlite/migrations/", StringComparison.Ordinal) :
                file.Key.StartsWith("prisma/migrations/", StringComparison.Ordinal) || file.Key is "scripts/windows-installer-schema.json" or "prisma/schema.prisma")
            .OrderBy(file => file.Key, StringComparer.Ordinal).Select(file => file.Key + "=" + file.Value.Hash).ToArray();
        if (schema.Length == 0 || format is not (2 or 3) || (format == 3 && sqliteSchema is not (1 or 2))) throw new SetupFailure("PACKAGE_INTEGRITY");
        var directories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string file in files.Keys)
            for (int index = file.LastIndexOf('/'); index > 0; index = file.LastIndexOf('/', index - 1))
                directories.Add(file[..index]);
        return new(files, directories, schema, sqliteSchema);
    }

    private static MaintenanceInventory ReadInventory(string root, string digest) =>
        ParseInventory(SafePaths.ReadBounded(Path.Combine(root, "runtime-manifest.json"), 16 * 1024 * 1024), digest);

    private static string SavedManifest(ConfigurationStore store, string digest)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(digest, @"\A[a-f0-9]{64}\z")) throw new InvalidDataException();
        return Path.Combine(store.JournalRoot, "manifest-" + digest + ".json");
    }

    private static byte[] ReadSavedManifest(ConfigurationStore store, string filename)
    {
        // The Stage D manifest exceeds the small configuration record limit.
        return store.Files.Read(filename, 16 * 1024 * 1024);
    }

    private static MaintenanceInventory ReadInstalledManifest(ConfigurationStore store, string digest) =>
        ParseInventory(ReadSavedManifest(store, SavedManifest(store, digest)), digest);

    private static string ReadVersion(ConfigurationStore store, string root, string digest)
    {
        string saved = SavedManifest(store, digest);
        byte[] bytes = PrivateFiles.Exists(saved) ? ReadSavedManifest(store, saved) :
            SafePaths.ReadBounded(Path.Combine(root, "runtime-manifest.json"), 16 * 1024 * 1024);
        if (StrictJson.Digest(bytes) != digest) throw new SetupFailure("PACKAGE_INTEGRITY");
        using var json = JsonDocument.Parse(bytes);
        return StrictJson.Text(json.RootElement.GetProperty("build"), "version", 32);
    }

    private static void SaveInstalledManifest(ConfigurationStore store, string root, string digest, bool useSaved = false)
    {
        string filename = SavedManifest(store, digest);
        if (PrivateFiles.Exists(filename))
        {
            _ = ReadInstalledManifest(store, digest);
            return;
        }
        if (useSaved && !File.Exists(Path.Combine(root, "runtime-manifest.json")))
            throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
        var bytes = SafePaths.ReadBounded(Path.Combine(root, "runtime-manifest.json"), 16 * 1024 * 1024);
        _ = ParseInventory(bytes, digest);
        store.Files.Publish(filename, bytes, replace: false);
    }

    private static void CheckKnownTree(string root, string previous, MaintenanceInventory inventory, bool requireUnmodified, CancellationToken stop)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        byte[] buffer = new byte[256 * 1024];
        var top = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        Inspect(root, root, true);
        Inspect(previous, previous, false);
        void Inspect(string start, string folder, bool installed)
        {
            using var pins = new DirectoryPins(folder);
            foreach (string item in Directory.EnumerateFileSystemEntries(folder))
            {
                stop.ThrowIfCancellationRequested();
                string path = Path.GetRelativePath(start, item).Replace('\\', '/');
                var attributes = File.GetAttributes(item);
                bool directory = attributes.HasFlag(FileAttributes.Directory);
                if (attributes.HasFlag(FileAttributes.ReparsePoint)) throw new SetupFailure("PACKAGE_INTEGRITY");
                if (folder == start && !top.Add(path)) throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
                if (installed && folder == start && path == "Maintenance" && directory) continue;
                if (directory)
                {
                    if (!inventory.Directories.Contains(path))
                        throw new SetupFailure("UNRELATED_RUNTIME_FILE");
                    Inspect(start, item, installed);
                    continue;
                }
                if (path == "runtime-manifest.json")
                {
                    using var manifest = PrivateFiles.OpenChecked(item, false, 0x80, FileShare.ReadWrite);
                    continue;
                }
                if (!inventory.Files.TryGetValue(path, out var entry)) throw new SetupFailure("UNRELATED_RUNTIME_FILE");
                using var stream = new FileStream(PrivateFiles.OpenChecked(item, false, 0x80000000, FileShare.Read), FileAccess.Read);
                if (requireUnmodified && (stream.Length != entry.Size || HashPackageFile(stream, entry.Size, hash, buffer, stop) != entry.Hash))
                    throw new SetupFailure("PACKAGE_INTEGRITY");
            }
        }
    }

    private static void MoveKnownEntries(string source, string destination, MaintenanceInventory inventory)
    {
        using var sourcePin = new DirectoryPins(source);
        using var targetPin = new DirectoryPins(destination);
        foreach (string name in inventory.TopLevel)
        {
            string entry = Path.Combine(source, name);
            if (PrivateFiles.Exists(entry) && !MoveFileEx(entry, Path.Combine(destination, name), 8))
                throw new SetupFailure("RUNTIME_PLACEMENT_FAILED");
        }
    }

    private static void RemoveKnownTree(string folder, MaintenanceInventory inventory)
    {
        if (!PrivateFiles.Exists(folder)) return;
        var allowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "runtime-manifest.json" };
        foreach (string file in inventory.Files.Keys)
            for (string? path = file.Replace('/', '\\'); path is { Length: > 0 }; path = Path.GetDirectoryName(path)) allowed.Add(path);
        var items = new List<(string Path, bool Directory)>();
        Scan(folder);
        foreach (var item in items)
            if (item.Directory) Directory.Delete(item.Path); else File.Delete(item.Path);
        Directory.Delete(folder);

        void Scan(string directory)
        {
            using var pins = new DirectoryPins(directory);
            foreach (string item in Directory.EnumerateFileSystemEntries(directory))
            {
                var attributes = File.GetAttributes(item);
                if (attributes.HasFlag(FileAttributes.ReparsePoint) || !allowed.Contains(Path.GetRelativePath(folder, item)))
                    throw new SetupFailure("UNRELATED_RUNTIME_FILE");
                bool isDirectory = attributes.HasFlag(FileAttributes.Directory);
                if (isDirectory) Scan(item);
                else PrivateFiles.OpenChecked(item, false, 0x80, FileShare.ReadWrite).Dispose();
                items.Add((item, isDirectory));
            }
        }
    }
}
