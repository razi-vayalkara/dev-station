using System.Security.Cryptography;
using System.Security.Principal;
using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using DevStation.Launcher;

try
{
    using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(50));
    await RunAsync(args, deadline.Token);
    deadline.Token.ThrowIfCancellationRequested();
    Probe.Checkpoint("all cases complete");
    return 0;
}
catch (Exception error)
{
    Probe.ReportFailure(error);
    return 1;
}

static async Task RunAsync(string[] args, CancellationToken stop)
{
    Probe.Checkpoint("validate fixture inputs");
    if (args.Length != 3 || args.Any(path => !Path.IsPathFullyQualified(path)) || !Directory.Exists(args[2]))
        throw new ArgumentException();
    string node = Path.GetFullPath(args[0]);
    string client = Path.GetFullPath(args[1]);
    string scratch = Path.GetFullPath(args[2]);
    Probe.Checkpoint("acquire Windows logon identity");
    var identity = LogonIdentity.Current();
    await CheckAuthorizationAsync(node, identity, scratch, stop);
    await CheckSqliteRollbackBoundaryAsync(identity, scratch, stop);
    stop.ThrowIfCancellationRequested();
    Probe.Checkpoint("activation pipe create and connect");
    string activationName = "DevStation.activate." + Guid.NewGuid().ToString("N");
    using (var deadline = Probe.Budget(stop, 5000))
    using (var server = WindowsPipe.Listen(activationName, identity))
    using (var activationClient = new NamedPipeClientStream(".", activationName, PipeDirection.InOut, PipeOptions.Asynchronous))
    {
        var listening = server.WaitForConnectionAsync(deadline.Token);
        await activationClient.ConnectAsync(deadline.Token);
        await listening;
        Probe.Checkpoint("activation pipe verify peers and exchange frame");
        using var owner = WindowsPipe.Server(activationClient, identity);
        using var caller = WindowsPipe.Client(server, identity);
        if (owner.Pid != Environment.ProcessId || caller.Pid != Environment.ProcessId)
            throw new InvalidOperationException("Activation peer mismatch.");
        await ControlChannel.WriteFrameAsync(activationClient, new { operation = "reopen" }, deadline.Token);
        var request = await ControlChannel.ReadFrameAsync<JsonElement>(server, deadline.Token);
        if (request.GetProperty("operation").GetString() != "reopen")
            throw new InvalidDataException("Activation frame mismatch.");
        Console.WriteLine("PASS activation pipe access and mutual Windows peer verification");
    }
    var environment = new Dictionary<string, string> { ["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot")! };
    foreach (string mode in new[] { "valid", "wrong-role", "stale", "replay", "auth-timeout" })
    {
        stop.ThrowIfCancellationRequested();
        using var deadline = Probe.Budget(stop, 8000);
        var step = deadline.Token;
        Probe.Checkpoint($"{mode}: create owned process and pipe");
        var bootstrap = RuntimeBootstrap.Create("web", Guid.NewGuid().ToString("N"));
        using var pipe = WindowsPipe.Listen(bootstrap.Name, identity);
        using var child = OwnedProcess.Create(node, [client, mode], Path.GetDirectoryName(client)!, environment);
        try
        {
            Probe.Checkpoint($"{mode}: deliver bootstrap");
            byte[] credentials = JsonSerializer.SerializeToUtf8Bytes(bootstrap, ControlChannel.Json);
            try { await child.StartAsync(credentials, step); }
            finally { CryptographicOperations.ZeroMemory(credentials); }

            Probe.Checkpoint($"{mode}: connect and verify Node identity");
            await pipe.WaitForConnectionAsync(step);
            using var peer = WindowsPipe.Client(pipe, identity);
            if (!child.Matches(peer.Pid, peer.CreationTime) || !node.Equals(peer.Image, StringComparison.OrdinalIgnoreCase))
                throw new UnauthorizedAccessException();

            Probe.Checkpoint($"{mode}: authenticate and exchange frames");
            await CheckFramesAsync(pipe, bootstrap, mode, step);
            if (mode == "valid")
            {
                Probe.Checkpoint("valid: wait for natural child exit and empty job");
                await Probe.WaitForEmptyAsync(child, step);
            }
        }
        finally
        {
            await Probe.CleanChildAsync(child, mode);
        }
        Console.WriteLine($"PASS {mode}: authenticated result and verified child and job cleanup");
    }
}

