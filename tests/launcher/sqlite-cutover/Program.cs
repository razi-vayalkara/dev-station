using System.Security.Principal;
using System.Text.Json;
using DevStation.Launcher;

if (args.Length != 3) throw new InvalidOperationException("Expected operation, fixture root and pinned Node executable.");
string operation = args[0], root = args[1], runtime = args[2];
string node = Path.Combine(runtime, "node", "node.exe");
var input = JsonSerializer.Deserialize<Input>(Console.ReadLine()!, StrictJson.Options)!;
var identity = LogonIdentity.Current();
var store = new ConfigurationStore(root, new SecurityIdentifier(identity.UserSid));
if (operation == "intent") store.EnsureLayout();
var database = new DatabaseBinding(new("127.0.0.1", input.DbPort, "ds_acceptance", "disable", null),
    input.Cluster, input.Oid, "ds_r_" + input.Installation.ToString("N"));
var config = new LauncherConfiguration(root, new(input.Installation, runtime, input.WebPort, input.DaemonPort, database),
    new(database.Url(input.RuntimePassword), "unused", input.Key));
var boundary = new SqliteRollbackBoundary(store);
var state = new SqliteInstallationState(store);
var expected = new SqliteGenerationBinding(input.Installation, input.Generation, SqliteGenerationBinding.Fingerprint(input.Installation, database));
var selection = new SqliteSelection(expected, expected.Generation);
string rollback = Path.Combine(store.JournalRoot, "sqlite-rollback-closed.bin");
string seal = Path.Combine(store.JournalRoot, "sqlite-selection-sealed.bin");
string selectedFile = Path.Combine(store.JournalRoot, "sqlite-selection.bin");
string directory = state.DirectoryFor(selection.Slot);

