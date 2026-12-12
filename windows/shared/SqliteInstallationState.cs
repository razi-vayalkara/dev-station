using System.Security.Cryptography;
using System.Text.Json;

namespace DevStation.Launcher;

internal sealed record SqliteSelection(SqliteGenerationBinding Binding, Guid Slot);

internal sealed class SqliteInstallationState(ConfigurationStore store, bool native = false)
{
    private const string IntentName = "sqlite-intent.bin";
    private const string SelectionName = "sqlite-selection.bin";
    private const string SealName = "sqlite-selection-sealed.bin";
    private readonly SqliteRollbackBoundary boundary = new(store);
    private sealed record ProtectedSelection(int Version, string Purpose, SqliteSelection Selection);

    internal static string NativeFingerprint(Guid installation) =>
        StrictJson.Digest(StrictJson.Write(new[] { "DevStation native SQLite v1", installation.ToString("D") }));

    internal void RequireStoragePolicy(Guid installation, SqliteGenerationBinding binding)
    {
        if (!native) boundary.RequireClosed(installation, binding);
        else if (boundary.BlocksLegacyRuntime || binding.SourceFingerprint != NativeFingerprint(installation)) throw Invalid();
    }

    internal bool Started => Exists(IntentName) || Exists(SelectionName) || Exists(SealName) || boundary.BlocksLegacyRuntime || PrivateFiles.Exists(StorageRoot);

    internal SqliteSelection? Read(Guid installation, bool verifyDirectory = true)
    {
        if (!Started) return null;
        var initial = RequireIntent(installation);
        var selected = Require(SelectionName, installation);
        if (selected.Binding != initial.Binding || Require(SealName, installation) != initial) throw Invalid();
        RequireStoragePolicy(installation, selected.Binding);
        if (verifyDirectory) store.Files.RequireDirectory(DirectoryFor(selected.Slot));
        return selected;
    }

    internal SqliteSelection Begin(MaintenanceWriterFence fence, SqliteSelection initial)
    {
        fence.RequireHeld(store);
        if (!Started) Save(IntentName, initial, replace: false);
        var actual = RequireIntent(fence.InstallationId);
        if (actual.Binding.SourceFingerprint != initial.Binding.SourceFingerprint) throw Invalid();
        if (native || boundary.BlocksLegacyRuntime) RequireStoragePolicy(fence.InstallationId, actual.Binding);
        if (Exists(SealName)) _ = Read(fence.InstallationId, verifyDirectory: false);
        else if (Exists(SelectionName) && Require(SelectionName, fence.InstallationId) != actual) throw Invalid();
        return actual;
    }

    internal void Publish(MaintenanceWriterFence fence, SqliteSelection selection)
    {
        fence.RequireHeld(store);
        var initial = RequireIntent(fence.InstallationId);
        RequireStoragePolicy(fence.InstallationId, selection.Binding);
        if (initial.Binding != selection.Binding) throw Invalid();
        store.Files.RequireDirectory(DirectoryFor(selection.Slot));
        if (Exists(SealName)) _ = Read(fence.InstallationId, verifyDirectory: false);
        else if (selection != initial || (Exists(SelectionName) && Require(SelectionName, fence.InstallationId) != initial)) throw Invalid();
        Save(SelectionName, selection, replace: true);
        if (!Exists(SealName)) Save(SealName, initial, replace: false);
        if (Read(fence.InstallationId) != selection) throw Invalid();
        fence.RequireHeld(store);
    }

    private string StorageRoot => Path.Combine(store.Root, "State", "SQLite");

    internal string DirectoryFor(Guid slot) => Path.Combine(StorageRoot, slot.ToString("N"));

    internal string PrepareDirectory(MaintenanceWriterFence fence, Guid slot)
    {
        fence.RequireHeld(store);
        string directory = DirectoryFor(slot);
        store.Files.EnsureDirectory(Path.GetDirectoryName(directory)!);
        store.Files.EnsureDirectory(directory);
        return directory;
    }

    internal bool HasSealedSelection => Exists(SealName);

    private SqliteSelection RequireIntent(Guid installation)
    {
        var intent = Require(IntentName, installation);
        if (intent.Slot != intent.Binding.Generation) throw Invalid();
        return intent;
    }

    private bool Exists(string name) => PrivateFiles.Exists(Path.Combine(store.JournalRoot, name));

    private SqliteSelection Require(string name, Guid installation)
    {
        byte[] clear = UserProtection.Unprotect(store.Files.Read(Path.Combine(store.JournalRoot, name), 8192));
        try
        {
            using var json = JsonDocument.Parse(clear);
            var raw = json.RootElement.GetProperty("selection");
            StrictJson.Fields(raw, "binding", "slot");
            StrictJson.Fields(raw.GetProperty("binding"), "installation", "generation", "sourceFingerprint");
            var record = StrictJson.Read<ProtectedSelection>(json.RootElement, "version", "purpose", "selection");
            if (record.Version != 1 || record.Purpose != name) throw Invalid();
            var selected = record.Selection;
            selected.Binding.Check(installation);
            if (selected.Slot == Guid.Empty) throw Invalid();
            return selected;
        }
        finally { CryptographicOperations.ZeroMemory(clear); }
    }

    private void Save(string name, SqliteSelection value, bool replace)
    {
        byte[] clear = StrictJson.Write(new ProtectedSelection(1, name, value));
        try { store.Files.Publish(Path.Combine(store.JournalRoot, name), UserProtection.Protect(clear), replace); }
        finally { CryptographicOperations.ZeroMemory(clear); }
    }

    private static InvalidDataException Invalid() => new("SQLite installation selection is invalid.");
}