static async Task CheckSqliteRollbackBoundaryAsync(LogonIdentity identity, string scratch, CancellationToken stop)
{
    Probe.Checkpoint("verify the protected SQLite rollback boundary");
    string root = Path.Combine(scratch, "cutover");
    var sid = new SecurityIdentifier(identity.UserSid);
    var store = new ConfigurationStore(root, sid);
    store.EnsureLayout();
    var boundary = new SqliteRollbackBoundary(store);
    var selection = new SqliteInstallationState(store);
    using var web = new TcpListener(IPAddress.Loopback, 0);
    using var daemon = new TcpListener(IPAddress.Loopback, 0);
    web.Start();
    daemon.Start();
    Guid installationId = Guid.NewGuid();
    var legacy = new DatabaseBinding(new("127.0.0.1", 5432, "devstation", "disable", null), "1", "1",
        "ds_r_" + installationId.ToString("N"));
    var installation = new Installation(installationId, scratch,
        ((IPEndPoint)web.LocalEndpoint).Port, ((IPEndPoint)daemon.LocalEndpoint).Port, legacy);
    var config = new LauncherConfiguration(root, installation, new("", "", ""));
    var binding = new SqliteGenerationBinding(installation.Id, Guid.NewGuid(), SqliteGenerationBinding.Fingerprint(installation.Id, legacy));
    if (boundary.BlocksLegacyRuntime) throw new InvalidOperationException("A fresh fixture has a rollback prohibition.");
    MustReject<FileNotFoundException>(() => boundary.RequireClosed(installation.Id, binding));

    using var setupLease = new MaintenanceChannel.Lease(store);
    try
    {
        using var unexpected = await MaintenanceWriterFence.AcquireAsync(store, config, identity, setupLease, stop);
        throw new InvalidOperationException("The maintenance fence admitted an occupied runtime port.");
    }
    catch (LauncherException error) when (error.Code == "OWNERSHIP_UNCERTAIN") { }
    web.Stop();
    daemon.Stop();

    Probe.Checkpoint("close and reopen the generation-bound rollback prohibition");
    var mismatch = binding with { Generation = Guid.NewGuid() };
    using (var fence = await MaintenanceWriterFence.AcquireAsync(store, config, identity, setupLease, stop))
    {
        using var launcherOwner = new InstanceStore(config, identity).TryLock();
        if (launcherOwner is not null) throw new InvalidOperationException("The maintenance fence did not retain launcher ownership.");
        var initial = new SqliteSelection(binding, binding.Generation);
        if (selection.Begin(fence, initial) != initial) throw new InvalidOperationException("Unexpected intent.");
        MustReject<FileNotFoundException>(() => selection.Read(installation.Id));
        MustReject<FileNotFoundException>(() => selection.Publish(fence, initial));
        string firstDirectory = selection.PrepareDirectory(fence, initial.Slot);
        boundary.Close(fence, binding);
        boundary.Close(fence, binding);
        selection.Publish(fence, initial);
        var other = initial with { Slot = Guid.NewGuid() };
        var restoreDirectory = selection.PrepareDirectory(fence, other.Slot);
        if (firstDirectory == restoreDirectory) throw new InvalidOperationException("Restore reused the live slot.");
        Directory.Delete(firstDirectory);
        selection.Publish(fence, other);
        var reopenedSelection = new SqliteInstallationState(new ConfigurationStore(root, sid));
        if (reopenedSelection.Read(installation.Id) != other) throw new InvalidOperationException("Restore selection was lost.");
        config.LoadSqlite(identity);
        var daemonEnvironment = config.RuntimeEnvironment("daemon");
        var webEnvironment = config.RuntimeEnvironment("web");
        if (webEnvironment.ContainsKey("DATABASE_URL") || webEnvironment.ContainsKey("DEVSTATION_SQLITE_ROOT") ||
            daemonEnvironment.ContainsKey("DATABASE_URL") || daemonEnvironment["DEVSTATION_SQLITE_ROOT"] != restoreDirectory)
            throw new InvalidOperationException("SQLite startup exposed legacy credentials or gave storage to the web process.");
        string selectionFile = Path.Combine(store.JournalRoot, "sqlite-selection.bin");
        byte[] saved = store.Files.Read(selectionFile, 8192);
        File.Delete(selectionFile);
        MustReject<FileNotFoundException>(() => reopenedSelection.Read(installation.Id));
        MustReject<FileNotFoundException>(() => selection.Begin(fence, initial));
        store.Files.Publish(selectionFile, saved, replace: false);
        store.Files.Publish(selectionFile, [1, 2, 3], replace: true);
        MustReject<Win32Exception>(() => reopenedSelection.Read(installation.Id));
        store.Files.Publish(selectionFile, saved, replace: true);
        MustReject<InvalidDataException>(() => boundary.Close(fence, mismatch));
        fence.Dispose();
        MustReject<LauncherException>(() => boundary.Close(fence, binding));
    }

    var reopenedStore = new ConfigurationStore(root, sid);
    var reopened = new SqliteRollbackBoundary(reopenedStore);
    if (!reopened.BlocksLegacyRuntime) throw new InvalidOperationException("The rollback prohibition was not retained.");
    reopened.RequireClosed(installation.Id, binding);
    MustReject<InvalidDataException>(() => reopened.RequireClosed(installation.Id, mismatch));
    MustReject<InvalidDataException>(() => reopened.RequireClosed(installation.Id,
        binding with { SourceFingerprint = new string('b', 64) }));
    store.Files.Publish(Path.Combine(store.JournalRoot, "sqlite-rollback-closed.bin"), [1, 2, 3], replace: true);
    if (!reopened.BlocksLegacyRuntime) throw new InvalidOperationException("Damaged state allowed legacy startup.");
    MustReject<Win32Exception>(() => reopened.RequireClosed(installation.Id, binding));
    setupLease.Dispose();
    var runtime = new RuntimePackage(scratch, "", "", "", "", default);
    try
    {
        await new RuntimeController(config, runtime, identity).RunAsync(_ => { }, probe: true);
        throw new InvalidOperationException("Legacy launcher probe bypassed the SQLite rollback prohibition.");
    }
    catch (LauncherException error) when (error.Code == "SQLITE_RECOVERY_REQUIRED") { }
    Console.WriteLine("PASS protected SQLite rollback boundary and verified maintenance writer fence");

    static void MustReject<T>(Action action) where T : Exception
    {
        try { action(); }
        catch (T) { return; }
        throw new InvalidOperationException($"Expected {typeof(T).Name}.");
    }
}

