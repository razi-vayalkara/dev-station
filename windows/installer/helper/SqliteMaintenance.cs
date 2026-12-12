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
                registration.Database, registration.Generation),
            new(registration.Database.Url(current.Secrets.RuntimePassword), current.Secrets.DaemonAuthToken,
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

        using var fence = await MaintenanceWriterFence.AcquireAsync(store, configuration, identity, setupLease, stop);
        var state = new SqliteInstallationState(store);
        var boundary = new SqliteRollbackBoundary(store);
        var provisioner = new ProvisioningClient(root, digest);
        string key = current.Secrets.EnvironmentEncryptionKey;

        if (migrate)
        {
            string username = StrictJson.Text(request, "username", 63);
            string password = SecretText(request, "password", 4096);
            string fingerprint = SqliteGenerationBinding.Fingerprint(registration.InstallationId, registration.Database);
            var generation = Guid.NewGuid();
            var initial = state.Begin(fence, new(new(registration.InstallationId, generation, fingerprint), generation));
            if (state.HasSealedSelection)
            {
                var selected = state.Read(registration.InstallationId)!;
                string selectedRoot = state.DirectoryFor(selected.Slot);
                using var selectedPins = new DirectoryPins(selectedRoot);
                _ = await Call("sqlite-verify", new { root = selectedRoot, identity = selected.Binding, key }, selected.Binding);
                return new { ok = true, state = "active", generation = selected.Binding.Generation };
            }
            string directory = state.PrepareDirectory(fence, initial.Slot);
            using var pins = new DirectoryPins(directory);
            var environment = configuration.RuntimeEnvironment("daemon");
            environment.Remove("DAEMON_AUTH_TOKEN");
            environment.Remove("DEVSTATION_ENV_ENCRYPTION_KEY");
            _ = await Call("sqlite-migrate", new { root = directory, identity = initial.Binding, key, environment, username, password }, initial.Binding);
            state.Publish(fence, initial);
            return new { ok = true, state = "active", generation = initial.Binding.Generation };
        }

        var active = state.Read(registration.InstallationId, verifyDirectory: backup) ?? throw new SetupFailure("SQLITE_RECOVERY_REQUIRED");
        active.Binding.CheckSource(registration.InstallationId, registration.Database);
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
            var result = await provisioner.CallAsync(action, input, null, null, checkpoint =>
            {
                fence.RequireHeld(store);
                StrictJson.Fields(checkpoint, "action");
                switch (StrictJson.Text(checkpoint, "action", 24))
                {
                    case "fence": break;
                    case "close-rollback" when action == "sqlite-migrate": boundary.Close(fence, binding); break;
                    case "verify-rollback": boundary.RequireClosed(registration.InstallationId, binding); break;
                    default: throw new SetupFailure("PROVISIONER_PROTOCOL");
                }
            }, stop, sqlite: true);
            fence.RequireHeld(store);
            if (!result.GetProperty("ok").GetBoolean())
                throw new SetupFailure(StrictJson.Text(result, "code", 64));
            return result;
        }
    }
}
