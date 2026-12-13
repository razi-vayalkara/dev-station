using System.Text.Json;

namespace DevStation.Launcher;

internal static partial class SetupHost
{
    private static async Task<object> SqliteMaintenanceAsync(string operation, JsonElement request,
        ConfigurationStore store, CancellationToken stop)
    {
        bool migrate = operation == "maint-sqlite-migrate";
        bool backup = operation == "maint-sqlite-backup";
        bool restore = operation == "maint-sqlite-restore";
        if (!migrate && !backup && !restore) throw new SetupFailure("INVALID_OPERATION");
        string[] fields = ["operation", "destination", "manifestSha256", "confirmation"];
        StrictJson.Fields(request, migrate ? [.. fields, "username", "password"] :
            restore ? [.. fields, "backupId"] : fields);

        using var setupLease = new MaintenanceChannel.Lease(store);
        var current = store.Read();
        var registration = current.Registration;
        string root = registration.RuntimeRoot;
        string digest = Digest(request, "manifestSha256");
        if (Canonical(request, "destination") != root ||
            InstallationActivation.Read(store, "activation.json") != InstallationActivation.For(registration, digest) ||
            PrivateFiles.Exists(Path.Combine(store.JournalRoot, MaintenanceChannel.JournalName)))
            throw new SetupFailure("INSTALLATION_RECOVERY_REQUIRED");
        using var runtimePins = new DirectoryPins(root);
        VerifyInventory(root, digest, installed: true);

        var identity = LogonIdentity.Current();
        var configuration = new LauncherConfiguration(store.Root,
            new(registration.InstallationId, root, registration.WebPort, registration.DaemonPort,
                registration.LegacyDatabase, registration.Generation, registration.NativeSqlite),
            new(registration.LegacyDatabase?.Url(current.Secrets.RuntimePassword!) ?? "", current.Secrets.DaemonAuthToken,
                current.Secrets.EnvironmentEncryptionKey), current.CaFile);
        var instances = new InstanceStore(configuration, identity);
        string confirmation = StrictJson.Text(request, "confirmation", 36);
        var running = instances.Read();
        if (running is not null)
        {
            if (confirmation == "idle") throw new SetupFailure("WORKLOAD_CHANGED");
            var result = await MaintenanceChannel.CallAsync(store, configuration.Installation, running,
                identity, "confirm", confirmation, stop);
            if (result.Status != "accepted") throw new SetupFailure("WORKLOAD_CHANGED");
        }
        else if (confirmation != "idle") throw new SetupFailure("WORKLOAD_CHANGED");

        using var fence = await MaintenanceWriterFence.AcquireAsync(store, configuration, identity, setupLease, stop,
            requireCleanShutdown: running is not null);
        var state = new SqliteInstallationState(store, registration.NativeSqlite);
        var provisioner = new ProvisioningClient(root, digest);
        string key = current.Secrets.EnvironmentEncryptionKey;

        if (migrate)
        {
            var selected = await MigrateLegacySqliteAsync(store, current, configuration, fence, root, digest,
                StrictJson.Text(request, "username", 63), SecretText(request, "password", 4096), stop);
            return new { ok = true, state = "active", generation = selected.Binding.Generation };
        }

        var active = state.Read(registration.InstallationId, verifyDirectory: backup) ?? throw new SetupFailure("SQLITE_RECOVERY_REQUIRED");
        if (registration.LegacyDatabase is { } source) active.Binding.CheckSource(registration.InstallationId, source);
        Guid backupId = backup ? Guid.NewGuid() : request.GetProperty("backupId").GetGuid();
        if (backupId == Guid.Empty) throw new SetupFailure("INVALID_CONFIGURATION");
        string backups = Path.Combine(store.Root, "State", "SQLiteBackups");
        string backupRoot = Path.Combine(backups, backupId.ToString("N"));
        if (backup)
        {
            store.Files.EnsureDirectory(backups);
            store.Files.EnsureDirectory(backupRoot);
        }
        store.Files.RequireDirectory(backupRoot);
        using var backupPins = new DirectoryPins(backupRoot);
        string receiptPath = Path.Combine(backupRoot, "receipt.json");
        if (backup)
        {
            string activeRoot = state.DirectoryFor(active.Slot);
            using var activePins = new DirectoryPins(activeRoot);
            var result = await Call("sqlite-backup", new { root = activeRoot, backupRoot, identity = active.Binding, key }, active.Binding);
            var receipt = result.GetProperty("receipt");
            StrictJson.Fields(receipt, "snapshot", "tag");
            store.Files.Publish(receiptPath, StrictJson.Write(receipt), replace: false);
            return new { ok = true, state = "backed-up", backupId };
        }

        using var receiptDocument = JsonDocument.Parse(store.Files.Read(receiptPath, 8192));
        var destination = active with { Slot = Guid.NewGuid() };
        string destinationRoot = state.PrepareDirectory(fence, destination.Slot);
        using var destinationPins = new DirectoryPins(destinationRoot);
        _ = await Call("sqlite-restore", new {
            root = destinationRoot, backupRoot, receipt = receiptDocument.RootElement, identity = active.Binding, key
        }, active.Binding);
        state.Publish(fence, destination);
        return new { ok = true, state = "restored", generation = active.Binding.Generation };

        async Task<JsonElement> Call(string action, object input, SqliteGenerationBinding binding)
        {
            var result = await provisioner.CallAsync(action, input, checkpoint =>
            {
                fence.RequireHeld(store);
                StrictJson.Fields(checkpoint, "action");
                switch (StrictJson.Text(checkpoint, "action", 24))
                {
                    case "fence": break;
                    case "verify-rollback": state.RequireStoragePolicy(registration.InstallationId, binding); break;
                    default: throw new SetupFailure("PROVISIONER_PROTOCOL");
                }
            }, stop);
            fence.RequireHeld(store);
            if (!result.GetProperty("ok").GetBoolean())
                throw new SetupFailure(StrictJson.Text(result, "code", 64));
            return result;
        }
    }

