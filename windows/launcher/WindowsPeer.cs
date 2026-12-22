using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace DevStation.Launcher;

internal readonly record struct LogonIdentity(string UserSid, string? LogonSid, long AuthenticationId, int Session)
{
    // Restricted Chrome tokens can omit the logon SID. TokenStatistics still identifies the logon.
    internal bool MatchesBrowserLogon(LogonIdentity peer) =>
        UserSid == peer.UserSid && AuthenticationId == peer.AuthenticationId && Session == peer.Session;

    internal static LogonIdentity Read(SafeAccessTokenHandle token)
    {
        using var identity = new WindowsIdentity(token.DangerousGetHandle());
        string user = identity.User?.Value ?? throw new UnauthorizedAccessException();
        IntPtr buffer = Marshal.AllocHGlobal(256);
        try
        {
            OwnedProcess.Check(GetTokenInformation(token, 10, buffer, 256, out _));
            long authenticationId = Marshal.ReadInt64(buffer, 8);
            OwnedProcess.Check(GetTokenInformation(token, 12, buffer, 256, out _));
            int session = Marshal.ReadInt32(buffer);
            string? logon = null;
            if (GetTokenInformation(token, 28, buffer, 256, out _))
            {
                if (Marshal.ReadInt32(buffer) == 1)
                    logon = new SecurityIdentifier(Marshal.ReadIntPtr(buffer, IntPtr.Size)).Value;
            }
            else
            {
                OwnedProcess.Check(Marshal.GetLastWin32Error() == 1168);
            }
            return new LogonIdentity(user, logon, authenticationId, session);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    internal static LogonIdentity Current()
    {
        using var identity = WindowsIdentity.GetCurrent();
        return Read(identity.AccessToken);
    }

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(SafeAccessTokenHandle token, int kind, IntPtr data, int length, out int size);
}

internal sealed class WindowsPeer : IDisposable
{
    private const uint QueryLimitedInformation = 0x1000;
    private const uint Synchronize = 0x100000;
    private const uint StillActive = 259;
    private readonly SafeFileHandle handle;
    internal int Pid { get; }
    internal long CreationTime { get; }
    internal string Image { get; }
    internal LogonIdentity Identity { get; }
    internal bool IsLive => WaitForSingleObject(handle, 0) == 258;

    internal WindowsPeer(int pid)
    {
        Pid = pid;
        handle = OpenProcess(QueryLimitedInformation | Synchronize, false, pid);
        try
        {
            OwnedProcess.Check(!handle.IsInvalid);
            if (!IsLive)
                throw new Win32Exception(1168);
            CreationTime = OwnedProcess.Created(handle);
            Image = ReadImage(handle);
            OwnedProcess.Check(OpenProcessToken(handle, 8, out var token));
            using (token)
                Identity = LogonIdentity.Read(token);
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    // Recovery checks a saved process stamp. Authenticated peers still require a logon token.
    internal static bool IsRecordedProcessLive(ProcessStamp stamp)
    {
        if (stamp.Pid <= 0 || stamp.Created <= 0 || string.IsNullOrEmpty(stamp.Image) ||
            !Path.IsPathFullyQualified(stamp.Image))
            throw new InvalidDataException("Invalid recorded process identity.");

        try
        {
            using var process = OpenProcess(QueryLimitedInformation, false, stamp.Pid);
            if (process.IsInvalid)
            {
                int error = Marshal.GetLastWin32Error();
                if (error is 87 or 1168) return false; // The PID no longer exists.
                throw new Win32Exception(error);
            }

            if (OwnedProcess.Created(process) != stamp.Created ||
                !ReadImage(process).Equals(stamp.Image, StringComparison.OrdinalIgnoreCase))
                return false;
            OwnedProcess.Check(GetExitCodeProcess(process, out uint exitCode));
            return exitCode == StillActive;
        }
        catch (Win32Exception error) when (error.NativeErrorCode == 5)
        {
            // The Windows process list can independently provide an executable name even
            // when opening the process is denied. A name match cannot establish identity.
            if (HasDifferentProcessName(stamp)) return false;
            throw;
        }
    }

    private static bool HasDifferentProcessName(ProcessStamp stamp)
    {
        // ProcessName omits the .exe suffix on Windows.
        if (!Path.GetExtension(stamp.Image).Equals(".exe", StringComparison.OrdinalIgnoreCase)) return false;
        string expectedName = Path.GetFileNameWithoutExtension(stamp.Image);
        try
        {
            using var process = Process.GetProcessById(stamp.Pid);
            string name = process.ProcessName;
            return !string.IsNullOrEmpty(name) && !name.Equals(expectedName, StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException or Win32Exception)
        {
            return false;
        }
    }

    private static string ReadImage(SafeFileHandle process)
    {
        var path = new StringBuilder(32768);
        int length = path.Capacity;
        OwnedProcess.Check(QueryFullProcessImageNameW(process, 0, path, ref length));
        return path.ToString();
    }

    public void Dispose() => handle.Dispose();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeFileHandle handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageNameW(SafeFileHandle process, uint flags, StringBuilder path, ref int length);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(SafeFileHandle process, int access, out SafeAccessTokenHandle token);
}

internal static class WindowsPipe
{
    internal static NamedPipeServerStream Listen(string name, LogonIdentity identity)
    {
        if (identity.LogonSid is null)
            throw new UnauthorizedAccessException("A Windows logon SID is required for the runtime pipe.");
        string sddl = $"D:P(A;;GA;;;SY)(A;;GRGW;;;{identity.LogonSid})";
        OwnedProcess.Check(ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out var descriptor, IntPtr.Zero));
        try
        {
            var attributes = new Security { Size = Marshal.SizeOf<Security>(), Descriptor = descriptor };
            // PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED.
            // Byte mode with remote clients rejected by the kernel.
            var pipe = CreateNamedPipeW(@"\\.\pipe\" + name, 0x40080003, 8, 1, 16384, 16384, 0, ref attributes);
            if (pipe.IsInvalid)
            {
                int error = Marshal.GetLastWin32Error();
                pipe.Dispose();
                throw new System.ComponentModel.Win32Exception(error);
            }
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, pipe);
        }
        finally
        {
            LocalFree(descriptor);
        }
    }

    internal static WindowsPeer Client(NamedPipeServerStream pipe, LogonIdentity identity)
    {
        OwnedProcess.Check(GetNamedPipeClientProcessId(pipe.SafePipeHandle, out int pid));
        return VerifiedPeer(pid, identity);
    }

    internal static WindowsPeer Server(NamedPipeClientStream pipe, LogonIdentity identity)
    {
        OwnedProcess.Check(GetNamedPipeServerProcessId(pipe.SafePipeHandle, out int pid));
        return VerifiedPeer(pid, identity);
    }

    internal static WindowsPeer VerifiedPeer(int pid, LogonIdentity identity)
    {
        var peer = new WindowsPeer(pid);
        if (peer.IsLive && peer.Identity == identity) return peer;
        peer.Dispose();
        throw new UnauthorizedAccessException("Pipe peer identity validation failed.");
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Security
    {
        internal int Size;
        internal IntPtr Descriptor;
        internal int Inherit;
    }

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision,
        out IntPtr descriptor, IntPtr size);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr allocation);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafePipeHandle CreateNamedPipeW(string path, uint openMode, uint pipeMode, uint maxInstances,
        uint outputSize, uint inputSize, uint defaultTimeout, ref Security attributes);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int pid);
}
