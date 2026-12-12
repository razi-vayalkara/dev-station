using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace DevStation.Launcher;

internal sealed record SqliteGenerationBinding(Guid Installation, Guid Generation, string SourceFingerprint)
{
    internal static string Fingerprint(Guid installation, DatabaseBinding database) =>
        StrictJson.Digest(StrictJson.Write(new[] { installation.ToString("D"), database.Cluster, database.Oid, database.Selection.Database }));

    internal void CheckSource(Guid installation, DatabaseBinding database)
    {
        Check(installation);
        if (SourceFingerprint != Fingerprint(installation, database))
            throw new InvalidDataException("SQLite source does not match the registered installation.");
    }

    internal void Check(Guid installation)
    {
        if (Installation == Guid.Empty || Installation != installation || Generation == Guid.Empty ||
            SourceFingerprint is null || !Regex.IsMatch(SourceFingerprint, @"\A[0-9a-f]{64}\z"))
            throw new InvalidDataException("SQLite generation binding is invalid.");
    }
}

internal sealed class SqliteRollbackBoundary(ConfigurationStore store)
{
    private const string Filename = "sqlite-rollback-closed.bin";
    private const int Version = 1;
    private string Pathname => Path.Combine(store.JournalRoot, Filename);
    private sealed record Prohibition(int Version, SqliteGenerationBinding Binding);

    // An unreadable record still blocks legacy activation. This check is not
    // evidence that an installation with a missing record can be rolled back.
    internal bool BlocksLegacyRuntime => PrivateFiles.Exists(Pathname);

    internal void Close(MaintenanceWriterFence fence, SqliteGenerationBinding binding)
    {
        fence.RequireHeld(store);
        binding.Check(fence.InstallationId);
        if (!BlocksLegacyRuntime)
        {
            byte[] plaintext = StrictJson.Write(new Prohibition(Version, binding));
            try { store.Files.Publish(Pathname, UserProtection.Protect(plaintext), replace: false); }
            finally { CryptographicOperations.ZeroMemory(plaintext); }
        }
        RequireClosed(fence.InstallationId, binding);
        fence.RequireHeld(store);
    }

    internal void RequireClosed(Guid installation, SqliteGenerationBinding binding)
    {
        binding.Check(installation);
        store.Files.RequireDirectory(store.JournalRoot);
        byte[] plaintext = UserProtection.Unprotect(store.Files.Read(Pathname, 8192));
        try
        {
            using var json = JsonDocument.Parse(plaintext);
            StrictJson.Fields(json.RootElement.GetProperty("binding"), "installation", "generation", "sourceFingerprint");
            var record = StrictJson.Read<Prohibition>(json.RootElement, "version", "binding");
            if (record.Version != Version || record.Binding != binding)
                throw new InvalidDataException("SQLite rollback boundary does not match the selected generation.");
        }
        finally { CryptographicOperations.ZeroMemory(plaintext); }
    }
}
