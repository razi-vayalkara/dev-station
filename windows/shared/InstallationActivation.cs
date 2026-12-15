using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace DevStation.Launcher;

internal sealed record InstallationActivation(Guid InstallationId, Guid Generation, string RuntimeRoot,
    string ManifestSha256, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] DatabaseBinding? Database = null)
{
    internal static InstallationActivation For(Registration registration, string digest) =>
        new(registration.InstallationId, registration.Generation, registration.RuntimeRoot, digest, registration.LegacyDatabase);

    internal static InstallationActivation Read(ConfigurationStore store, string name)
    {
        using var document = JsonDocument.Parse(store.Files.Read(Path.Combine(store.JournalRoot, name), 16 * 1024));
        var raw = document.RootElement;
        string[] fields = ["installationId", "generation", "runtimeRoot", "manifestSha256"];
        return StrictJson.Read<InstallationActivation>(raw, raw.TryGetProperty("database", out _) ? [..fields, "database"] : fields);
    }

    internal static string ManifestDigest(string root)
    {
        string path = Path.Combine(root, "runtime-manifest.json");
        SafePaths.Verify(path);
        using var stream = File.OpenRead(path);
        if (stream.Length is < 1 or > 16 * 1024 * 1024) throw new InvalidDataException();
        return Convert.ToHexStringLower(SHA256.HashData(stream));
    }

    internal static void Authorize(ConfigurationStore store, Installation installation, string root, bool probe)
    {
        var registration = store.Read().Registration;
        string ready = Path.Combine(store.JournalRoot, "activation.json");
        if (registration.InstallationId != installation.Id || registration.Generation != installation.Generation ||
            PrivateFiles.Exists(ready) == probe)
            throw new InvalidDataException();
        if (probe)
        {
            if (!Console.IsInputRedirected) throw new InvalidDataException();
            string lease = Path.Combine(store.JournalRoot, "installation.lock");
            if (!PrivateFiles.Exists(lease)) throw new InvalidDataException();
            try
            {
                using var inactive = PrivateFiles.OpenChecked(lease, false, 0x80000000, FileShare.ReadWrite);
                throw new InvalidDataException();
            }
            catch (System.ComponentModel.Win32Exception error) when (error.NativeErrorCode == 32) { }
            byte[] expected = store.Files.Read(Path.Combine(store.JournalRoot, "probe.bin"), 32);
            byte[] offered = new byte[32];
            try
            {
                using var input = Console.OpenStandardInput();
                input.ReadExactly(offered);
                if (!CryptographicOperations.FixedTimeEquals(expected, offered)) throw new InvalidDataException();
            }
            finally { CryptographicOperations.ZeroMemory(expected); CryptographicOperations.ZeroMemory(offered); }
        }
        if (Read(store, probe ? "candidate.json" : "activation.json") != For(registration, ManifestDigest(root)))
            throw new InvalidDataException();
    }
}
