using System.Security.Cryptography;
using System.Text.Json;

namespace DevStation.Launcher;

internal static partial class SetupHost
{
    private static (Guid Id, byte[] Key) OpenLegacyKey(JsonElement recovery)
    {
        StrictJson.Fields(recovery, "backup", "passphrase", "cluster", "oid", "endpoint", "caSource",
            "runtimeUsername", "runtimePassword", "username", "password");
        string passphrase = SecretText(recovery, "passphrase", 512);
        if (passphrase.Length < 16) throw new SetupFailure("BACKUP_PASSPHRASE_REQUIRED");
        return ReadKeyBackup(SafePaths.ReadBounded(Canonical(recovery, "backup"), 4096), passphrase);
    }

    private static Guid LegacyRecoveryId(JsonElement recovery)
    {
        var (id, key) = OpenLegacyKey(recovery);
        CryptographicOperations.ZeroMemory(key);
        return id;
    }

    private static async Task CommitLegacyRecoveryAsync(JsonElement request, ConfigurationStore store, Guid id,
        string destination, string package, string digest, int web, int daemon, CancellationToken stop)
    {
        var selection = DatabaseSelection.Read(request.GetProperty("endpoint"));
        selection.Check();
        if (selection.CaSha256 is not null) throw new SetupFailure("DATABASE_BINDING_MISMATCH");
        if (request.GetProperty("caSource").ValueKind != JsonValueKind.Null)
        {
            if (selection.Tls != "verify-full") throw new SetupFailure("DATABASE_BINDING_MISMATCH");
            selection = selection with { CaSha256 = store.SaveCa(Canonical(request, "caSource")) };
        }
        var binding = new DatabaseBinding(selection, StrictJson.Text(request, "cluster", 20),
            StrictJson.Text(request, "oid", 10), StrictJson.Text(request, "runtimeUsername", 63));
        binding.Check(id);
        string runtimePassword = SecretText(request, "runtimePassword", 128);
        if (!RuntimeSecrets.IsToken(runtimePassword)) throw new SetupFailure("DATABASE_BINDING_MISMATCH");
        var (recoveredId, key) = OpenLegacyKey(request);
        try
        {
            if (id != recoveredId) throw new SetupFailure("BACKUP_BINDING_MISMATCH");
            var registration = new Registration(2, id, destination, web, daemon, Guid.NewGuid(), binding);
            string token = Token();
            var configuration = new LauncherConfiguration(store.Root, new(id, destination, web, daemon, binding, registration.Generation),
                new(binding.Url(runtimePassword), token, Convert.ToBase64String(key)), store.CaFile(selection));
            var result = await new ProvisioningClient(package, digest).CallAsync("sqlite-legacy-check",
                new { environment = configuration.LegacyMigrationEnvironment(), key = configuration.Secrets.EnvironmentKey },
                checkpoint => StrictJson.Fields(checkpoint, "action"), stop);
            if (!result.GetProperty("ok").GetBoolean())
                throw new SetupFailure(result.GetProperty("code").GetString() == "SQLITE_LEGACY_KEY_MISMATCH"
                    ? "BACKUP_BINDING_MISMATCH" : "DATABASE_BINDING_MISMATCH");
            store.Commit(registration, runtimePassword, token, configuration.Secrets.EnvironmentKey);
        }
        finally { CryptographicOperations.ZeroMemory(key); }
    }
}
