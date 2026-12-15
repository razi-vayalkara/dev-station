using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace DevStation.Launcher;

internal static class StrictJson
{
    internal static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow,
        RespectRequiredConstructorParameters = true,
        MaxDepth = 8,
    };

    internal static void Fields(JsonElement item, params string[] names)
    {
        var expected = names.ToHashSet(StringComparer.Ordinal);
        foreach (var property in item.EnumerateObject())
            if (!expected.Remove(property.Name)) throw new InvalidDataException();
        if (expected.Count != 0) throw new InvalidDataException();
    }

    internal static string Text(JsonElement value, string name, int maximum)
    {
        string? text = value.GetProperty(name).GetString();
        if (string.IsNullOrEmpty(text) || text.Length > maximum || text.Any(char.IsControl))
            throw new InvalidDataException();
        return text;
    }

    internal static T Read<T>(JsonElement value, params string[] fields)
    {
        Fields(value, fields);
        return value.Deserialize<T>(Options) ?? throw new InvalidDataException();
    }

    internal static byte[] Write<T>(T value) => JsonSerializer.SerializeToUtf8Bytes(value, Options);
    internal static string Digest(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
}

internal sealed record DatabaseSelection(string Host, int Port, string Database, string Tls, string? CaSha256)
{
    internal void Check()
    {
        if (Host is null || Database is null || !Regex.IsMatch(Database, @"\A[a-z][a-z0-9_]{0,62}\z") ||
            Database.StartsWith("pg_", StringComparison.Ordinal) || Database is "postgres" or "template0" or "template1" or "devstation_test" ||
            Host.Length is < 1 or > 253 || Host != Host.ToLowerInvariant() || Port is < 1 or > 65535 ||
            Tls is not ("disable" or "verify-full") || (Tls == "disable" && Host is not ("127.0.0.1" or "::1")) ||
            (CaSha256 is not null && (Tls != "verify-full" || !Regex.IsMatch(CaSha256, @"\A[0-9a-f]{64}\z"))))
            throw new InvalidDataException();
        bool ip = IPAddress.TryParse(Host, out var ipAddress);
        if (ip ? Host.Contains('%') || (ipAddress!.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork && ipAddress.ToString() != Host)
            : Host.All(ch => char.IsAsciiDigit(ch) || ch == '.') ||
              Host.Split('.').Any(label => !Regex.IsMatch(label, @"\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z")))
            throw new InvalidDataException();
    }

    internal static DatabaseSelection Read(JsonElement value) =>
        StrictJson.Read<DatabaseSelection>(value, "host", "port", "database", "tls", "caSha256");

    internal string? CaName => CaSha256 is null ? null : "ca-" + CaSha256 + ".pem";
}

internal sealed record DatabaseBinding(DatabaseSelection Selection, string Cluster, string Oid, string RuntimeUsername)
{
    internal void Check(Guid id)
    {
        Selection.Check();
        if (!UInt64.TryParse(Cluster, NumberStyles.None, CultureInfo.InvariantCulture, out ulong cluster) ||
            cluster == 0 || cluster.ToString(CultureInfo.InvariantCulture) != Cluster ||
            !UInt32.TryParse(Oid, NumberStyles.None, CultureInfo.InvariantCulture, out uint oid) ||
            oid == 0 || oid.ToString(CultureInfo.InvariantCulture) != Oid ||
            RuntimeUsername != "ds_r_" + id.ToString("N"))
            throw new InvalidDataException();
    }

    internal static DatabaseBinding Read(JsonElement value)
    {
        StrictJson.Fields(value, "selection", "cluster", "oid", "runtimeUsername");
        return new(DatabaseSelection.Read(value.GetProperty("selection")),
            StrictJson.Text(value, "cluster", 20), StrictJson.Text(value, "oid", 10),
            StrictJson.Text(value, "runtimeUsername", 63));
    }

    internal string Url(string password)
    {
        string host = Selection.Host.Contains(':') ? $"[{Selection.Host}]" : Selection.Host;
        return $"postgresql://{RuntimeUsername}:{password}@{host}:{Selection.Port.ToString(CultureInfo.InvariantCulture)}/{Selection.Database}";
    }
}

