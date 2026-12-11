using System.Security.Cryptography;
using System.Text.Json;

namespace DevStation.Launcher;

internal static partial class SetupHost
{
    private static Guid RecoveryInstallationId(JsonElement recovery)
    {
        var (id, key) = OpenRecoveryArtifact(recovery);
        CryptographicOperations.ZeroMemory(key);
        return id;
    }

    private static (Guid Id, byte[] Key) OpenRecoveryArtifact(JsonElement recovery)
    {
        StrictJson.Fields(recovery, "backup", "passphrase", "cluster", "oid");
        string backup = Canonical(recovery, "backup");
        string passphrase = SecretText(recovery, "passphrase", 512);
        if (passphrase.Length < 16) throw new SetupFailure("BACKUP_PASSPHRASE_REQUIRED");
        // A replacement user reads only the portable, authenticated ciphertext. The original DPAPI files are never opened.
        return ReadKeyBackup(SafePaths.ReadBounded(backup, 4096), passphrase);
    }

    private static async Task<object> RecoverAccountAsync(ProvisioningInput input, JsonElement recovery, ConfigurationStore store,
        bool commit, CancellationToken stop, string? suppliedConfirmation = null)
    {
        using var lease = store.Lock();
        if (store.HasCurrent || store.HasLegacy || ReadJournal(store, input.installationId, DatabaseSelection.Read(input.endpoint)) is not null)
            throw new SetupFailure("CONFIGURATION_CONFLICT");
        var (id, recovered) = OpenRecoveryArtifact(recovery);
        try
        {
            if (id != input.installationId) throw new SetupFailure("BACKUP_BINDING_MISMATCH");
            var selection = DatabaseSelection.Read(input.endpoint);
            selection.Check();
            if (selection.CaSha256 is not null || input.caSource is not null && selection.Tls != "verify-full")
                throw new SetupFailure("DATABASE_BINDING_MISMATCH");
            if (input.caSource is not null) selection = selection with { CaSha256 = store.SaveCa(input.caSource) };
            var binding = new DatabaseBinding(selection, StrictJson.Text(recovery, "cluster", 20),
                StrictJson.Text(recovery, "oid", 10), input.username);
            binding.Check(id);
            var confirmation = StrictJson.Digest(StrictJson.Write(new { input.manifestSha256, input.runtimeRoot, id, binding }));
            if (commit && suppliedConfirmation != confirmation) throw new SetupFailure("PREVIEW_CHANGED");
            using var web = Listen(7700);
            using var daemon = Listen(7701);
            var registration = new Registration(2, id, input.runtimeRoot, ((System.Net.IPEndPoint)web.LocalEndpoint).Port,
                ((System.Net.IPEndPoint)daemon.LocalEndpoint).Port, Guid.NewGuid(), binding);
            var secrets = new RuntimeSecrets(2, id, registration.Generation, "", input.password, Token(), Convert.ToBase64String(recovered));
            await VerifyAsync(new ProvisioningClient(input.packageRoot, input.manifestSha256), binding, secrets,
                store.CaFile(selection), stop, requireCurrentSchema: true);
            if (!commit) return new
            {
                ok = true, state = "preview", confirmation, canProvision = true, needsVerifiedBackup = false,
                classification = "verified-account-recovery", operations = new[] { "protect-recovered-configuration" },
                migrations = Array.Empty<string>(),
            };
            string recoveredIdentity = Path.Combine(store.JournalRoot, "recovered-account.json");
            store.Files.Publish(recoveredIdentity, StrictJson.Write(new { id, binding }), replace: PrivateFiles.Exists(recoveredIdentity));
            store.Commit(registration, secrets.RuntimePassword, secrets.DaemonAuthToken, secrets.EnvironmentEncryptionKey);
            return Prepared(store.Read().Registration);
        }
        finally { CryptographicOperations.ZeroMemory(recovered); }
    }
}
