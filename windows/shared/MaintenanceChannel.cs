using System.IO.Pipes;
using System.Security.Principal;
using System.Text.Json;

namespace DevStation.Launcher;

internal static class MaintenanceChannel
{
    internal const string LeaseName = "installation.lock";
    internal const string JournalName = "maintenance.json";
    private const string CallerName = "maintenance-caller.json";
    internal sealed record Caller(ProcessStamp Peer, Guid InstallationId, string Generation, Guid Challenge);
    internal sealed record Request(string Operation, string Generation, Guid Challenge, string? Confirmation);
    internal sealed record Reply(string Status, string? Confirmation = null, JsonElement? Workload = null);
    internal sealed record Preview(string Value, string Revision, long Expires);
    internal static string PipeName(string generation) => "DevStation.maintenance." + generation;

    internal static ConfigurationStore Store(LauncherConfiguration config, LogonIdentity identity) =>
        new(config.DataRoot, new SecurityIdentifier(identity.UserSid));

    internal sealed class Lease : IDisposable
    {
        private readonly ConfigurationStore store;
        private readonly FileStream handle;

        internal Lease(ConfigurationStore store)
        {
            this.store = store;
            handle = store.Files.Lock(Path.Combine(store.JournalRoot, LeaseName));
        }

        internal bool IsHeld(ConfigurationStore current) => ReferenceEquals(current, store) && handle.CanWrite;

        public void Dispose() => handle.Dispose();
    }

    internal static bool Locked(ConfigurationStore store)
    {
        string lease = Path.Combine(store.JournalRoot, LeaseName);
        try
        {
            using var handle = PrivateFiles.OpenChecked(lease, false, 0x80000000, FileShare.ReadWrite);
            return false;
        }
        catch (FileNotFoundException) { return false; }
        catch (System.ComponentModel.Win32Exception error) when (error.NativeErrorCode == 32) { return true; }
    }

    internal static bool BlocksActivation(LauncherConfiguration config, LogonIdentity identity)
    {
        if (config.Installation.Generation == Guid.Empty) return false;
        var store = Store(config, identity);
        if (Locked(store)) return true;
        string journal = Path.Combine(store.JournalRoot, JournalName);
        if (!PrivateFiles.Exists(journal)) return false;
        using var document = JsonDocument.Parse(store.Files.Read(journal, 8192));
        return StrictJson.Text(document.RootElement, "phase", 24) != "staging";
    }

    internal static bool Authorized(ConfigurationStore store, WindowsPeer peer, Guid id, Request request)
    {
        if (!Locked(store) || !Path.GetFileName(peer.Image).Equals("DevStation.Setup.exe", StringComparison.OrdinalIgnoreCase))
            return false;
        string path = Path.Combine(store.JournalRoot, CallerName);
        using var document = JsonDocument.Parse(store.Files.Read(path, 4096));
        var caller = StrictJson.Read<Caller>(document.RootElement, "peer", "installationId", "generation", "challenge");
        return caller.InstallationId == id && caller.Generation == request.Generation &&
            caller.Challenge == request.Challenge && caller.Peer.Matches(peer);
    }

    internal static async Task<Reply> CallAsync(ConfigurationStore store, Installation install,
        InstanceRecord record, LogonIdentity identity, string operation, string? confirmation, CancellationToken stop)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop);
        timeout.CancelAfter(TimeSpan.FromSeconds(8));
        using var pipe = new NamedPipeClientStream(".", PipeName(record.Generation), PipeDirection.InOut, PipeOptions.Asynchronous);
        await pipe.ConnectAsync(timeout.Token);
        using var server = WindowsPipe.Server(pipe, identity);
        if (!record.Owner.Matches(server) || !server.Image.Equals(Path.Combine(install.Root, "DevStation.exe"), StringComparison.OrdinalIgnoreCase))
            throw new UnauthorizedAccessException();
        using var caller = new WindowsPeer(Environment.ProcessId);
        var claim = new Caller(ProcessStamp.From(caller), install.Id, record.Generation, Guid.NewGuid());
        string marker = Path.Combine(store.JournalRoot, CallerName);
        store.Files.Publish(marker, StrictJson.Write(claim), replace: true);
        try
        {
            await ControlChannel.WriteFrameAsync(pipe, new Request(operation, record.Generation, claim.Challenge, confirmation), timeout.Token);
            return await ControlChannel.ReadFrameAsync<Reply>(pipe, timeout.Token);
        }
        finally { File.Delete(marker); }
    }
}