using var budget = new CancellationTokenSource(TimeSpan.FromSeconds(45));
using var setup = new MaintenanceChannel.Lease(store);
if (operation == "intent")
{
    var instances = new InstanceStore(config, identity);
    using var peer = new WindowsPeer(Environment.ProcessId);
    var staleOwner = ProcessStamp.From(peer) with { Created = 1 };
    string generation = Guid.NewGuid().ToString("N");
    var failed = new InstanceRecord(input.Installation, generation, "stopping", "fixture", identity.Session,
        input.WebPort, input.DaemonPort, "DevStation.activate." + generation, staleOwner);
    instances.Write(failed);
    try
    {
        using var rejected = await MaintenanceWriterFence.AcquireAsync(store, config, identity, setup, budget.Token,
            requireCleanShutdown: true);
        throw new InvalidOperationException("A shutdown without a clean exit was accepted.");
    }
    catch (LauncherException error) when (error.Code == "SHUTDOWN_NOT_CLEAN") { }
    Expect(instances.Read() == failed, "failed shutdown must preserve its instance record");

    using (var held = instances.TryLock() ?? throw new InvalidOperationException("Expected an available owner lock."))
    using (var cancel = new CancellationTokenSource(TimeSpan.FromMilliseconds(150)))
    {
        try
        {
            using var rejected = await MaintenanceWriterFence.AcquireAsync(store, config, identity, setup, cancel.Token);
            throw new InvalidOperationException("A held owner lock was bypassed.");
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
        Expect(instances.Read() == failed, "a cancelled ownership check must preserve its instance record");
    }
}
using var fence = await MaintenanceWriterFence.AcquireAsync(store, config, identity, setup, budget.Token);
if (operation == "intent")
{
    Expect(new InstanceStore(config, identity).Read() is null, "recovery must clear the stale instance after checking ownership");
    Expect(!state.Started && !boundary.BlocksLegacyRuntime, "fresh fixture");
    Expect(state.Begin(fence, selection) == selection, "intent publication");
    Blocked();
}
else
{
    // Supply a fresh proposed generation, as Setup does on each retry.
    Expect(state.Begin(fence, selection with { Binding = expected with { Generation = Guid.NewGuid() } }) == selection,
        "retry must reuse protected intent");
    if (operation is "wrong-key" or "external-writer" or "retired" or "staged" or "rollback" or "active" or "selection")
    {
        Blocked();
        byte[]? prior = File.Exists(rollback) ? store.Files.Read(rollback, 8192) : null;
        if (prior is not null) boundary.RequireClosed(input.Installation, expected);
        directory = state.PrepareDirectory(fence, selection.Slot);
        await RunWorker();
        if (operation is "wrong-key" or "external-writer" or "retired" or "staged") Expect(!boundary.BlocksLegacyRuntime, "rollback record published too soon");
        else
        {
            boundary.RequireClosed(input.Installation, expected);
            if (prior is not null)
                Expect(prior.AsSpan().SequenceEqual(store.Files.Read(rollback, 8192)), "rollback record replaced on retry");
        }
        if (operation == "selection")
        {
            state.Publish(fence, selection);
            // Reconstruct the precise on-disk state after publishing selection and before its create-only seal.
            File.Delete(seal);
            Expect(File.Exists(selectedFile), "selection file was not published");
        }
        Blocked();
    }
    else if (operation == "seal")
    {
        Blocked();
        byte[] selectionBytes = store.Files.Read(selectedFile, 8192);
        byte[] rollbackBytes = store.Files.Read(rollback, 8192);
        await RunWorker();
        state.Publish(fence, selection);
        Expect(state.HasSealedSelection && state.Read(input.Installation) == selection, "recovery did not seal selection");
        Expect(rollbackBytes.AsSpan().SequenceEqual(store.Files.Read(rollback, 8192)), "seal recovery replaced rollback record");
        Expect(selectionBytes.Length > 0, "incomplete selection snapshot");
    }
    else if (operation is "runtime" or "missing-rollback")
    {
        Expect(state.Read(input.Installation) == selection, "launch selection changed after restart");
        boundary.RequireClosed(input.Installation, expected);
        if (operation == "missing-rollback")
        {
            byte[] bytes = store.Files.Read(rollback, 8192);
            File.Delete(rollback);
            Blocked();
            try { _ = state.Begin(fence, selection); throw new Exception("Missing rollback record was accepted"); }
            catch (FileNotFoundException) { }
            Expect(!File.Exists(rollback), "missing rollback record silently recreated");
            store.Files.Publish(rollback, bytes, replace: false);
        }
        config.LoadSqlite(identity);
        Expect(config.RuntimeEnvironment("daemon")["DEVSTATION_SQLITE_GENERATION"] == expected.Generation.ToString(), "Missing verified SQLite generation");
    }
    else throw new InvalidOperationException("Unexpected operation.");
}
Console.WriteLine("PASS durable boundary: " + operation);

async Task RunWorker()
{
    var env = LauncherConfiguration.StandardEnvironment();
    env["NODE_ENV"] = "production";
    using var worker = OwnedProcess.Create(node, ["--experimental-transform-types", "scripts/windows-sqlite-maintenance.mjs"],
        runtime, env, redirectOutput: true);
    var (stdout, stdin) = worker.StartProtocol();
    var pipe = new JsonPipe(new BufferedStream(stdout), stdin, budget.Token);
    var request = new { root = directory, identity = expected,
        key = operation == "wrong-key" ? Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)) : input.Key, environment = config.LegacyMigrationEnvironment(),
        username = input.Username, password = input.Password };
    await pipe.SendAsync(new { operation = "sqlite-migrate", input = request });
    while (true)
    {
        using var frame = await pipe.ReadAsync().WaitAsync(budget.Token);
        var response = frame.RootElement;
        if (response.GetProperty("type").GetString() == "result")
        {
            var result = response.GetProperty("result");
            bool ok = result.GetProperty("ok").GetBoolean();
            if (operation == "wrong-key")
                Expect(!ok && result.GetProperty("code").GetString() == "SQLITE_LEGACY_KEY_MISMATCH", "wrong recovery key was not refused");
            else if (operation == "external-writer")
                Expect(!ok && result.GetProperty("code").GetString() == "SQLITE_EXTERNAL_WRITERS", "external session was not refused");
            else if (operation == "retired")
                Expect(!ok && result.GetProperty("code").GetString() == "SQLITE_SOURCE_RETIRED_WITHOUT_STAGE", "unverified stage was not refused");
            else Expect(ok, "worker returned failure");
            while (!worker.Exited) await Task.Delay(25, budget.Token);
            return;
        }
        fence.RequireHeld(store);
        var id = response.GetProperty("id").GetInt32();
        var action = response.GetProperty("state").GetProperty("action").GetString();
        if (action == "close-rollback")
        {
            if (operation == "staged") { await Interrupt(); return; }
            boundary.Close(fence, expected);
            if (operation == "rollback") { await Interrupt(); return; }
        }
        if (action == "verify-rollback")
        {
            boundary.RequireClosed(input.Installation, expected);
            if (operation == "active") { await Interrupt(); return; }
        }
        await pipe.SendAsync(new { type = "ack", id });
    }
    async Task Interrupt()
    {
        worker.ForceExit();
        while (!worker.Exited || worker.ActiveProcesses > 0) await Task.Delay(25, budget.Token);
    }
}
void Blocked()
{
    try { config.LoadSqlite(identity); }
    catch (LauncherException error) when (error.Code == "SQLITE_RECOVERY_REQUIRED") { return; }
    throw new InvalidOperationException("Incomplete protected state allowed launcher startup.");
}
static void Expect(bool condition, string reason)
{
    if (!condition) throw new InvalidOperationException(reason);
}
record Input(Guid Installation, Guid Generation, int WebPort, int DaemonPort, int DbPort, string Cluster, string Oid,
    string RuntimePassword, string Key, string Username, string Password);