static async Task CheckFramesAsync(NamedPipeServerStream pipe, RuntimeBootstrap bootstrap, string mode, CancellationToken stop)
{
    if (mode == "auth-timeout")
    {
        using var handshake = Probe.Budget(stop, 1000);
        try { using var unexpected = await ControlChannel.AcceptAsync(pipe, bootstrap, handshake.Token); }
        catch (OperationCanceledException) when (handshake.IsCancellationRequested && !stop.IsCancellationRequested)
        {
            Console.WriteLine("PASS silent pipe client reached the authentication deadline");
            return;
        }
        throw new InvalidOperationException();
    }

    ControlChannel channel;
    try { channel = await ControlChannel.AcceptAsync(pipe, bootstrap, stop); }
    catch (UnauthorizedAccessException) when (mode is "stale" or "wrong-role") { return; }
    using (channel)
    {
        if (mode is "stale" or "wrong-role") throw new InvalidOperationException();
        if ((await channel.ReadAsync(stop)).GetProperty("request").GetInt32() != 1)
            throw new InvalidDataException();
        await channel.SendAsync(new { reply = 1 }, stop);
        if (mode == "replay")
        {
            try { _ = await channel.ReadAsync(stop); }
            catch (UnauthorizedAccessException) { return; }
            throw new InvalidOperationException();
        }
        if ((await channel.ReadAsync(stop)).GetProperty("request").GetInt32() != 2)
            throw new InvalidDataException();
        await channel.SendAsync(new { reply = 2 }, stop);
    }
}

