using System.Net.Http.Headers;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text.Json;

namespace DevStation.Launcher;

internal sealed class RuntimeController(LauncherConfiguration configuration, RuntimePackage package, LogonIdentity identity,
    Func<string, int, ChromeLauncher>? findChrome = null)
{
    private readonly InstanceStore store = new(configuration, identity);
    private readonly CancellationTokenSource lifetime = new();
    private readonly SemaphoreSlim activation = new(1, 1);
    private readonly TaskCompletionSource<bool> started = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource shutdownRequested = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource responseFinished = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Dictionary<string, Confirmation> confirmations = new(StringComparer.Ordinal);
    private InstanceRecord record = null!;
    private ChromeLauncher chrome = null!;
    private Child? daemon, web;
    private string? daemonInstance, accepted;
    private volatile string phase = "starting";
    private volatile bool maintenanceShutdownAccepted;
    private readonly System.Diagnostics.Stopwatch startupClock = new();
    private string startupStage = "STARTING";
    private long stageStarted;

    private sealed record Confirmation(ProcessStamp Browser, string Revision, long Expires);
    private sealed record ReopenRequest(string Generation, ProcessStamp Owner);
    private sealed record ReopenResponse(string Generation, string Status);
    private sealed class Child(OwnedProcess process, HttpClient http)
    {
        internal OwnedProcess Process { get; } = process;
        internal HttpClient Http { get; } = http;
        internal RuntimeRpc? Rpc { get; set; }
        internal TaskCompletionSource<JsonElement> Ready { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    internal async Task RunAsync(Action<string> notify, bool probe = false)
    {
        CheckMaintenance();
        using var ownership = store.TryLock();
        if (ownership is null)
        {
            if (probe) throw new LauncherException("OWNERSHIP_UNCERTAIN", "Another DevStation process owns the runtime.");
            await ReopenAsync();
            return;
        }
        CheckMaintenance();
        using var sqlitePins = configuration.PinSqlite();
        await store.RecoverAsync();
        var install = configuration.Installation;
        CheckPort(install.WebPort);
        CheckPort(install.DaemonPort);
        chrome = (findChrome ?? ChromeLauncher.Find)(configuration.Browser, install.WebPort);
        string generation = Guid.NewGuid().ToString("N");
        using var owner = new WindowsPeer(Environment.ProcessId);
        record = new InstanceRecord(install.Id, generation, "starting", package.Build.GetProperty("sourceCommit").GetString()!,
            identity.Session, install.WebPort, install.DaemonPort, "DevStation.activate." + generation, ProcessStamp.From(owner));
        using var listener = WindowsPipe.Listen(record.ActivationPipe, identity);
        using var maintenance = !probe && install.Generation != Guid.Empty
            ? WindowsPipe.Listen(MaintenanceChannel.PipeName(generation), identity) : null;
        store.Write(record);
        startupClock.Start();
        LogStartup("STARTING");
        var activations = AcceptActivationsAsync(listener);
        var maintenanceRequests = maintenance is null ? Task.CompletedTask : AcceptMaintenanceAsync(maintenance);
        bool unexpected = true;
        Exception? failure = null;
        try
        {
            await StartRuntimeAsync();
            if (probe)
            {
                EnterStage("PROBE_READY");
                unexpected = false;
                return;
            }
            EnterStage("CHROME_OPEN");
            record = record with { Browser = chrome.Open() };
            EnterStage("PUBLISH_RUNNING");
            SetPhase("running");
            EnterStage("RUNNING");
            started.TrySetResult(true);

            while (!shutdownRequested.Task.IsCompleted && !daemon!.Process.Exited && !web!.Process.Exited &&
                !daemon.Rpc!.Completion.IsCompleted && !web.Rpc!.Completion.IsCompleted && !activations.IsCompleted)
            {
                await Task.WhenAny(shutdownRequested.Task, daemon.Rpc.Completion, web.Rpc.Completion, activations,
                    Task.Delay(250));
            }
            unexpected = !shutdownRequested.Task.IsCompleted;
            if (!unexpected)
                await Task.WhenAny(responseFinished.Task, Task.Delay(1500));
        }
        catch (Exception error)
        {
            failure = error;
            LogFailure("FAILURE", error);
            if (error is IOException or UnauthorizedAccessException or OperationCanceledException or
                System.ComponentModel.Win32Exception or JsonException or HttpRequestException or InvalidOperationException)
                throw new LauncherException("STARTUP_FAILED", "Local Station could not start its verified web and daemon processes.", error);
            throw;
        }
        finally
        {
            phase = "stopping";
            started.TrySetResult(false);
            try
            {
                try { await StopRuntimeAsync(notify, unexpected, probe); }
                finally
                {
                    try
                    {
                        lifetime.Cancel();
                        await IgnoreAsync(Task.WhenAll(activations, maintenanceRequests));
                    }
                    finally
                    {
                        try { DisposeChild(web); }
                        finally { DisposeChild(daemon); }
                    }
                }
            }
            catch (Exception cleanupError) when (failure is not null)
            {
                LogFailure("CLEANUP_FAILURE", cleanupError, includeChildren: false);
            }
        }

        if (unexpected)
            throw new LauncherException("RUNTIME_EXIT", "A Local Station runtime process exited unexpectedly.");

        void CheckMaintenance()
        {
            if (!probe && MaintenanceChannel.BlocksActivation(configuration, identity))
                throw new LauncherException("MAINTENANCE_PENDING", "Local Station maintenance is in progress. Complete Setup before launching.");
            configuration.LoadSqlite(identity);
        }
    }

    private void EnterStage(string stage)
    {
        long elapsed = startupClock.ElapsedMilliseconds;
        LogStartup(stage, $" previous={startupStage} phaseMs={elapsed - stageStarted}");
        startupStage = stage;
        stageStarted = elapsed;
    }

    private void LogStartup(string code, string details = "") =>
        store.Log(code, daemon?.Process.Pid ?? 0, web?.Process.Pid ?? 0,
            $" launcher={Environment.ProcessId} generation={record.Generation} elapsedMs={startupClock.ElapsedMilliseconds}" +
            $" phase={record.Phase} browser={record.Browser?.Pid ?? 0}{details}");

    private void LogFailure(string code, Exception error, bool includeChildren = true)
    {
        try
        {
            // Exception messages, child output and process arguments may contain secrets.
            string causes = string.Join(",", Causes(error));
            string children = includeChildren
                ? $" daemonExit={ExitStatus(daemon)} webExit={ExitStatus(web)}" : "";
            LogStartup(code, $" stage={startupStage} phaseMs={startupClock.ElapsedMilliseconds - stageStarted}" +
                $" error={causes}{children}");
        }
        catch (Exception)
        {
            // Evidence collection must preserve the original failure.
        }

        static IEnumerable<string> Causes(Exception error)
        {
            for (Exception? cause = error; cause is not null; cause = cause.InnerException)
            {
                string status = cause switch
                {
                    System.ComponentModel.Win32Exception native => $"WIN32_{native.NativeErrorCode}",
                    HttpRequestException { StatusCode: { } http } => $"HTTP_{(int)http}",
                    LauncherException launcher => launcher.Code,
                    _ => $"0x{cause.HResult:X8}"
                };
                yield return $"{cause.GetType().Name}:{status}";
            }
        }
    }

    private static string ExitStatus(Child? child)
    {
        try { return child?.Process.ExitStatus() ?? "absent"; }
        catch (System.ComponentModel.Win32Exception) { return "unknown"; }
    }

    private async Task AcceptMaintenanceAsync(NamedPipeServerStream listener)
    {
        MaintenanceChannel.Preview? consent = null;
        var config = MaintenanceChannel.Store(configuration, identity);
        while (!lifetime.IsCancellationRequested)
        {
            await listener.WaitForConnectionAsync(lifetime.Token);
            try
            {
                using var budget = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                budget.CancelAfter(TimeSpan.FromSeconds(10));
                using var peer = WindowsPipe.Client(listener, identity);
                var request = await ControlChannel.ReadFrameAsync<MaintenanceChannel.Request>(listener, budget.Token);
                if (request.Generation != record.Generation || !MaintenanceChannel.Authorized(config, peer, record.InstallationId, request))
                    continue;
                await activation.WaitAsync(budget.Token);
                MaintenanceChannel.Reply reply;
                bool shutdown = false;
                try
                {
                    if (phase != "running") reply = new("unavailable");
                    else if (request.Operation == "preview")
                    {
                        var snapshot = await daemon!.Rpc!.RequestAsync("snapshot", null, budget.Token);
                        string revision = Text(snapshot, "revision") ?? throw new InvalidDataException();
                        consent = new(Guid.NewGuid().ToString("N"), revision, Environment.TickCount64 + 120_000);
                        reply = new("preview", consent.Value, snapshot.GetProperty("workload"));
                    }
                    else if (request.Operation == "confirm")
                    {
                        if (consent is not { } expected || expected.Value != request.Confirmation)
                            reply = new("superseded");
                        else
                        {
                            consent = null;
                            if (expected.Expires < Environment.TickCount64) reply = new("expired");
                            else
                            {
                                var result = await daemon!.Rpc!.RequestAsync("confirm", new { revision = expected.Revision }, budget.Token);
                                reply = Text(result, "status") switch
                                {
                                    "accepted" => new("accepted"),
                                    "changed" => new("changed"),
                                    _ => new("unavailable"),
                                };
                                shutdown = reply.Status == "accepted";
                                if (shutdown)
                                {
                                    maintenanceShutdownAccepted = true;
                                    phase = "stopping";
                                    LogStartup("MAINTENANCE_SHUTDOWN_ACCEPTED");
                                }
                            }
                        }
                    }
                    else reply = new("unavailable");
                }
                finally { activation.Release(); }

                try { await ControlChannel.WriteFrameAsync(listener, reply, budget.Token); }
                finally
                {
                    if (shutdown)
                    {
                        responseFinished.TrySetResult();
                        shutdownRequested.TrySetResult();
                    }
                }
                byte[] unexpected = new byte[1];
                _ = await listener.ReadAsync(unexpected, budget.Token);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or OperationCanceledException or
                System.ComponentModel.Win32Exception or JsonException or InvalidDataException) { }
            finally
            {
                try { listener.Disconnect(); }
                catch (IOException) { }
            }
        }
    }

    private async Task StartRuntimeAsync()
    {
        var install = configuration.Installation;
        using (var budget = new CancellationTokenSource(TimeSpan.FromSeconds(30)))
        {
            EnterStage("DAEMON_START");
            daemon = await StartChildAsync("daemon", install.DaemonPort, [package.Daemon], budget.Token);
            EnterStage("DAEMON_READY_HANDSHAKE");
            var ready = await AwaitReadyAsync(daemon, install.DaemonPort, budget.Token);
            daemonInstance = Text(ready, "instanceId");
            if (!Guid.TryParse(daemonInstance, out _)) throw new InvalidDataException();
            EnterStage("DAEMON_HTTP_READY");
            await RequireDaemonAsync(budget.Token);
        }
        using (var budget = new CancellationTokenSource(TimeSpan.FromSeconds(60)))
        {
            EnterStage("WEB_START");
            web = await StartChildAsync("web", install.WebPort,
                ["--experimental-transform-types", package.Web, "start", "--hostname", "127.0.0.1", "--port",
                    install.WebPort.ToString(System.Globalization.CultureInfo.InvariantCulture)], budget.Token);
            EnterStage("WEB_READY_HANDSHAKE");
            await AwaitReadyAsync(web, install.WebPort, budget.Token);
            EnterStage("WEB_DAEMON_STATUS");
            var data = await ReadHttpAsync(web, "api/daemon/status", null, budget.Token);
            if (Text(data, "state") != "connected" ||
                Text(data.GetProperty("diagnostics"), "instanceId") != daemonInstance ||
                !package.MatchesBuild(data.GetProperty("diagnostics").GetProperty("build")) ||
                !package.MatchesBuild(data.GetProperty("webRuntime").GetProperty("build")))
                throw new LauncherException("WEB_STATUS", "Local Station web did not report the current daemon and build.");
            EnterStage("WEB_HOME");
            await RequireHomeAsync(budget.Token);
            EnterStage("WEB_ASSET");
            using var asset = await web.Http.GetAsync(package.Asset, budget.Token);
            if (!asset.IsSuccessStatusCode || asset.Content.Headers.ContentLength == 0)
                throw new LauncherException("WEB_UNAVAILABLE", "Local Station could not load its packaged web assets.");
        }
    }

    private async Task RequireHomeAsync(CancellationToken stop)
    {
        using var home = await web!.Http.GetAsync("/projects", stop);
        if (!home.IsSuccessStatusCode || home.Content.Headers.ContentType?.MediaType != "text/html")
            throw new LauncherException("WEB_UNAVAILABLE", "Local Station could not load its packaged web application.");
    }

    private async Task<Child> StartChildAsync(string role, int port, string[] arguments, CancellationToken stop)
    {
        string stagePrefix = role.ToUpperInvariant();
        var bootstrap = RuntimeBootstrap.Create(role, record.Generation);
        var listener = WindowsPipe.Listen(bootstrap.Name, identity);
        try
        {
            var process = OwnedProcess.Create(package.Node, arguments, package.Root, configuration.RuntimeEnvironment(role));
            var child = new Child(process, TcpOwnership.Client(process, port));
            if (role == "daemon") daemon = child;
            else web = child;

            // Record ownership while the child is suspended.
            var stamp = new ProcessStamp(process.Pid, process.CreationTime, package.Node);
            record = role == "daemon" ? record with { Daemon = stamp } : record with { Web = stamp };
            EnterStage(stagePrefix + "_RECORD_OWNERSHIP");
            store.Write(record);
            EnterStage(stagePrefix + "_SEND_BOOTSTRAP");
            byte[] credentials = JsonSerializer.SerializeToUtf8Bytes(bootstrap, ControlChannel.Json);
            try { await process.StartAsync(credentials, stop); }
            finally { CryptographicOperations.ZeroMemory(credentials); }

            EnterStage(stagePrefix + "_PIPE_CONNECT");
            await WhileAliveAsync(listener.WaitForConnectionAsync(stop), child, port, stop);
            EnterStage(stagePrefix + "_PIPE_AUTH");
            using var peer = WindowsPipe.Client(listener, identity);
            if (!stamp.Matches(peer)) throw new UnauthorizedAccessException("Unexpected runtime pipe client.");
            var channel = await ControlChannel.AcceptAsync(listener, bootstrap, stop);
            child.Rpc = new RuntimeRpc(channel, (operation, data, token) => HandleAsync(role, child, operation, data, token));
            // ControlChannel owns the connected pipe from this point.
            return child;
        }
        catch
        {
            listener.Dispose();
            throw;
        }
    }

    private async Task<JsonElement> AwaitReadyAsync(Child child, int port, CancellationToken stop)
    {
        await WhileAliveAsync(child.Ready.Task, child, port, stop);
        return await child.Ready.Task;
    }

    private static async Task WhileAliveAsync(Task pending, Child child, int port, CancellationToken stop)
    {
        while (!pending.IsCompleted)
        {
            if (child.Process.Exited || child.Rpc?.Completion.IsCompleted == true)
            {
                CheckPort(port);
                throw new LauncherException("CHILD_EXIT", $"Local Station runtime exited before completing startup on port {port}.");
            }
            await Task.WhenAny(pending, Task.Delay(100, stop));
            stop.ThrowIfCancellationRequested();
        }
        await pending;
    }

    private async Task RequireDaemonAsync(CancellationToken stop)
    {
        var child = daemon!;
        string token = configuration.Secrets.DaemonToken;
        var live = await ReadHttpAsync(child, "health/live", token, stop);
        var diagnostics = await ReadHttpAsync(child, "system/diagnostics", token, stop);
        if (Text(live, "status") != "live" || Text(diagnostics, "nodeVersion") != "v" + RuntimePackage.NodeVersion ||
            Text(diagnostics, "instanceId") != daemonInstance || !package.MatchesBuild(diagnostics.GetProperty("build")))
            throw new LauncherException("DAEMON_IDENTITY", "Local Station daemon readiness did not match this runtime generation.");

        EnterStage("DATABASE_READY");
        try
        {
            while (!stop.IsCancellationRequested)
            {
                using var request = new HttpRequestMessage(HttpMethod.Get, "health/ready");
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                using var response = await child.Http.SendAsync(request, stop);
                if (response.IsSuccessStatusCode)
                {
                    using var json = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(stop));
                    if (Text(json.RootElement.GetProperty("data"), "status") == "ready") return;
                }
                if (child.Process.Exited) break;
                await Task.Delay(500, stop);
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        throw new LauncherException("DATABASE_NOT_READY", "Local Station could not reach its configured PostgreSQL database within the readiness deadline.");
    }

    private static async Task<JsonElement> ReadHttpAsync(Child child, string path, string? token, CancellationToken stop)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        using var response = await child.Http.SendAsync(request, stop);
        response.EnsureSuccessStatusCode();
        using var document = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(stop));
        return document.RootElement.GetProperty("data").Clone();
    }

    private async Task<object> HandleAsync(string role, Child child, string operation, JsonElement data, CancellationToken stop)
    {
        if (operation == "ready")
        {
            if (data.GetProperty("pid").GetInt32() != child.Process.Pid ||
                Text(data, "nodeVersion") != RuntimePackage.NodeVersion ||
                !package.MatchesBuild(data.GetProperty("build")) || !child.Ready.TrySetResult(data))
                throw new InvalidDataException("Unexpected runtime readiness.");
            return new { status = "ok" };
        }

        if (role != "web") throw new InvalidDataException("Unexpected daemon control operation.");
        if (operation == "response-finished")
        {
            if (phase == "stopping" && accepted is not null) responseFinished.TrySetResult();
            return new { status = "ok" };
        }
        if (operation is not ("preview" or "confirm")) throw new InvalidDataException("Unexpected web control operation.");
        if (phase != "running" && !(operation == "confirm" && accepted is not null))
            return new { status = "unavailable" };
        if (!Number(data, "serverPort", out int serverPort) || serverPort != record.WebPort ||
            !Number(data, "peerPort", out int peerPort) || peerPort is < 1 or > 65535)
            return new { status = "denied" };

        await activation.WaitAsync(stop);
        try
        {
            ProcessStamp? browser = AuthorizeBrowser(serverPort, peerPort);
            if (browser is null) return new { status = "denied" };
            string? id = Text(data, "confirmationId");
            if (operation == "confirm" && id == accepted && id is not null && confirmations.TryGetValue(id, out var prior) &&
                prior.Browser == browser) return new { status = "accepted" };
            if (phase != "running") return new { status = "unavailable" };

            long now = Environment.TickCount64;
            foreach (var entry in confirmations.Where(pair => pair.Value.Expires < now).ToArray())
                confirmations.Remove(entry.Key);
            using var budget = CancellationTokenSource.CreateLinkedTokenSource(stop);
            budget.CancelAfter(5000);
            if (operation == "preview")
            {
                var preview = await daemon!.Rpc!.RequestAsync("snapshot", null, budget.Token);
                string? revision = Text(preview, "revision");
                if (revision is null || !preview.TryGetProperty("workload", out var workload))
                    throw new InvalidDataException("Runtime workload snapshot is unavailable.");
                if (confirmations.Count >= 64) confirmations.Remove(confirmations.Keys.First());
                string confirmationId = Guid.NewGuid().ToString("N");
                confirmations.Add(confirmationId, new Confirmation(browser, revision, now + 60_000));
                return new { status = "preview", confirmationId, workload };
            }

            if (id is null || !confirmations.TryGetValue(id, out var confirmation) || confirmation.Browser != browser)
                return new { status = "changed" };
            confirmations.Remove(id);
            var result = await daemon!.Rpc!.RequestAsync("confirm", new { revision = confirmation.Revision }, budget.Token);
            if (Text(result, "status") != "accepted") return new { status = "changed" };
            confirmations.Add(id, confirmation);
            accepted = id;
            phase = "stopping";
            shutdownRequested.TrySetResult();
            return new { status = "accepted" };
        }
        finally
        {
            activation.Release();
        }
    }

    private ProcessStamp? AuthorizeBrowser(int localPort, int remotePort)
    {
        try
        {
            var process = web!.Process;
            if (process.Exited) return null;
            int pid = TcpOwnership.PeerOwner(localPort, remotePort, process.Pid);
            if (pid <= 0) return null;
            using var peer = new WindowsPeer(pid);
            if (!chrome.Matches(peer, identity) ||
                TcpOwnership.PeerOwner(localPort, remotePort, process.Pid) != pid || !peer.IsLive || process.Exited)
                return null;
            return ProcessStamp.From(peer);
        }
        catch (Exception error) when (error is System.ComponentModel.Win32Exception or IOException or
            UnauthorizedAccessException or System.Security.Cryptography.CryptographicException)
        {
            return null;
        }
    }

    private async Task StopRuntimeAsync(Action<string> notify, bool unexpected, bool probe)
    {
        if (daemon is null && web is null)
        {
            store.Clear();
            return;
        }
        TrySetPhase("stopping");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        bool webGraceful = await DrainAsync(web, 5000, deadline.Token);
        bool daemonGraceful = await DrainAsync(daemon, 25000, deadline.Token);
        bool empty = await WaitEmptyAsync(deadline.Token);
        bool forced = false;
        if (!empty)
        {
            ForceIfOwned(web);
            ForceIfOwned(daemon);
            forced = true;
            using var forceDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            empty = await WaitEmptyAsync(forceDeadline.Token);
        }
        if (!empty)
        {
            TrySetPhase("uncertain");
            store.Log("CLEANUP_UNCERTAIN", daemon?.Process.Pid ?? 0, web?.Process.Pid ?? 0);
            _ = Task.Run(() => notify("Local Station could not verify process cleanup. Restart is blocked until its owned jobs are empty."));
            while (!empty)
            {
                ForceIfOwned(web);
                ForceIfOwned(daemon);
                using var retry = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                empty = await WaitEmptyAsync(retry.Token);
            }
        }
        string result = forced ? "FORCED_CLEANUP_VERIFIED" :
            unexpected || !webGraceful || !daemonGraceful ? "UNGRACEFUL_CLEANUP_VERIFIED" : "GRACEFUL_CLEANUP_VERIFIED";
        LogStartup(result, $" daemonExit={ExitStatus(daemon)} webExit={ExitStatus(web)}");
        try
        {
            if (TcpOwnership.PortOccupied(record.WebPort) || TcpOwnership.PortOccupied(record.DaemonPort))
                store.Log("LISTENER_REPLACEMENT");
        }
        catch (System.ComponentModel.Win32Exception) { store.Log("LISTENER_CHECK_FAILED"); }
        if (maintenanceShutdownAccepted && result != "GRACEFUL_CLEANUP_VERIFIED")
            throw new LauncherException("SHUTDOWN_NOT_CLEAN", "Local Station could not shut down cleanly for Setup.");
        store.Clear();
        if (probe && (forced || !webGraceful || !daemonGraceful ||
            TcpOwnership.PortOccupied(record.WebPort) || TcpOwnership.PortOccupied(record.DaemonPort)))
            throw new LauncherException("PROBE_CLEANUP", "The setup readiness probe could not verify a clean shutdown.");
    }

    private static async Task<bool> DrainAsync(Child? child, int millis, CancellationToken stop)
    {
        if (child is null) return true;
        if (child.Rpc is null) return false;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop);
        deadline.CancelAfter(millis);
        try
        {
            var result = await child.Rpc.RequestAsync("drain", null, deadline.Token);
            return Text(result, "status") == "clean";
        }
        catch (Exception error) when (error is IOException or OperationCanceledException or ObjectDisposedException)
        {
            return false;
        }
    }

    private async Task<bool> WaitEmptyAsync(CancellationToken stop)
    {
        try
        {
            while (!stop.IsCancellationRequested)
            {
                if (Empty(web) && Empty(daemon)) return true;
                await Task.Delay(50, stop);
            }
        }
        catch (OperationCanceledException) { }
        return Empty(web) && Empty(daemon);
    }

    private static bool Empty(Child? child)
    {
        try { return child is null || (child.Process.Exited && child.Process.ActiveProcesses == 0); }
        catch (System.ComponentModel.Win32Exception) { return false; }
    }

    private static void ForceIfOwned(Child? child)
    {
        if (child is null || Empty(child)) return;
        try { child.Process.ForceExit(); }
        catch (System.ComponentModel.Win32Exception) { /* Verification and the ownership lock remain active. */ }
    }

    private static void DisposeChild(Child? child)
    {
        if (child is null) return;
        child.Rpc?.Dispose();
        if (child.Rpc?.Completion.IsFaulted == true) _ = child.Rpc.Completion.Exception;
        child.Http.Dispose();
        child.Process.Dispose();
    }

    private async Task AcceptActivationsAsync(NamedPipeServerStream listener)
    {
        while (!lifetime.IsCancellationRequested)
        {
            await listener.WaitForConnectionAsync(lifetime.Token);
            try
            {
                using var budget = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                budget.CancelAfter(TimeSpan.FromSeconds(15));
                using var peer = WindowsPipe.Client(listener, identity);
                var request = await ControlChannel.ReadFrameAsync<ReopenRequest>(listener, budget.Token);
                if (request.Generation != record.Generation || request.Owner is null || !request.Owner.Matches(peer) ||
                    !string.Equals(peer.Image, Environment.ProcessPath, StringComparison.OrdinalIgnoreCase))
                    continue;
                string status = "stopping";
                if (await started.Task.WaitAsync(budget.Token))
                {
                    await activation.WaitAsync(budget.Token);
                    try
                    {
                        if (phase == "running" && !MaintenanceChannel.BlocksActivation(configuration, identity))
                        {
                            await RequireDaemonAsync(budget.Token);
                            await RequireHomeAsync(budget.Token);
                            chrome.Open();
                            status = "opened";
                        }
                    }
                    catch (Exception error) when (error is HttpRequestException or IOException or OperationCanceledException or LauncherException)
                    {
                        status = "degraded";
                    }
                    finally
                    {
                        activation.Release();
                    }
                }
                await ControlChannel.WriteFrameAsync(listener, new ReopenResponse(record.Generation, status), budget.Token);
                // DisconnectNamedPipe discards unread bytes. Keep the instance open until
                // the secondary launcher has read the response and closed its end.
                byte[] unexpected = new byte[1];
                if (await listener.ReadAsync(unexpected, budget.Token) != 0)
                    throw new InvalidDataException("Unexpected activation data.");
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or OperationCanceledException or
                System.ComponentModel.Win32Exception or JsonException or InvalidDataException) { }
            finally
            {
                try { listener.Disconnect(); }
                catch (IOException) { }
            }
        }
    }

    private async Task ReopenAsync()
    {
        using var start = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        string failure = "ACTIVATION_STATE_UNAVAILABLE";
        try
        {
            InstanceRecord? target;
            do
            {
                target = store.Read();
                if (target is null) await Task.Delay(75, start.Token);
            } while (target is null);
            if (target.Session != identity.Session)
                throw new LauncherException("OTHER_SESSION", "Local Station is open in another Windows session for this account.");
            if (target.Phase is "stopping" or "uncertain")
                throw new LauncherException("SHUTDOWN_IN_PROGRESS", "Local Station is still cleaning up. Open it again after shutdown completes.");
            failure = "ACTIVATION_CONNECT_FAILED";
            using var pipe = new NamedPipeClientStream(".", target.ActivationPipe, PipeDirection.InOut, PipeOptions.Asynchronous);
            await pipe.ConnectAsync(start.Token);
            failure = "ACTIVATION_PEER_UNVERIFIED";
            using var server = WindowsPipe.Server(pipe, identity);
            if (!target.Owner.Matches(server) ||
                !string.Equals(server.Image, Environment.ProcessPath, StringComparison.OrdinalIgnoreCase))
                throw new UnauthorizedAccessException();
            using var current = new WindowsPeer(Environment.ProcessId);
            using var responseDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(17));
            failure = "ACTIVATION_RESPONSE_UNAVAILABLE";
            await ControlChannel.WriteFrameAsync(pipe, new ReopenRequest(target.Generation, ProcessStamp.From(current)), responseDeadline.Token);
            var result = await ControlChannel.ReadFrameAsync<ReopenResponse>(pipe, responseDeadline.Token);
            if (result.Generation == target.Generation && result.Status == "opened") return;
            throw new LauncherException("REOPEN_UNAVAILABLE", "Local Station is starting, stopping, or temporarily unavailable. Existing workloads are preserved.");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or OperationCanceledException or
            System.ComponentModel.Win32Exception or JsonException)
        {
            store.Log(failure);
            throw new LauncherException("REOPEN_FAILED", "Local Station could not verify the active controller. Try opening it again shortly.");
        }
    }

    private static async Task IgnoreAsync(Task task)
    {
        try { await task; }
        catch (Exception error) when (error is IOException or OperationCanceledException or System.ComponentModel.Win32Exception) { }
    }

    private void SetPhase(string state)
    {
        phase = state;
        record = record with { Phase = state };
        store.Write(record);
    }

    private void TrySetPhase(string state)
    {
        try { SetPhase(state); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            LogFailure("STATE_WRITE_FAILED", error);
        }
    }

    private static void CheckPort(int port)
    {
        if (TcpOwnership.PortOccupied(port))
            throw new LauncherException("PORT_OCCUPIED", $"Local Station port {port} is occupied. Close the application using it and try again.");
    }

    private static string? Text(JsonElement item, string property) => item.ValueKind == JsonValueKind.Object &&
        item.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static bool Number(JsonElement item, string property, out int result)
    {
        result = 0;
        return item.ValueKind == JsonValueKind.Object && item.TryGetProperty(property, out var value) &&
            value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out result);
    }
}