internal sealed record Registration(int SchemaVersion, Guid InstallationId, string RuntimeRoot, int WebPort, int DaemonPort,
    Guid Generation, [property: JsonPropertyName("database"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] DatabaseBinding? LegacyDatabase = null)
{
    internal bool NativeSqlite => SchemaVersion == 3;
    internal DatabaseBinding Database => LegacyDatabase ?? throw new InvalidDataException();

    internal void Check()
    {
        if (SchemaVersion is not (2 or 3) || (LegacyDatabase is null) != NativeSqlite || InstallationId == Guid.Empty || Generation == Guid.Empty ||
            WebPort is < 1 or > 65535 || DaemonPort is < 1 or > 65535 || WebPort == DaemonPort ||
            !string.Equals(SafePaths.Canonical(RuntimeRoot), RuntimeRoot, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException();
        LegacyDatabase?.Check(InstallationId);
    }

    internal static Registration Read(JsonElement value)
    {
        int version = value.GetProperty("schemaVersion").GetInt32();
        string[] fields = ["schemaVersion", "installationId", "runtimeRoot", "webPort", "daemonPort", "generation"];
        StrictJson.Fields(value, version == 3 ? fields : [..fields, "database"]);
        return new(value.GetProperty("schemaVersion").GetInt32(), value.GetProperty("installationId").GetGuid(),
            StrictJson.Text(value, "runtimeRoot", 1024), value.GetProperty("webPort").GetInt32(),
            value.GetProperty("daemonPort").GetInt32(), value.GetProperty("generation").GetGuid(),
            version == 3 ? null : DatabaseBinding.Read(value.GetProperty("database")));
    }
}

internal sealed record RuntimeSecrets(int SchemaVersion, Guid InstallationId, Guid Generation, string RegistrationSha256,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? RuntimePassword, string DaemonAuthToken, string EnvironmentEncryptionKey)
{
    internal static bool IsToken(string? token) => token is not null && Regex.IsMatch(token, @"\A[a-zA-Z0-9_-]{32,128}\z");
    internal static void CheckEnvironmentKey(string encoded)
    {
        if (encoded is null || encoded.Length != 44) throw new InvalidDataException();
        byte[] key = Convert.FromBase64String(encoded);
        try
        {
            if (key.Length != 32 || Convert.ToBase64String(key) != encoded) throw new InvalidDataException();
        }
        finally { CryptographicOperations.ZeroMemory(key); }
    }

    internal void Check(Registration registration, byte[] metadata)
    {
        if (SchemaVersion != registration.SchemaVersion || InstallationId != registration.InstallationId || Generation != registration.Generation ||
            RegistrationSha256 != StrictJson.Digest(metadata) ||
            (registration.NativeSqlite ? RuntimePassword is not null : !IsToken(RuntimePassword)) ||
            !IsToken(DaemonAuthToken) || DaemonAuthToken.Length < 43)
            throw new InvalidDataException();
        CheckEnvironmentKey(EnvironmentEncryptionKey);
    }
}

internal sealed record ConfigurationGeneration(Registration Registration, RuntimeSecrets Secrets, string? CaFile);

internal sealed class ConfigurationStore(string root, SecurityIdentifier user)
{
    internal PrivateFiles Files { get; } = new(user);
    internal string Root { get; } = root;
    internal string Config => Path.Combine(Root, "Config");
    internal string JournalRoot => Path.Combine(Config, "Setup");
    private string Current => Path.Combine(Config, "current.json");
    internal bool HasCurrent => PrivateFiles.Exists(Current);
    internal bool HasLegacy => PrivateFiles.Exists(Path.Combine(Config, "installation.json")) ||
        PrivateFiles.Exists(Path.Combine(Config, "secrets.bin"));
    private string Generation(Guid id) => Path.Combine(Config, "gen-" + id.ToString("N"));
    private sealed record Pointer(int SchemaVersion, Guid Generation);

    internal void EnsureLayout()
    {
        Files.EnsureDirectory(Root);
        foreach (string name in new[] { "Config", "State", "Logs", "Browser" })
            Files.EnsureDirectory(Path.Combine(Root, name));
        Files.EnsureDirectory(JournalRoot);
    }

    internal void RequireLayout()
    {
        Files.RequireDirectory(Root);
        foreach (string name in new[] { "Config", "State", "Logs", "Browser" })
            Files.RequireDirectory(Path.Combine(Root, name));
    }

    internal FileStream Lock() => Files.Lock(Path.Combine(JournalRoot, "configuration.lock"));

    internal string? CaFile(DatabaseSelection selection)
    {
        if (selection.CaName is not string name) return null;
        string path = Path.Combine(Config, name);
        if (StrictJson.Digest(Files.Read(path, 128 * 1024)) != selection.CaSha256)
            throw new InvalidDataException();
        return path;
    }

    internal string SaveCa(string input)
    {
        using var pins = new DirectoryPins(Path.GetDirectoryName(SafePaths.Canonical(input))!);
        using var stream = new FileStream(PrivateFiles.OpenChecked(input, false, 0x80000000, FileShare.Read), FileAccess.Read);
        if (stream.Length is < 1 or > 128 * 1024) throw new InvalidDataException();
        byte[] bytes = new byte[stream.Length];
        stream.ReadExactly(bytes);
        ReadOnlySpan<char> text = new UTF8Encoding(false, true).GetString(bytes);
        if (!PemEncoding.TryFind(text, out var pem) || !text[pem.Label].SequenceEqual("CERTIFICATE") ||
            !text[..pem.Location.Start.GetOffset(text.Length)].Trim().IsEmpty ||
            !text[pem.Location.End.GetOffset(text.Length)..].Trim().IsEmpty)
            throw new InvalidDataException();
        using var cert = X509Certificate2.CreateFromPem(text);
        string digest = StrictJson.Digest(bytes);
        string destination = Path.Combine(Config, "ca-" + digest + ".pem");
        if (PrivateFiles.Exists(destination))
        {
            if (StrictJson.Digest(Files.Read(destination, 128 * 1024)) != digest) throw new InvalidDataException();
        }
        else Files.Publish(destination, bytes, false);
        return digest;
    }

    internal ConfigurationGeneration Read()
    {
        RequireLayout();
        using var pointer = JsonDocument.Parse(Files.Read(Current, 1024));
        var selected = StrictJson.Read<Pointer>(pointer.RootElement, "schemaVersion", "generation");
        if (selected.SchemaVersion != 2 || selected.Generation == Guid.Empty) throw new InvalidDataException();
        return ReadGeneration(selected.Generation);
    }

    private ConfigurationGeneration ReadGeneration(Guid generation)
    {
        string directory = Generation(generation);
        Files.RequireDirectory(directory);
        byte[] metadata = Files.Read(Path.Combine(directory, "installation.json"), 16 * 1024);
        using var document = JsonDocument.Parse(metadata);
        var registration = Registration.Read(document.RootElement);
        registration.Check();
        if (registration.Generation != generation) throw new InvalidDataException();
        byte[] clear = UserProtection.Unprotect(Files.Read(Path.Combine(directory, "secrets.bin"), 32 * 1024));
        try
        {
            using var secrets = JsonDocument.Parse(clear);
            var raw = secrets.RootElement;
            string[] fields = ["schemaVersion", "installationId", "generation", "registrationSha256", "daemonAuthToken", "environmentEncryptionKey"];
            StrictJson.Fields(raw, registration.NativeSqlite ? fields : [..fields, "runtimePassword"]);
            var credentials = new RuntimeSecrets(raw.GetProperty("schemaVersion").GetInt32(), raw.GetProperty("installationId").GetGuid(),
                raw.GetProperty("generation").GetGuid(), StrictJson.Text(raw, "registrationSha256", 64),
                registration.NativeSqlite ? null : StrictJson.Text(raw, "runtimePassword", 128),
                StrictJson.Text(raw, "daemonAuthToken", 128), StrictJson.Text(raw, "environmentEncryptionKey", 44));
            credentials.Check(registration, metadata);
            return new(registration, credentials, registration.LegacyDatabase is { } legacy ? CaFile(legacy.Selection) : null);
        }
        finally { CryptographicOperations.ZeroMemory(clear); }
    }

    // The caller holds the configuration lease. Immutable generations are visible
    // to readers only after replacement of the single selector.
    internal void Commit(Registration registration, string? password, string token, string key)
    {
        registration.Check();
        if (HasCurrent)
        {
            var current = Read();
            if (current.Registration.InstallationId != registration.InstallationId ||
                current.Registration.RuntimeRoot != registration.RuntimeRoot ||
                current.Registration.WebPort != registration.WebPort ||
                current.Registration.DaemonPort != registration.DaemonPort ||
                current.Registration.LegacyDatabase != registration.LegacyDatabase ||
                current.Registration.SchemaVersion != registration.SchemaVersion ||
                current.Secrets.RuntimePassword != password || current.Secrets.DaemonAuthToken != token ||
                current.Secrets.EnvironmentEncryptionKey != key)
                throw new InvalidDataException();
            return;
        }
        string directory = Generation(registration.Generation);
        if (PrivateFiles.Exists(directory)) throw new InvalidDataException();
        Files.EnsureDirectory(directory);
        byte[] metadata = StrictJson.Write(registration);
        var secrets = new RuntimeSecrets(registration.SchemaVersion, registration.InstallationId, registration.Generation,
            StrictJson.Digest(metadata), password, token, key);
        secrets.Check(registration, metadata);
        byte[] plaintext = StrictJson.Write(secrets);
        try
        {
            Files.Publish(Path.Combine(directory, "installation.json"), metadata, false);
            Files.Publish(Path.Combine(directory, "secrets.bin"), UserProtection.Protect(plaintext), false);
            _ = ReadGeneration(registration.Generation);
            Files.Publish(Current, StrictJson.Write(new Pointer(2, registration.Generation)), false);
        }
        finally { CryptographicOperations.ZeroMemory(plaintext); }
    }
}