static async Task CheckAuthorizationAsync(string node, LogonIdentity identity, string scratch, CancellationToken stop)
{
    Probe.Checkpoint("check Windows identity and TCP authorization fixtures");
    foreach (var wrong in new[] {
        identity with { UserSid = "S-1-5-18" },
        identity with { AuthenticationId = identity.AuthenticationId ^ 1 },
        identity with { Session = identity.Session ^ 1 }
    })
    {
        if (identity.MatchesBrowserLogon(wrong)) throw new InvalidOperationException("Wrong browser logon accepted.");
        try
        {
            using var peer = WindowsPipe.VerifiedPeer(Environment.ProcessId, wrong);
            throw new InvalidOperationException("Wrong expected pipe identity accepted.");
        }
        catch (UnauthorizedAccessException) { }
    }

    const int loopback = 0x0100007f;
    var serverRow = new TcpOwnership.Row(5, loopback, 7700, loopback, 49000, 11);
    var browserRow = new TcpOwnership.Row(5, loopback, 49000, loopback, 7700, 22);
    if (TcpOwnership.PeerOwner([serverRow, browserRow], 7700, 49000, 11) != 22 ||
        TcpOwnership.PeerOwner([serverRow, browserRow, browserRow], 7700, 49000, 11) != 0 ||
        TcpOwnership.PeerOwner([serverRow, browserRow with { Remote = 0 }], 7700, 49000, 11) != 0 ||
        TcpOwnership.PeerOwner([serverRow, browserRow], 7700, 49000, 99) != 0)
        throw new InvalidOperationException("Unexpected TCP authorization result.");
    Console.WriteLine("PASS wrong user, logon and session fixtures, and remote, ambiguous or unowned TCP rows");

    stop.ThrowIfCancellationRequested();
    using var deadline = Probe.Budget(stop, 5000);
    Probe.Checkpoint("missing Chrome: create independent control process");
    var environment = new Dictionary<string, string> { ["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot")! };
    using var unrelated = OwnedProcess.Create(node, ["-e", "setInterval(() => {}, 1000)"], scratch, environment);
    try
    {
        await unrelated.StartAsync(ReadOnlyMemory<byte>.Empty, deadline.Token);
        Probe.Checkpoint("missing Chrome: allocate ports and check controller startup");
        using var web = new TcpListener(IPAddress.Loopback, 0);
        using var daemon = new TcpListener(IPAddress.Loopback, 0);
        web.Start();
        daemon.Start();
        int webPort = ((IPEndPoint)web.LocalEndpoint).Port;
        int daemonPort = ((IPEndPoint)daemon.LocalEndpoint).Port;
        web.Stop();
        daemon.Stop();
        var config = new LauncherConfiguration(scratch,
            new Installation(Guid.NewGuid(), scratch, webPort, daemonPort), new Secrets("", "", ""));
        Directory.CreateDirectory(config.State);
        var runtime = new RuntimePackage(scratch, node, "", "", "", default);
        try
        {
            await new RuntimeController(config, runtime, identity, (profile, port) =>
                ChromeLauncher.Find(profile, port, [Path.Combine(scratch, "chrome.exe")])).RunAsync(_ => { });
            throw new InvalidOperationException("Missing Chrome accepted.");
        }
        catch (LauncherException error) when (error.Code == "CHROME_UNAVAILABLE" && error.Message.Contains("Install")) { }
        deadline.Token.ThrowIfCancellationRequested();
        Probe.Checkpoint("missing Chrome: verify lock release, TCP ownership and process preservation");
        using var released = new InstanceStore(config, identity).TryLock();
        if (released is null || Directory.GetFiles(config.State).Length != 1 || unrelated.Exited ||
            TcpOwnership.PortOccupied(webPort) || TcpOwnership.PortOccupied(daemonPort))
            throw new InvalidOperationException("Missing Chrome left runtime ownership or affected the control process.");
        Console.WriteLine("PASS missing Chrome startup failure, ownership release and unrelated process preservation");
    }
    finally
    {
        await Probe.CleanChildAsync(unrelated, "missing Chrome control");
    }
}

static class Probe
{
    private static readonly Stopwatch Clock = Stopwatch.StartNew();
    private static string phase = "initialization";

    internal static void Checkpoint(string name)
    {
        phase = name;
        Console.WriteLine($"[{Clock.Elapsed.TotalSeconds:F2}s] {name}");
    }

    internal static void ReportFailure(Exception error)
    {
        string category = error is Win32Exception native
            ? $"Win32Exception ({native.NativeErrorCode})" : error.GetType().Name;
        Console.Error.WriteLine($"[{Clock.Elapsed.TotalSeconds:F2}s] FAIL {phase}: {category}");
    }

    internal static CancellationTokenSource Budget(CancellationToken overall, int milliseconds)
    {
        var budget = CancellationTokenSource.CreateLinkedTokenSource(overall);
        budget.CancelAfter(milliseconds);
        return budget;
    }

    internal static async Task WaitForEmptyAsync(OwnedProcess child, CancellationToken stop)
    {
        while (!child.Exited || child.ActiveProcesses != 0) await Task.Delay(25, stop);
    }

    internal static async Task CleanChildAsync(OwnedProcess child, string name)
    {
        Console.WriteLine($"[{Clock.Elapsed.TotalSeconds:F2}s] {name}: clean up owned child and job");
        using var cleanup = new CancellationTokenSource(5000);
        if (!child.Exited || child.ActiveProcesses != 0) child.ForceExit();
        try { await WaitForEmptyAsync(child, cleanup.Token); }
        catch (OperationCanceledException) { throw new TimeoutException("Child cleanup deadline exceeded."); }
    }
}
