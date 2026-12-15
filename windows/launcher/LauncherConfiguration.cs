using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.Json;

namespace DevStation.Launcher;

internal sealed class LauncherException(string code, string message, Exception? inner = null) : Exception(message, inner)
{
    internal string Code { get; } = code;
}

internal sealed record Installation(Guid Id, string Root, int WebPort, int DaemonPort, DatabaseBinding? Database = null,
    Guid Generation = default, bool NativeSqlite = false);
internal sealed record Secrets(string DatabaseUrl, string DaemonToken, string EnvironmentKey);

internal sealed class LauncherConfiguration
{
    internal Installation Installation { get; }
    internal Secrets Secrets { get; }
    internal string DataRoot { get; }
    internal string State => Path.Combine(DataRoot, "State");
    internal string Logs => Path.Combine(DataRoot, "Logs");
    internal string Browser => Path.Combine(DataRoot, "Browser");
    private string? CaFile { get; }

    internal LauncherConfiguration(string root, Installation installation, Secrets secrets, string? caFile = null)
    {
        DataRoot = root;
        Installation = installation;
        Secrets = secrets;
        CaFile = caFile;
    }

    internal static LauncherConfiguration Load(string runtimeRoot, string[] arguments, string userSid)
    {
        string directory = "DevStation";
        bool legacyFixture = false;
        if (arguments.Length == 2 && arguments[0] == "--test-config" &&
            Guid.TryParseExact(arguments[1], "N", out var fixture))
        {
            directory = "DevStation.Test." + fixture.ToString("N");
            legacyFixture = true;
        }
        else if (arguments.Length == 2 && arguments[0] == "--test-secure-config" &&
            Guid.TryParseExact(arguments[1], "N", out var secureFixture))
        {
            directory = "DevStation.StageC." + secureFixture.ToString("N");
        }
        else if (arguments.Length != 0)
        {
            throw new LauncherException("INVALID_ARGUMENTS", "Open DevStation from its installation or a provisioned test fixture.");
        }

        try
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (arguments.Length == 0)
            {
                string relative = Path.GetRelativePath(localAppData, runtimeRoot);
                string[] parts = relative.Split(Path.DirectorySeparatorChar);
                const string prefix = "DevStation.StageD.";
                if (parts.Length >= 3 && parts[0].StartsWith(prefix, StringComparison.Ordinal) &&
                    Guid.TryParseExact(parts[0][prefix.Length..], "N", out var installFixture) && parts[1] == "Programs")
                    directory = prefix + installFixture.ToString("N");
            }
            string root = SafePaths.Canonical(Path.Combine(localAppData, directory));
            if (!legacyFixture || PrivateFiles.Exists(Path.Combine(root, "Config", "current.json")))
            {
                var installed = new ConfigurationStore(root, new SecurityIdentifier(userSid)).Read();
                var registration = installed.Registration;
                if (!registration.RuntimeRoot.Equals(runtimeRoot, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException();
                return new LauncherConfiguration(root,
                    new(registration.InstallationId, registration.RuntimeRoot, registration.WebPort, registration.DaemonPort,
                        registration.LegacyDatabase, registration.Generation, registration.NativeSqlite),
                    new("", installed.Secrets.DaemonAuthToken,
                        installed.Secrets.EnvironmentEncryptionKey), installed.CaFile);
            }
            return LoadLegacy(runtimeRoot, root, userSid);
        }
        catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException or JsonException or
            InvalidOperationException or ArgumentException or FormatException or System.ComponentModel.Win32Exception or KeyNotFoundException)
        {
            throw new LauncherException("INVALID_CONFIGURATION",
                "DevStation could not validate its installation registration or protected credentials. Repair the configuration for this Windows account.");
        }
    }