    private static async Task<SqliteSelection> MigrateLegacySqliteAsync(ConfigurationStore store, ConfigurationGeneration current,
        LauncherConfiguration configuration, MaintenanceWriterFence fence, string package, string digest,
        string username, string password, CancellationToken stop)
    {
        var registration = current.Registration;
        if (registration.LegacyDatabase is not { } database) throw new SetupFailure("INVALID_OPERATION");
        var state = new SqliteInstallationState(store);
        var boundary = new SqliteRollbackBoundary(store);
        var generation = Guid.NewGuid();
        var initial = state.Begin(fence, new(new(registration.InstallationId, generation,
            SqliteGenerationBinding.Fingerprint(registration.InstallationId, database)), generation));
        if (state.HasSealedSelection) return state.Read(registration.InstallationId)!;
        string directory = state.PrepareDirectory(fence, initial.Slot);
        using var pins = new DirectoryPins(directory);
        var result = await new ProvisioningClient(package, digest).CallAsync("sqlite-migrate", new {
            root = directory, identity = initial.Binding, key = current.Secrets.EnvironmentEncryptionKey,
            environment = configuration.LegacyMigrationEnvironment(), username, password
        }, checkpoint =>
        {
            fence.RequireHeld(store);
            StrictJson.Fields(checkpoint, "action");
            switch (StrictJson.Text(checkpoint, "action", 24))
            {
                case "fence": break;
                case "close-rollback": boundary.Close(fence, initial.Binding); break;
                case "verify-rollback": boundary.RequireClosed(registration.InstallationId, initial.Binding); break;
                default: throw new SetupFailure("PROVISIONER_PROTOCOL");
            }
        }, stop);
        if (!result.GetProperty("ok").GetBoolean()) throw new SetupFailure(StrictJson.Text(result, "code", 64));
        state.Publish(fence, initial);
        return initial;
    }
}
