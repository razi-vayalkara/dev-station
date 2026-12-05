using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace DevStation.Launcher;

internal static partial class SetupHost
{
    private sealed record KeyBackup(int Version, Guid InstallationId, DateTimeOffset Created, string Salt,
        string Nonce, string Tag, string Ciphertext);

    private static object BackupKey(string operation, JsonElement request, ConfigurationStore store)
    {
        bool verify = operation == "maint-check-key";
        StrictJson.Fields(request, verify ? ["operation", "passphrase", "backupId"] : ["operation", "passphrase"]);
        string passphrase = SecretText(request, "passphrase", 512);
        if (passphrase.Length < 16) throw new SetupFailure("BACKUP_PASSPHRASE_REQUIRED");
        var current = store.Read();
        using var lease = store.Files.Lock(Path.Combine(store.JournalRoot, MaintenanceChannel.LeaseName));
        string folder = Path.Combine(store.Root, "Backups");
        store.Files.EnsureDirectory(folder);
        Guid backupId = verify ? request.GetProperty("backupId").GetGuid() : Guid.NewGuid();
        if (backupId == Guid.Empty) throw new InvalidDataException();
        string path = Path.Combine(folder, "environment-key-" + backupId.ToString("N") + ".json");
        byte[] secret = Convert.FromBase64String(current.Secrets.EnvironmentEncryptionKey);
        try
        {
            if (!verify)
            {
                byte[] salt = RandomNumberGenerator.GetBytes(32);
                byte[] nonce = RandomNumberGenerator.GetBytes(12);
                byte[] tag = new byte[16];
                byte[] encrypted = new byte[32];
                DateTimeOffset created = DateTimeOffset.UtcNow;
                byte[] wrap = Derive(passphrase, salt);
                try
                {
                    using var cipher = new AesGcm(wrap, tag.Length);
                    cipher.Encrypt(nonce, secret, encrypted, tag, AdditionalData(current.Registration.InstallationId, created));
                    var next = new KeyBackup(1, current.Registration.InstallationId, created, Convert.ToBase64String(salt),
                        Convert.ToBase64String(nonce), Convert.ToBase64String(tag), Convert.ToBase64String(encrypted));
                    store.Files.Publish(path, StrictJson.Write(next), replace: false);
                }
                finally { CryptographicOperations.ZeroMemory(wrap); }
            }
            VerifyKeyBackup(store, current, backupId, passphrase);
            return new { ok = true, state = "backup-key-verified", backupId, backupFile = path };
        }
        finally { CryptographicOperations.ZeroMemory(secret); }
    }

    private static void VerifyKeyBackup(ConfigurationStore store, ConfigurationGeneration current, Guid backupId, string passphrase)
    {
        if (backupId == Guid.Empty || passphrase.Length < 16) throw new SetupFailure("BACKUP_BINDING_MISMATCH");
        string path = Path.Combine(store.Root, "Backups", "environment-key-" + backupId.ToString("N") + ".json");
        var (installationId, restored) = ReadKeyBackup(store.Files.Read(path, 4096), passphrase);
        byte[] secret = Convert.FromBase64String(current.Secrets.EnvironmentEncryptionKey);
        try
        {
            if (installationId != current.Registration.InstallationId || !CryptographicOperations.FixedTimeEquals(restored, secret))
                throw new SetupFailure("BACKUP_BINDING_MISMATCH");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(secret);
            CryptographicOperations.ZeroMemory(restored);
        }
    }

    private static (Guid InstallationId, byte[] Key) ReadKeyBackup(byte[] bytes, string passphrase)
    {
        using var json = JsonDocument.Parse(bytes);
        var artifact = StrictJson.Read<KeyBackup>(json.RootElement, "version", "installationId", "created", "salt", "nonce", "tag", "ciphertext");
        if (artifact.Version != 1 || artifact.InstallationId == Guid.Empty) throw new SetupFailure("BACKUP_BINDING_MISMATCH");
        byte[] restored = new byte[32];
        byte[] key = Derive(passphrase, Convert.FromBase64String(artifact.Salt));
        bool success = false;
        try
        {
            using var cipher = new AesGcm(key, 16);
            cipher.Decrypt(Convert.FromBase64String(artifact.Nonce), Convert.FromBase64String(artifact.Ciphertext),
                Convert.FromBase64String(artifact.Tag), restored, AdditionalData(artifact.InstallationId, artifact.Created));
            success = true;
            return (artifact.InstallationId, restored);
        }
        catch (CryptographicException) { throw new SetupFailure("BACKUP_DECRYPTION_FAILED"); }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
            if (!success) CryptographicOperations.ZeroMemory(restored);
        }
    }

    private static byte[] Derive(string passphrase, byte[] salt)
    {
        if (salt.Length != 32) throw new InvalidDataException();
        return Rfc2898DeriveBytes.Pbkdf2(passphrase.AsSpan(), salt, 600_000, HashAlgorithmName.SHA256, 32);
    }

    private static byte[] AdditionalData(Guid installation, DateTimeOffset created) =>
        Encoding.UTF8.GetBytes(FormattableString.Invariant($"DevStation/environment-key/v1|{installation:N}|{created:O}"));
}
