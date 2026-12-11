using System.IO;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text.Json;

namespace DevStation.Launcher;

internal static partial class SetupHost
{
    private sealed record RestoreReceipt(Guid InstallationId, string Cluster, string Oid, string OldManifest,
        string NewManifest, string ArchiveSha256, string Database, string RestoreOid, long VerifiedAt, Guid KeyBackupId);

    private static async Task UpgradeSchemaAsync(ConfigurationStore store, ConfigurationGeneration current,
        MaintenanceJournal journal, string source, string target, JsonElement request, Action<string> markMigration, CancellationToken stop)
    {
        bool interrupted = journal.Phase == "schema-migrating";
        bool priorAuthorization = journal.Phase == "schema-authorized";
        if (!request.TryGetProperty("databaseAuthorization", out var authorization) || authorization.ValueKind != JsonValueKind.Object)
            throw new SetupFailure(interrupted ? "SCHEMA_RECOVERY_REQUIRED" : "VERIFIED_BACKUP_REQUIRED");
        StrictJson.Fields(authorization, "username", "password", "receipt", "archive", "passphrase");
        var registration = current.Registration;
        var binding = registration.Database;
        var selection = binding.Selection;
        var previous = ReadInventory(source, journal.OldManifest);
        var next = ReadInventory(target, journal.NewManifest);
        string[] oldMigrations = MigrationFiles(previous);
        string[] newMigrations = MigrationFiles(next);
        if (Version.Parse(journal.NewVersion) <= Version.Parse(journal.OldVersion) || oldMigrations.Length == 0 ||
            newMigrations.Length <= oldMigrations.Length || !newMigrations.Take(oldMigrations.Length).SequenceEqual(oldMigrations))
            throw new SetupFailure("INVALID_UPGRADE_HISTORY");
        using var oldCatalog = Catalog(source, previous);
        using var nextCatalog = Catalog(target, next);
        var sourceFingerprints = new Dictionary<string, string>();
        foreach (string major in new[] { "17", "18" })
        {
            var before = oldCatalog.RootElement.GetProperty("catalog").GetProperty(major).GetProperty("history");
            var after = nextCatalog.RootElement.GetProperty("catalog").GetProperty(major).GetProperty("history");
            if (before.GetArrayLength() != oldMigrations.Length + 1 || after.GetArrayLength() != newMigrations.Length + 1 ||
                !before.EnumerateArray().Select(value => value.GetString())
                    .SequenceEqual(after.EnumerateArray().Take(before.GetArrayLength()).Select(value => value.GetString())))
                throw new SetupFailure("INVALID_UPGRADE_HISTORY");
            sourceFingerprints.Add(major, before[oldMigrations.Length].GetString() ?? throw new InvalidDataException());
        }

        string proofPath = Path.Combine(store.Root, "Backups", "upgrade-" + journal.NewManifest + ".json");
        RestoreReceipt proof;
        if (interrupted || priorAuthorization && authorization.GetProperty("receipt").GetString() == "")
            proof = ParseReceipt(store.Files.Read(proofPath, 8192));
        else
        {
            string receipt = Canonical(authorization, "receipt");
            proof = ParseReceipt(store.Files.Read(receipt, 8192));
        }
        if (proof.InstallationId != registration.InstallationId || proof.Cluster != binding.Cluster || proof.Oid != binding.Oid ||
            proof.OldManifest != journal.OldManifest || proof.NewManifest != journal.NewManifest || proof.Database == selection.Database)
            throw new SetupFailure("BACKUP_BINDING_MISMATCH");

        string archive = Canonical(authorization, "archive");
        using var archivePins = new DirectoryPins(Path.GetDirectoryName(archive)!);
        using var file = new FileStream(PrivateFiles.OpenChecked(archive, false, 0x80000000, FileShare.Read), FileAccess.Read);
        store.Files.Validate(file.GetAccessControl());
        byte[] header = new byte[5];
        file.ReadExactly(header);
        file.Position = 0;
        if (!header.AsSpan().SequenceEqual("PGDMP"u8) || Convert.ToHexStringLower(await SHA256.HashDataAsync(file, stop)) != proof.ArchiveSha256)
            throw new SetupFailure("BACKUP_ARCHIVE_MISMATCH");
        VerifyKeyBackup(store, current, proof.KeyBackupId, SecretText(authorization, "passphrase", 512));

        var client = new ProvisioningClient(target, journal.NewManifest);
        var input = new
        {
            endpoint = Endpoint(selection, current.CaFile), installationId = registration.InstallationId,
            username = StrictJson.Text(authorization, "username", 63), password = SecretText(authorization, "password", 4096),
            current.Secrets.RuntimePassword, current.Secrets.EnvironmentEncryptionKey, allowKeyImport = true,
            upgrade = new { binding.Cluster, binding.Oid, interrupted, priorAuthorization, sourceCount = oldMigrations.Length, sourceFingerprints,
                backup = new { proof.Database, oid = proof.RestoreOid, proof.ArchiveSha256, proof.VerifiedAt } },
        };
        JsonElement? recorded = ReadJournal(store, registration.InstallationId, selection);
        if (recorded is null && !interrupted)
        {
            using var recovered = JsonDocument.Parse(store.Files.Read(Path.Combine(store.JournalRoot, "recovered-account.json"), 16 * 1024));
            var link = recovered.RootElement;
            StrictJson.Fields(link, "id", "binding");
            if (link.GetProperty("id").GetGuid() != registration.InstallationId || DatabaseBinding.Read(link.GetProperty("binding")) != binding)
                throw new SetupFailure("JOURNAL_BINDING_MISMATCH");
            var checkedRoles = await client.CallAsync("inspect-recovered-roles", new
            {
                input.endpoint, input.installationId, input.username, input.password,
                recoveredDatabase = new { binding.Cluster, binding.Oid },
            }, null, null, null, stop);
            if (!checkedRoles.GetProperty("ok").GetBoolean()) throw DatabaseError(checkedRoles);
            recorded = checkedRoles.GetProperty("journal");
        }
        JsonElement checkpoint = recorded ?? throw new SetupFailure("JOURNAL_BINDING_MISMATCH");
        VerifyCheckpoint(checkpoint);
        var preview = await client.CallAsync("preview", input, checkpoint, null, null, stop);
        if (!preview.TryGetProperty("confirmation", out _)) throw DatabaseError(preview);
        if (StrictJson.Text(preview, "cluster", 20) != binding.Cluster) throw new SetupFailure("DATABASE_BINDING_MISMATCH");
        var result = await client.CallAsync("schema-upgrade", input, checkpoint, Digest(preview, "confirmation"), value =>
        {
            if (value.TryGetProperty("transition", out var transition))
            {
                if (interrupted || transition.GetString() != "migration-start") throw new SetupFailure("JOURNAL_BINDING_MISMATCH");
                var state = JsonSerializer.SerializeToElement(value.EnumerateObject().Where(property => property.Name != "transition")
                    .ToDictionary(property => property.Name, property => property.Value));
                VerifyCheckpoint(state);
                if (state.GetProperty("stage").GetString() != "migrating") throw new SetupFailure("JOURNAL_BINDING_MISMATCH");
                markMigration("schema-migrating");
                return;
            }
            VerifyCheckpoint(value);
            if (StrictJson.Text(value, "stage", 30) == "migrating" && !interrupted)
            {
                store.Files.Publish(proofPath, StrictJson.Write(proof), replace: PrivateFiles.Exists(proofPath));
                markMigration("schema-authorized");
            }
            string provisioning = Path.Combine(store.JournalRoot, "provisioning.json");
            store.Files.Publish(provisioning, StrictJson.Write(value), replace: PrivateFiles.Exists(provisioning));
        }, stop);
        if (!result.GetProperty("ok").GetBoolean()) throw DatabaseError(result);
        if (result.GetProperty("migrations").GetInt32() != newMigrations.Length || result.GetProperty("oid").GetString() != binding.Oid ||
            result.GetProperty("cluster").GetString() != binding.Cluster || result.GetProperty("installationId").GetGuid() != registration.InstallationId)
            throw new SetupFailure("DATABASE_BINDING_MISMATCH");
        await VerifyAsync(client, binding, current.Secrets, current.CaFile, stop, requireCurrentSchema: true);

        void VerifyCheckpoint(JsonElement value)
        {
            CheckJournal(value, registration.InstallationId, selection);
            if (value.GetProperty("oid").GetString() != binding.Oid || value.GetProperty("cluster").GetString() != binding.Cluster ||
                value.GetProperty("stage").GetString() is not ("complete" or "migrating"))
                throw new SetupFailure("JOURNAL_BINDING_MISMATCH");
        }
    }

    private static RestoreReceipt ParseReceipt(byte[] bytes)
    {
        using var json = JsonDocument.Parse(bytes);
        return StrictJson.Read<RestoreReceipt>(json.RootElement, "installationId", "cluster", "oid", "oldManifest", "newManifest",
            "archiveSha256", "database", "restoreOid", "verifiedAt", "keyBackupId");
    }

    private static string[] MigrationFiles(MaintenanceInventory inventory) => inventory.SchemaFiles.Where(file =>
        file.StartsWith("prisma/migrations/", StringComparison.Ordinal) && file.Contains("/migration.sql=", StringComparison.Ordinal)).ToArray();

    private static JsonDocument Catalog(string root, MaintenanceInventory inventory)
    {
        const string name = "scripts/windows-installer-schema.json";
        byte[] bytes = SafePaths.ReadBounded(Path.Combine(root, name), 1024 * 1024);
        if (!inventory.Files.TryGetValue(name, out var file) || file.Size != bytes.Length || file.Hash != StrictJson.Digest(bytes))
            throw new SetupFailure("PACKAGE_INTEGRITY");
        return JsonDocument.Parse(bytes);
    }
}
