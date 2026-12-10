using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace DevStation.Launcher;

internal static partial class SetupHost
{
    private const int TimeoutSeconds = 360;
    private static readonly string[] Stages = ["roles-intent", "database-intent", "database-known", "bound", "migrating", "complete"];
    private static readonly string[] PreviewFields =
        ["classification", "confirmation", "database", "cluster", "serverVersion", "operations", "migrations", "canProvision", "needsVerifiedBackup"];
    private sealed record Pending(Guid InstallationId, DatabaseSelection Selection, string RuntimeRoot, int WebPort, int DaemonPort,
        string RuntimePassword, string Token, string Key, bool AuthorizedKey);

    private static async Task<int> Main(string[] args)
    {
        bool fixture = args.Length == 2 && args[0] == "--test-config" && Guid.TryParseExact(args[1], "N", out _);
        if ((args.Length != 0 && !fixture) || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        var sid = WindowsIdentity.GetCurrent().User ?? throw new InvalidOperationException();
        string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            fixture ? "DevStation.StageC." + args[1].ToLowerInvariant() : "DevStation");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(TimeoutSeconds));
        var pipe = new JsonPipe(new BufferedStream(Console.OpenStandardInput()), Console.OpenStandardOutput(), deadline.Token);
        bool lifecycleFixture = false;
        try
        {
            using var frame = await pipe.ReadAsync();
            var request = frame.RootElement;
            if (request.TryGetProperty("fixture", out var fixtureField))
            {
                string operation = StrictJson.Text(request, "operation", 24);
                if (fixture || (!operation.StartsWith("install-", StringComparison.Ordinal) && !operation.StartsWith("maint-", StringComparison.Ordinal)) ||
                    !Guid.TryParseExact(fixtureField.GetString(), "N", out var id)) throw new InvalidDataException();
                root = Path.Combine(Path.GetDirectoryName(root)!, "DevStation.StageD." + id.ToString("N"));
                lifecycleFixture = true;
                request = JsonSerializer.SerializeToElement(request.EnumerateObject().Where(p => p.Name != "fixture")
                    .ToDictionary(p => p.Name, p => p.Value));
            }
            var result = await Run(request, new ConfigurationStore(root, sid), sid.Value, deadline.Token);
            await pipe.SendAsync(result);
            return 0;
        }
        catch (Exception error)
        {
            string code = error switch
            {
                SetupFailure known => known.Code,
                LauncherException launcher => launcher.Code,
                OperationCanceledException => "SETUP_TIMEOUT",
                UnauthorizedAccessException => "UNSAFE_CONFIG_PATH",
                System.ComponentModel.Win32Exception x when x.NativeErrorCode is 32 or 33 => "CONFIGURATION_BUSY",
                _ => "INVALID_CONFIGURATION",
            };
            // Timeout can cancel the protocol as well, so use a short independent response.
            try
            {
                using var budget = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                await new JsonPipe(Stream.Null, Console.OpenStandardOutput(), budget.Token)
                    .SendAsync(lifecycleFixture ? new { ok = false, code, errorType = error.GetType().Name, errorNumber = error.HResult,
                        errorTrace = code == "UNSAFE_CONFIG_PATH" ? FixtureErrorTrace(error) : "" } :
                        (object)new { ok = false, code });
            }
            catch (Exception) { }
            return 1;
        }
    }

    private static string FixtureErrorTrace(Exception error) => string.Join(" > ",
        new StackTrace(error).GetFrames()
            .Select(frame => frame.GetMethod())
            .Where(method => method?.DeclaringType?.Assembly == typeof(SetupHost).Assembly)
            .Take(8)
            .Select(method => $"{method!.DeclaringType!.Name}.{method.Name}"));

    private static async Task<object> Run(JsonElement request, ConfigurationStore store, string sid, CancellationToken stop)
    {
        string operation = StrictJson.Text(request, "operation", 24);
        if (operation is "maint-backup-key" or "maint-check-key") return BackupKey(operation, request, store);
        if (operation.StartsWith("maint-", StringComparison.Ordinal)) return await MaintainAsync(operation, request, store, stop);
        if (operation.StartsWith("install-", StringComparison.Ordinal))
            return await InstallAsync(operation, request, store, sid, stop);
        string package = Canonical(request, "packageRoot");
        string digest = Digest(request, "manifestSha256");
        var client = new ProvisioningClient(package, digest);
        if (operation == "verify")
        {
            StrictJson.Fields(request, "operation", "packageRoot", "manifestSha256");
            var current = store.Read();
            await VerifyAsync(client, current.Registration.Database, current.Secrets, current.CaFile, stop);
            return Prepared(current.Registration);
        }
        bool configure = operation == "configure";
        if (!configure && operation != "preview") throw new SetupFailure("INVALID_OPERATION");
        string[] expected = ["operation", "packageRoot", "manifestSha256", "installationId", "runtimeRoot", "endpoint",
            "username", "password", "caSource"];
        StrictJson.Fields(request, configure ? [.. expected, "confirmation", "keyImport"] : expected);
        Guid id = request.GetProperty("installationId").GetGuid();
        if (id == Guid.Empty) throw new InvalidDataException();
        string runtime = Canonical(request, "runtimeRoot");
        string profile = SafePaths.Canonical(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
        bool lifecycleFixture = Path.GetFileName(store.Root).StartsWith("DevStation.StageD.", StringComparison.Ordinal);
        if (!Below(runtime, profile) || (lifecycleFixture ? !Below(runtime, Path.Combine(store.Root, "Programs")) : Below(runtime, store.Root)) || Below(store.Root, runtime) ||
            runtime.Equals(store.Root, StringComparison.OrdinalIgnoreCase)) throw new SetupFailure("UNSAFE_RUNTIME_PATH");
        for (string? ancestor = runtime; ancestor is not null; ancestor = Path.GetDirectoryName(ancestor))
        {
            if (!PrivateFiles.Exists(ancestor)) continue;
            using var pins = new DirectoryPins(ancestor);
            break;
        }
        string password = SecretText(request, "password", 4096);
        string username = StrictJson.Text(request, "username", 63);
        var selection = DatabaseSelection.Read(request.GetProperty("endpoint"));
        selection.Check();
        if (selection.CaSha256 is not null) throw new InvalidDataException();
        string? ca = request.GetProperty("caSource").GetString();
        if (ca is not null && selection.Tls != "verify-full") throw new InvalidDataException();

        store.EnsureLayout();
        using var rootPins = new DirectoryPins(store.JournalRoot);
        using var lease = store.Lock();
        if (ca is not null)
        {
            if (SafePaths.Canonical(ca) != ca) throw new SetupFailure("UNSAFE_CONFIG_PATH");
            selection = selection with { CaSha256 = store.SaveCa(ca) };
        }
        string? caFile = store.CaFile(selection);
        if (store.HasCurrent)
        {
            var current = store.Read();
            if (current.Registration.InstallationId != id || current.Registration.RuntimeRoot != runtime ||
                current.Registration.Database.Selection != selection)
                throw new SetupFailure("CONFIGURATION_CONFLICT");
            await VerifyAsync(client, current.Registration.Database, current.Secrets, current.CaFile, stop);
            return Prepared(current.Registration);
        }
        var journal = ReadJournal(store, id, selection);
        object endpoint = Endpoint(selection, caFile);
        var preview = await client.CallAsync("preview", new { endpoint, installationId = id, username, password },
            journal, null, null, stop);
        if (!preview.TryGetProperty("confirmation", out _)) throw DatabaseError(preview);
        StrictJson.Fields(preview, PreviewFields);
        string confirmation = Digest(preview, "confirmation");
        if (!configure)
        {
            var operations = SafeList(preview.GetProperty("operations"), @"\A[a-z-]{1,48}\z");
            var migrations = SafeList(preview.GetProperty("migrations"), @"\A[0-9]{14}_[a-z_]{1,48}\z");
            return new
            {
                ok = true, state = "preview", confirmation, database = selection.Database,
                classification = Code(preview.GetProperty("classification").GetString()),
                operations, migrations, canProvision = preview.GetProperty("canProvision").GetBoolean(),
                needsVerifiedBackup = preview.GetProperty("needsVerifiedBackup").GetBoolean(),
            };
        }
        if (Digest(request, "confirmation") != confirmation) throw new SetupFailure("PREVIEW_CHANGED");
        if (!preview.GetProperty("canProvision").GetBoolean()) throw new SetupFailure("PROVISIONING_DENIED");
        if (preview.GetProperty("needsVerifiedBackup").GetBoolean()) throw new SetupFailure("VERIFIED_BACKUP_REQUIRED");

        string pendingPath = Path.Combine(store.JournalRoot, "pending.bin");
        Pending? pending = PrivateFiles.Exists(pendingPath) ? ReadPending() : null;
        if ((journal is not null && pending is null) ||
            (pending is not null && (pending.InstallationId != id || pending.Selection != selection || pending.RuntimeRoot != runtime)))
            throw new SetupFailure("JOURNAL_BINDING_MISMATCH");
        if (pending is null)
        {
            string? import = null;
            var authored = request.GetProperty("keyImport");
            if (authored.ValueKind != JsonValueKind.Null)
            {
                StrictJson.Fields(authored, "mode", "key");
                string mode = StrictJson.Text(authored, "mode", 24);
                if (mode == "provided") import = StrictJson.Text(authored, "key", 44);
                else if (mode == "legacy" && authored.GetProperty("key").ValueKind == JsonValueKind.Null)
                {
                    var legacy = LauncherConfiguration.LoadLegacy(null, store.Root, sid);
                    var url = new Uri(legacy.Secrets.DatabaseUrl);
                    if (legacy.Installation.Id != id || url.Host.Trim('[', ']').ToLowerInvariant() != selection.Host ||
                        (url.Port == -1 ? 5432 : url.Port) != selection.Port || url.AbsolutePath != "/" + selection.Database)
                        throw new SetupFailure("LEGACY_BINDING_MISMATCH");
                    import = legacy.Secrets.EnvironmentKey;
                    pending = new(id, selection, runtime, legacy.Installation.WebPort, legacy.Installation.DaemonPort,
                        Token(), legacy.Secrets.DaemonToken, import, true);
                }
                else throw new SetupFailure("INVALID_KEY_IMPORT");
                RuntimeSecrets.CheckEnvironmentKey(import);
            }
            if (store.HasLegacy && pending is null) throw new SetupFailure("LEGACY_IMPORT_REQUIRED");
            if (pending is null)
            {
                using var web = Listen(7700);
                using var daemon = Listen(7701);
                pending = new(id, selection, runtime, ((IPEndPoint)web.LocalEndpoint).Port, ((IPEndPoint)daemon.LocalEndpoint).Port,
                    Token(), Token(), import ?? Key(), import is not null);
            }
        }
        else if (request.GetProperty("keyImport").ValueKind != JsonValueKind.Null)
        {
            throw new SetupFailure("PENDING_CONFIGURATION");
        }

        string cluster = StrictJson.Text(preview, "cluster", 20);
        string journalPath = Path.Combine(store.JournalRoot, "provisioning.json");
        void SaveCheckpoint(JsonElement checkpoint)
        {
            CheckJournal(checkpoint, id, selection);
            if (StrictJson.Text(checkpoint, "cluster", 20) != cluster) throw new SetupFailure("JOURNAL_BINDING_MISMATCH");
            if (!PrivateFiles.Exists(pendingPath))
            {
                byte[] clear = StrictJson.Write(pending);
                try { store.Files.Publish(pendingPath, UserProtection.Protect(clear), false); }
                finally { CryptographicOperations.ZeroMemory(clear); }
            }
            store.Files.Publish(journalPath, StrictJson.Write(checkpoint), replace: journal is not null);
            journal = checkpoint.Clone();
        }
        var result = await client.CallAsync("provision", new
        {
            endpoint, installationId = id, username, password, runtimePassword = pending.RuntimePassword,
            environmentEncryptionKey = pending.Key, allowKeyImport = pending.AuthorizedKey,
        }, journal, confirmation, SaveCheckpoint, stop);
        if (!result.GetProperty("ok").GetBoolean()) throw DatabaseError(result);
        StrictJson.Fields(result, "ok", "cluster", "oid", "database", "host", "port", "tls", "installationId", "runtimeUsername", "migrations");
        var binding = new DatabaseBinding(selection, StrictJson.Text(result, "cluster", 20),
            StrictJson.Text(result, "oid", 10), StrictJson.Text(result, "runtimeUsername", 63));
        binding.Check(id);
        if (binding.Cluster != cluster || result.GetProperty("installationId").GetGuid() != id ||
            result.GetProperty("database").GetString() != selection.Database ||
            result.GetProperty("host").GetString() != selection.Host || result.GetProperty("port").GetInt32() != selection.Port ||
            result.GetProperty("tls").GetString() != selection.Tls ||
            result.GetProperty("migrations").GetInt32() != MigrationFiles(ReadInventory(package, digest)).Length ||
            journal is null || journal.Value.GetProperty("stage").GetString() != "complete" ||
            journal.Value.GetProperty("oid").GetString() != binding.Oid)
            throw new SetupFailure("DATABASE_BINDING_MISMATCH");

        var registration = new Registration(2, id, runtime, pending.WebPort, pending.DaemonPort, Guid.NewGuid(), binding);
        await VerifyAsync(client, binding,
            new RuntimeSecrets(2, id, registration.Generation, "", pending.RuntimePassword, pending.Token, pending.Key), caFile, stop);
        store.Commit(registration, pending.RuntimePassword, pending.Token, pending.Key);
        _ = store.Read();
        if (PrivateFiles.Exists(pendingPath)) File.Delete(pendingPath);
        return Prepared(registration);

        Pending ReadPending()
        {
            byte[] clear = UserProtection.Unprotect(store.Files.Read(pendingPath, 32 * 1024));
            try
            {
                using var frame = JsonDocument.Parse(clear);
                var value = StrictJson.Read<Pending>(frame.RootElement, "installationId", "selection", "runtimeRoot",
                    "webPort", "daemonPort", "runtimePassword", "token", "key", "authorizedKey");
                value.Selection.Check();
                if (!RuntimeSecrets.IsToken(value.RuntimePassword) || !RuntimeSecrets.IsToken(value.Token) ||
                    value.WebPort is < 1 or > 65535 || value.DaemonPort is < 1 or > 65535 || value.WebPort == value.DaemonPort)
                    throw new InvalidDataException();
                RuntimeSecrets.CheckEnvironmentKey(value.Key);
                return value;
            }
            finally { CryptographicOperations.ZeroMemory(clear); }
        }
    }

    private static JsonElement? ReadJournal(ConfigurationStore store, Guid id, DatabaseSelection selection)
    {
        string path = Path.Combine(store.JournalRoot, "provisioning.json");
        if (!PrivateFiles.Exists(path)) return null;
        using var json = JsonDocument.Parse(store.Files.Read(path, 16 * 1024));
        CheckJournal(json.RootElement, id, selection);
        return json.RootElement.Clone();
    }

    private static void CheckJournal(JsonElement value, Guid id, DatabaseSelection selection)
    {
        string[] fields = ["version", "installationId", "cluster", "host", "port", "database", "origin", "oid", "stage"];
        bool hasRoles = value.TryGetProperty("roles", out var roles);
        StrictJson.Fields(value, hasRoles ? [.. fields, "roles"] : fields);
        string stage = StrictJson.Text(value, "stage", 30);
        if (value.GetProperty("version").GetInt32() != 1 || value.GetProperty("installationId").GetGuid() != id ||
            value.GetProperty("host").GetString() != selection.Host || value.GetProperty("port").GetInt32() != selection.Port ||
            value.GetProperty("database").GetString() != selection.Database ||
            value.GetProperty("origin").GetString() is not ("created" or "adopted") ||
            !Regex.IsMatch(StrictJson.Text(value, "cluster", 20), @"\A[1-9][0-9]{0,19}\z") || !Stages.Contains(stage) ||
            (value.GetProperty("oid").ValueKind != JsonValueKind.Null && !Oid(value.GetProperty("oid"))) ||
            (stage is not ("roles-intent" or "database-intent") && (!hasRoles || !Oid(value.GetProperty("oid")))))
            throw new SetupFailure("JOURNAL_BINDING_MISMATCH");
        if (hasRoles)
        {
            StrictJson.Fields(roles, "owner", "runtime", "migration");
            if (roles.EnumerateObject().Any(role => !Oid(role.Value))) throw new SetupFailure("JOURNAL_BINDING_MISMATCH");
        }
    }

    private static bool Oid(JsonElement value) => value.ValueKind == JsonValueKind.String &&
        uint.TryParse(value.GetString(), NumberStyles.None, CultureInfo.InvariantCulture, out uint id) && id != 0 &&
        id.ToString(CultureInfo.InvariantCulture) == value.GetString();
    private static object Endpoint(DatabaseSelection selection, string? path) => path is null
        ? new { selection.Host, selection.Port, selection.Database, selection.Tls }
        : new { selection.Host, selection.Port, selection.Database, selection.Tls, caFile = path };

    private static async Task VerifyAsync(ProvisioningClient client, DatabaseBinding binding, RuntimeSecrets secrets,
        string? caFile, CancellationToken stop, bool requireCurrentSchema = false)
    {
        var result = await client.CallAsync("verify-configuration", new
        {
            endpoint = Endpoint(binding.Selection, caFile), installationId = secrets.InstallationId,
            binding.Cluster, binding.Oid, secrets.RuntimePassword, secrets.EnvironmentEncryptionKey, requireCurrentSchema,
        }, null, null, null, stop);
        if (!result.GetProperty("ok").GetBoolean()) throw DatabaseError(result);
        StrictJson.Fields(result, "ok");
    }

    private static object Prepared(Registration registration) => new
    {
        ok = true, state = "configuration-prepared", registration.InstallationId, registration.Generation,
        registration.RuntimeRoot, registration.WebPort, registration.DaemonPort,
        database = registration.Database,
    };

    private static SetupFailure DatabaseError(JsonElement response) => new("DB_" +
        Code(response.TryGetProperty("code", out var code) ? code.GetString() : null).ToUpperInvariant().Replace('-', '_'));
    private static string Code(string? code) => code is not null &&
        Regex.IsMatch(code, @"\A[a-z][a-z-]{0,63}\z") ? code : "invalid-response";
    private static string[] SafeList(JsonElement array, string pattern) =>
        array.EnumerateArray().Select(item => item.GetString()).Where(item => item is not null &&
            Regex.IsMatch(item, pattern)).Take(20).Cast<string>().ToArray();
    private static bool Below(string path, string root) =>
        path.StartsWith(Path.TrimEndingDirectorySeparator(root) + "\\", StringComparison.OrdinalIgnoreCase);
    private static string Digest(JsonElement value, string name)
    {
        string digest = StrictJson.Text(value, name, 64);
        if (!Regex.IsMatch(digest, @"\A[0-9a-f]{64}\z")) throw new InvalidDataException();
        return digest;
    }
    private static string Canonical(JsonElement value, string name)
    {
        string path = StrictJson.Text(value, name, 1024);
        if (SafePaths.Canonical(path) != path) throw new SetupFailure("UNSAFE_CONFIG_PATH");
        return path;
    }
    private static string SecretText(JsonElement value, string name, int max)
    {
        string? text = value.GetProperty(name).GetString();
        if (text is null || text.Length == 0 || text.Length > max || text.Contains('\0')) throw new InvalidDataException();
        return text;
    }
    private static string Token() => Key().TrimEnd('=').Replace('+', '-').Replace('/', '_');
    private static string Key()
    {
        byte[] bytes = RandomNumberGenerator.GetBytes(32);
        try { return Convert.ToBase64String(bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }
    private static TcpListener Listen(int preferred)
    {
        var listener = new TcpListener(IPAddress.Loopback, preferred) { ExclusiveAddressUse = true };
        try { listener.Start(); }
        catch (SocketException)
        {
            listener.Stop();
            listener = new TcpListener(IPAddress.Loopback, 0) { ExclusiveAddressUse = true };
            listener.Start();
        }
        return listener;
    }
}
