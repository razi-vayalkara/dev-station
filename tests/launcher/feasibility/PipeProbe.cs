using System.Security.Cryptography;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using DevStation.Launcher;

try
{
    await RunAsync(args);
    return 0;
}
catch (Exception error)
{
    Console.Error.WriteLine(error);
    return 1;
}

static async Task RunAsync(string[] args)
{
    if (args.Length != 2)
        throw new ArgumentException("Supply absolute Node and probe script paths.");
    string node = Path.GetFullPath(args[0]);
    string client = Path.GetFullPath(args[1]);
    var identity = LogonIdentity.Current();
    await CheckAuthorizationAsync(node, identity);
    string activationName = "DevStation.activate." + Guid.NewGuid().ToString("N");
    using (var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5)))
    using (var server = WindowsPipe.Listen(activationName, identity))
    using (var activationClient = new NamedPipeClientStream(".", activationName, PipeDirection.InOut, PipeOptions.Asynchronous))
    {
        var listening = server.WaitForConnectionAsync(deadline.Token);
        await activationClient.ConnectAsync(deadline.Token);
        await listening;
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
    foreach (string mode in new[] { "valid", "wrong-role", "stale", "replay" })
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var stop = deadline.Token;
        var bootstrap = RuntimeBootstrap.Create("web", Guid.NewGuid().ToString("N"));
        using var pipe = WindowsPipe.Listen(bootstrap.Name, identity);
        using var child = OwnedProcess.Create(node, [client, mode], Path.GetDirectoryName(client)!, environment);
        byte[] credentials = JsonSerializer.SerializeToUtf8Bytes(bootstrap, ControlChannel.Json);
        try
        {
            await child.StartAsync(credentials, stop);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(credentials);
        }

        await pipe.WaitForConnectionAsync(stop);
        using var peer = WindowsPipe.Client(pipe, identity);
        if (!child.Matches(peer.Pid, peer.CreationTime) || !node.Equals(peer.Image, StringComparison.OrdinalIgnoreCase))
            throw new UnauthorizedAccessException("Unexpected fixture pipe peer.");

        try
        {
            using var channel = await ControlChannel.AcceptAsync(pipe, bootstrap, stop);
            if (mode is "stale" or "wrong-role") throw new InvalidOperationException("Wrong role or generation was authenticated.");
            if ((await channel.ReadAsync(stop)).GetProperty("request").GetInt32() != 1)
                throw new InvalidDataException("Unexpected first request.");
            await channel.SendAsync(new { reply = 1 }, stop);
            if (mode == "replay")
            {
                _ = await channel.ReadAsync(stop);
                throw new InvalidOperationException("Replay was accepted.");
            }
            if ((await channel.ReadAsync(stop)).GetProperty("request").GetInt32() != 2)
                throw new InvalidDataException("Unexpected second request.");
            await channel.SendAsync(new { reply = 2 }, stop);
        }
        catch (UnauthorizedAccessException) when (mode != "valid")
        {
            Console.WriteLine($"PASS {mode} rejected");
            continue;
        }
        if (mode != "valid") throw new InvalidOperationException("Expected rejection.");

        while (!child.Exited || child.ActiveProcesses != 0) await Task.Delay(25, stop);
        Console.WriteLine("PASS protected named pipe, inherited bootstrap, actual Node PID, token identity and persistent mutual authentication");
    }
}

static async Task CheckAuthorizationAsync(string node, LogonIdentity identity)
{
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

    var temp = Directory.CreateTempSubdirectory("devstation-no-chrome-");
    using var unrelated = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(node)
    {
        UseShellExecute = false, CreateNoWindow = true,
        ArgumentList = { "-e", "setTimeout(() => {}, 10000)" }
    }) ?? throw new InvalidOperationException("Could not start control process.");
    try
    {
        using var web = new TcpListener(IPAddress.Loopback, 0);
        using var daemon = new TcpListener(IPAddress.Loopback, 0);
        web.Start();
        daemon.Start();
        int webPort = ((IPEndPoint)web.LocalEndpoint).Port;
        int daemonPort = ((IPEndPoint)daemon.LocalEndpoint).Port;
        web.Stop();
        daemon.Stop();
        var config = new LauncherConfiguration(temp.FullName,
            new Installation(Guid.NewGuid(), temp.FullName, webPort, daemonPort), new Secrets("", "", ""));
        Directory.CreateDirectory(config.State);
        var runtime = new RuntimePackage(temp.FullName, node, "", "", "", default);
        try
        {
            await new RuntimeController(config, runtime, identity, (profile, port) =>
                ChromeLauncher.Find(profile, port, [Path.Combine(temp.FullName, "chrome.exe")])).RunAsync(_ => { });
            throw new InvalidOperationException("Missing Chrome accepted.");
        }
        catch (LauncherException error) when (error.Code == "CHROME_UNAVAILABLE" && error.Message.Contains("Install")) { }
        using var released = new InstanceStore(config, identity).TryLock();
        if (released is null || Directory.GetFiles(config.State).Length != 1 || unrelated.HasExited ||
            TcpOwnership.PortOccupied(webPort) || TcpOwnership.PortOccupied(daemonPort))
            throw new InvalidOperationException("Missing Chrome left runtime ownership or affected the control process.");
        Console.WriteLine("PASS missing Chrome startup failure, ownership release and unrelated process preservation");
    }
    finally
    {
        if (!unrelated.HasExited)
        {
            unrelated.Kill();
            if (!unrelated.WaitForExit(5000)) throw new InvalidOperationException("Control process did not exit.");
        }
        File.Delete(Path.Combine(temp.FullName, "State", "owner.lock"));
        Directory.Delete(Path.Combine(temp.FullName, "State"));
        temp.Delete();
    }
}
