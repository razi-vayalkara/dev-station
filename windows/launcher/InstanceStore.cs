using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Win32.SafeHandles;

namespace DevStation.Launcher;

internal sealed record ProcessStamp(int Pid,
    [property: JsonNumberHandling(JsonNumberHandling.WriteAsString | JsonNumberHandling.AllowReadingFromString)] long Created,
    string Image)
{
    internal static ProcessStamp From(WindowsPeer peer) => new(peer.Pid, peer.CreationTime, peer.Image);
    internal bool Matches(WindowsPeer peer) => peer.IsLive && peer.Pid == Pid && peer.CreationTime == Created &&
        peer.Image.Equals(Image, StringComparison.OrdinalIgnoreCase);
}

internal sealed record InstanceRecord(Guid InstallationId, string Generation, string Phase, string Build,
    int Session, int WebPort, int DaemonPort, string ActivationPipe, ProcessStamp Owner,
    ProcessStamp? Daemon = null, ProcessStamp? Web = null, ProcessStamp? Browser = null);

internal sealed class InstanceStore(LauncherConfiguration config, LogonIdentity identity)
{
    private string RecordPath => Path.Combine(config.State, "instance.json");

    internal FileStream? TryLock()
    {
        string path = Path.Combine(config.State, "owner.lock");
        if (File.Exists(path)) SafePaths.Verify(path);
        try { return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
        catch (IOException error) when ((error.HResult & 0xffff) is 32 or 33) { return null; }
    }

    internal InstanceRecord? Read()
    {
        try
        {
            var bytes = LauncherConfiguration.ReadPrivate(RecordPath, identity.UserSid, 16 * 1024);
            var record = JsonSerializer.Deserialize<InstanceRecord>(bytes, ControlChannel.Json) ?? throw new InvalidDataException();
            if (record.InstallationId != config.Installation.Id ||
                !Guid.TryParseExact(record.Generation, "N", out _) ||
                record.ActivationPipe != "DevStation.activate." + record.Generation ||
                record.Owner is null || record.Session < 0 || record.WebPort is < 1 or > 65535 ||
                record.DaemonPort is < 1 or > 65535 || record.Phase is not ("starting" or "running" or "stopping" or "uncertain"))
                throw new InvalidDataException();
            return record;
        }
        catch (FileNotFoundException) { return null; }
    }

    internal void Write(InstanceRecord record)
    {
        var user = new SecurityIdentifier(identity.UserSid);
        var security = new FileSecurity();
        security.SetOwner(user);
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        foreach (var principal in new[] { user, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
            security.AddAccessRule(new FileSystemAccessRule(principal, FileSystemRights.FullControl, AccessControlType.Allow));

        string scratch = Path.Combine(config.State, Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            using (var file = new FileInfo(scratch).Create(FileMode.CreateNew, FileSystemRights.Write,
                FileShare.None, 4096, FileOptions.None, security))
            {
                JsonSerializer.Serialize(file, record, ControlChannel.Json);
                file.Flush(flushToDisk: true);
            }
            ReplaceRecord(scratch, RecordPath);
        }
        catch
        {
            try { File.Delete(scratch); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                Log("STATE_SCRATCH_CLEANUP_FAILED", details: $" launcher={Environment.ProcessId}");
            }
            throw;
        }
    }

    private static void ReplaceRecord(string scratch, string target)
    {
        const int FileRenameInfoEx = 22;
        const int ReplaceIfExists = 1, PosixSemantics = 2;
        const uint DeleteAccess = 0x10000;
        // Readers that share delete access retain their snapshot while new opens see the new record.
        using var handle = PrivateFiles.OpenChecked(scratch, false, DeleteAccess, FileShare.Read | FileShare.Delete);
        byte[] name = Encoding.Unicode.GetBytes(target + '\0');
        int nameOffset = Marshal.OffsetOf<RenameInfo>(nameof(RenameInfo.FileName)).ToInt32();
        int length = Math.Max(Marshal.SizeOf<RenameInfo>(), nameOffset + name.Length);
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            Marshal.StructureToPtr(new RenameInfo
            {
                Flags = ReplaceIfExists | PosixSemantics,
                FileNameLength = name.Length - sizeof(char)
            }, buffer, false);
            Marshal.Copy(name, 0, IntPtr.Add(buffer, nameOffset), name.Length);
            if (!SetFileInformationByHandle(handle, FileRenameInfoEx, buffer, length))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct RenameInfo
    {
        public int Flags;
        public IntPtr RootDirectory;
        public int FileNameLength;
        public char FileName;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, int informationClass, IntPtr information, int length);

    internal void Clear() => File.Delete(RecordPath);

    internal async Task RecoverAsync(CancellationToken stop = default)
    {
        stop.ThrowIfCancellationRequested();
        var previous = Read();
        if (previous is null) return;
        if (previous.Phase == "uncertain" || Live(previous.Owner, "launcher"))
            throw new LauncherException("OWNERSHIP_UNCERTAIN", "A previous DevStation instance still has unresolved ownership.");
        // Kernel job handle rundown can lag behind release of the controller's file lock.
        for (int attempt = 0; attempt < 40; attempt++)
        {
            stop.ThrowIfCancellationRequested();
            if (!Live(previous.Daemon, "daemon") && !Live(previous.Web, "web") && !TcpOwnership.PortOccupied(previous.WebPort) &&
                !TcpOwnership.PortOccupied(previous.DaemonPort))
            {
                Clear();
                return;
            }
            await Task.Delay(100, stop);
        }
        throw new LauncherException("STALE_OWNERSHIP", "A previous DevStation process or listener has not cleared.");
    }

    private static bool Live(ProcessStamp? stamp, string role)
    {
        if (stamp is null) return false;
        try { return WindowsPeer.IsRecordedProcessLive(stamp); }
        catch (Exception error) when (error is Win32Exception or InvalidDataException)
        {
            throw new LauncherException("OWNERSHIP_UNCERTAIN",
                $"Local Station could not verify the previous {role} process (PID {stamp.Pid}). Startup was blocked to protect the existing runtime.", error);
        }
    }

    internal void Log(string code, int daemonPid = 0, int webPid = 0, string details = "")
    {
        try
        {
            SafePaths.Verify(config.Logs, directory: true);
            string log = Path.Combine(config.Logs, "launcher.log");
            if (File.Exists(log))
            {
                SafePaths.Verify(log);
                if (new FileInfo(log).Length >= 1024 * 1024)
                {
                    for (int number = 4; number >= 1; number--)
                    {
                        string from = number == 1 ? log : log + "." + (number - 1);
                        if (File.Exists(from))
                        {
                            SafePaths.Verify(from);
                            File.Move(from, log + "." + number, overwrite: true);
                        }
                    }
                }
            }
            File.AppendAllText(log, $"{DateTimeOffset.UtcNow:O} {code} daemon={daemonPid} web={webPid}{details}{Environment.NewLine}", Encoding.UTF8);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // State ownership and cleanup never depend on logging.
        }
    }
}
