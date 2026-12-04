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
    private readonly SafeFileHandle handle;
    internal int Pid { get; }
    internal long CreationTime { get; }
    internal string Image { get; }
    internal LogonIdentity Identity { get; }
    internal bool IsLive => WaitForSingleObject(handle, 0) == 258;

    internal WindowsPeer(int pid)
    {
        Pid = pid;
        // PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE.
        handle = OpenProcess(0x101000, false, pid);
        try
        {
            OwnedProcess.Check(!handle.IsInvalid);
            if (!IsLive)
                throw new System.ComponentModel.Win32Exception(1168);
            CreationTime = OwnedProcess.Created(handle);
            var path = new StringBuilder(32768);
            int length = path.Capacity;
            OwnedProcess.Check(QueryFullProcessImageNameW(handle, 0, path, ref length));
            Image = path.ToString();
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

    public void Dispose() => handle.Dispose();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeFileHandle handle, uint milliseconds);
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