    internal static LauncherConfiguration LoadLegacy(string? runtimeRoot, string root, string sid)
    {
            string config = Path.Combine(root, "Config");
            SafePaths.Verify(root, directory: true);
            foreach (string child in new[] { root, config, Path.Combine(root, "State"), Path.Combine(root, "Logs"), Path.Combine(root, "Browser") })
            {
                SafePaths.Verify(child, directory: true);
                ValidateAccess(new DirectoryInfo(child).GetAccessControl(), sid, directory: true);
            }
            byte[] settings = ReadPrivate(Path.Combine(config, "installation.json"), sid, 16 * 1024);
            using var registration = ParseObject(settings, "schemaVersion", "installationId", "runtimeRoot", "webPort", "daemonPort");
            var record = registration.RootElement;
            Guid id = record.GetProperty("installationId").GetGuid();
            string registeredRoot = record.GetProperty("runtimeRoot").GetString() ?? throw new InvalidDataException();
            int web = record.GetProperty("webPort").GetInt32();
            int daemon = record.GetProperty("daemonPort").GetInt32();
            if (record.GetProperty("schemaVersion").GetInt32() != 1 || id == Guid.Empty ||
                web is < 1 or > 65535 || daemon is < 1 or > 65535 || web == daemon ||
                (runtimeRoot is not null && !registeredRoot.Equals(runtimeRoot, StringComparison.OrdinalIgnoreCase)) ||
                !registeredRoot.Equals(SafePaths.Canonical(registeredRoot), StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException();

            byte[] protectedSecrets = ReadPrivate(Path.Combine(config, "secrets.bin"), sid, 32 * 1024);
            byte[] clear = UserProtection.Unprotect(protectedSecrets);
            try
            {
                using var secrets = ParseObject(clear, "schemaVersion", "installationId", "databaseUrl",
                    "daemonAuthToken", "environmentEncryptionKey");
                var values = secrets.RootElement;
                if (values.GetProperty("schemaVersion").GetInt32() != 1 || values.GetProperty("installationId").GetGuid() != id)
                    throw new InvalidDataException();
                string url = RequiredText(values, "databaseUrl", 4096);
                string token = RequiredText(values, "daemonAuthToken", 128);
                string key = RequiredText(values, "environmentEncryptionKey", 44);
                if (!Uri.TryCreate(url, UriKind.Absolute, out var database) ||
                    database.Scheme is not ("postgresql" or "postgres") || database.Host.Length == 0 ||
                    Uri.UnescapeDataString(database.AbsolutePath) != "/devstation" ||
                    token.Length < 43 || token.Any(ch => !(char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_')))
                    throw new InvalidDataException();
                byte[] decoded = Convert.FromBase64String(key);
                try
                {
                    if (decoded.Length != 32 || Convert.ToBase64String(decoded) != key) throw new InvalidDataException();
                }
                finally
                {
                    CryptographicOperations.ZeroMemory(decoded);
                }
                return new LauncherConfiguration(root, new(id, registeredRoot, web, daemon), new(url, token, key));
            }
            finally
            {
                CryptographicOperations.ZeroMemory(clear);
            }
    }

    private static string RequiredText(JsonElement value, string name, int maximum)
    {
        string? text = value.GetProperty(name).GetString();
        if (string.IsNullOrEmpty(text) || text.Length > maximum || text.Any(char.IsControl)) throw new InvalidDataException();
        return text;
    }

    private static JsonDocument ParseObject(byte[] bytes, params string[] fields)
    {
        var document = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 4 });
        try
        {
            var expected = fields.ToHashSet(StringComparer.Ordinal);
            foreach (var property in document.RootElement.EnumerateObject())
            {
                if (!expected.Remove(property.Name)) throw new InvalidDataException();
            }
            if (expected.Count != 0) throw new InvalidDataException();
            return document;
        }
        catch
        {
            document.Dispose();
            throw;
        }
    }

    internal static byte[] ReadPrivate(string path, string sid, int maximum)
    {
        SafePaths.Verify(path);
        ValidateAccess(new FileInfo(path).GetAccessControl(), sid, directory: false);
        return SafePaths.ReadBounded(path, maximum);
    }

    private static void ValidateAccess(FileSystemSecurity acl, string sid, bool directory)
    {
        if (acl.GetOwner(typeof(SecurityIdentifier))?.Value != sid ||
            (directory && !acl.AreAccessRulesProtected))
            throw new UnauthorizedAccessException();

        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            if (rule.AccessControlType == AccessControlType.Allow &&
                rule.IdentityReference.Value != sid && rule.IdentityReference.Value != "S-1-5-18")
                throw new UnauthorizedAccessException();
        }
    }

    private SqliteSelection? sqlite;
    private string? sqliteRoot;

    internal void LoadSqlite(LogonIdentity identity)
    {
        if (Installation.Generation == Guid.Empty && Installation.Database is null) return;
        var state = new SqliteInstallationState(MaintenanceChannel.Store(this, identity), Installation.NativeSqlite);
        try
        {
            sqlite = state.Read(Installation.Id) ?? throw new InvalidDataException();
            if (Installation.Database is { } database) sqlite.Binding.CheckSource(Installation.Id, database);
            sqliteRoot = state.DirectoryFor(sqlite.Slot);
        }
        catch (Exception error) when (error is IOException or InvalidDataException or JsonException or
            UnauthorizedAccessException or System.ComponentModel.Win32Exception or KeyNotFoundException or FormatException)
        {
            throw new LauncherException("SQLITE_RECOVERY_REQUIRED", "DevStation could not verify the protected SQLite selection.", error);
        }
    }

    internal DirectoryPins? PinSqlite() => sqliteRoot is null ? null : new DirectoryPins(sqliteRoot);

    internal Dictionary<string, string> RuntimeEnvironment(string role)
    {
        var env = StandardEnvironment();
        var install = Installation;
        env["NODE_ENV"] = "production";
        env["DEVSTATION_LAUNCHER_MODE"] = "1";
        env["DAEMON_HOST"] = "127.0.0.1";
        env["DAEMON_PORT"] = install.DaemonPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
        env["DAEMON_URL"] = $"http://127.0.0.1:{install.DaemonPort}";
        env["DEVSTATION_WEB_PORT"] = install.WebPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
        env["DAEMON_AUTH_TOKEN"] = Secrets.DaemonToken;
        if (sqlite is not null)
        {
            if (role == "daemon")
            {
                env["DEVSTATION_DATABASE_MODE"] = "sqlite";
                env["DEVSTATION_SQLITE_ROOT"] = sqliteRoot!;
                env["DEVSTATION_SQLITE_INSTALLATION"] = sqlite.Binding.Installation.ToString("D");
                env["DEVSTATION_SQLITE_GENERATION"] = sqlite.Binding.Generation.ToString("D");
                env["DEVSTATION_SQLITE_SOURCE"] = sqlite.Binding.SourceFingerprint;
                env["DEVSTATION_ENV_ENCRYPTION_KEY"] = Secrets.EnvironmentKey;
            }
            return env;
        }
        return env;
    }

    internal Dictionary<string, string> LegacyMigrationEnvironment()
    {
        var env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var install = Installation;
        env["DATABASE_URL"] = Secrets.DatabaseUrl;
        if (install.Database is DatabaseBinding binding)
        {
            env["DEVSTATION_DATABASE_MODE"] = "installed";
            env["DEVSTATION_DATABASE_INSTALLATION_ID"] = install.Id.ToString("D");
            env["DEVSTATION_DATABASE_NAME"] = binding.Selection.Database;
            env["DEVSTATION_DATABASE_OID"] = binding.Oid;
            env["DEVSTATION_DATABASE_CLUSTER"] = binding.Cluster;
            env["DEVSTATION_DATABASE_HOST"] = binding.Selection.Host;
            env["DEVSTATION_DATABASE_PORT"] = binding.Selection.Port.ToString(System.Globalization.CultureInfo.InvariantCulture);
            env["DEVSTATION_DATABASE_TLS"] = binding.Selection.Tls;
            if (CaFile is not null)
            {
                env["DEVSTATION_DATABASE_CA_FILE"] = CaFile;
                env["DEVSTATION_DATABASE_CA_SHA256"] = binding.Selection.CaSha256!;
            }
        }
        return env;
    }

    internal static Dictionary<string, string> StandardEnvironment()
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (string name in new[]
        {
            "SystemRoot", "windir", "SystemDrive", "COMSPEC", "Path", "PATHEXT", "TEMP", "TMP",
            "USERNAME", "USERDOMAIN", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA",
            "LOCALAPPDATA", "ProgramData", "ALLUSERSPROFILE", "ProgramFiles", "ProgramFiles(x86)",
            "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432",
            "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "PUBLIC", "PSModulePath"
        })
        {
            if (Environment.GetEnvironmentVariable(name) is string value) result.Add(name, value);
        }
        return result;
    }
}
