$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole(544)
if (-not $isAdmin) {
  & $node @args
  exit $LASTEXITCODE
}
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Run installer verification from a standard-user Windows session.'
}

# Use the hosted runner's loaded profile with the Administrators SID deny-only,
# all removable privileges disabled, and medium integrity. No accounts are created.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class InstallerRunnerToken
{
    [StructLayout(LayoutKind.Sequential)] struct SidEntry { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup
    {
        public uint Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort Show, ReservedLength;
        public IntPtr Extra, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] struct Child { public IntPtr Process, Thread; public uint Pid, Tid; }

    [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(SafeAccessTokenHandle original, uint flags,
        uint disabledCount, ref SidEntry disabled, uint deleteCount, IntPtr deleted, uint restrictedCount, IntPtr restricted,
        out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint rights, out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(SafeAccessTokenHandle token,
        int type, ref SidEntry label, int size);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(SafeAccessTokenHandle token,
        int type, IntPtr information, int size, out int needed);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessAsUser(
        SafeAccessTokenHandle token, string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out Child child);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int type);
    [DllImport("kernel32.dll")] static extern uint GetFileType(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(
        IntPtr handle, int index, StringBuilder value, int size, out int needed);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr destination,
        out IntPtr duplicate, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr process, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    public static int Run(string node, string[] arguments, string directory)
    {
        using (var current = WindowsIdentity.GetCurrent())
        {
            var adminSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            var admin = Pin(adminSid);
            var medium = Pin(new SecurityIdentifier("S-1-16-8192"));
            IntPtr stdin = IntPtr.Zero, stdout = IntPtr.Zero, stderr = IntPtr.Zero;
            try
            {
                var disabled = new SidEntry { Sid = admin.AddrOfPinnedObject() };
                var label = new SidEntry { Sid = medium.AddrOfPinnedObject(), Attributes = 0x20 };
                SafeAccessTokenHandle token, primary;
                uint disable = new WindowsPrincipal(current).IsInRole(adminSid) ? 1u : 0u;
                Check(OpenProcessToken(GetCurrentProcess(), 0x008B, out primary), "OpenProcessToken");
                using (primary)
                    Check(CreateRestrictedToken(primary, 1, disable, ref disabled, 0, IntPtr.Zero, 0, IntPtr.Zero, out token), "CreateRestrictedToken");
                using (token)
                {
                    Check(SetTokenInformation(token, 25, ref label, Marshal.SizeOf<SidEntry>() + ((byte[])medium.Target).Length), "SetTokenInformation");
                    stdin = CopyStandardHandle(-10);
                    stdout = CopyStandardHandle(-11);
                    stderr = CopyStandardHandle(-12);
                    if (Environment.GetEnvironmentVariable("DEVSTATION_PREFLIGHT_TOKEN_DIAGNOSTICS") == "1")
                        ReportLaunchContext(token, current.User, stdin, stdout, stderr);
                    var startup = new Startup { Size = (uint)Marshal.SizeOf<Startup>(), Flags = 0x100,
                        Input = stdin, Output = stdout, Error = stderr };
                    var command = new StringBuilder(Quote(node));
                    foreach (string arg in arguments) command.Append(' ').Append(Quote(arg));
                    Child child;
                    Check(CreateProcessAsUser(token, node, command, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, directory,
                        ref startup, out child), "CreateProcessAsUser");
                    CloseHandle(child.Thread);
                    try
                    {
                        Check(WaitForSingleObject(child.Process, uint.MaxValue) == 0, "WaitForSingleObject");
                        uint code;
                        Check(GetExitCodeProcess(child.Process, out code), "GetExitCodeProcess");
                        return unchecked((int)code);
                    }
                    finally { CloseHandle(child.Process); }
                }
            }
            finally
            {
                foreach (var handle in new[] { stdin, stdout, stderr }) if (handle != IntPtr.Zero) CloseHandle(handle);
                admin.Free();
                medium.Free();
            }
        }
    }

    static void ReportLaunchContext(SafeAccessTokenHandle token, SecurityIdentifier user, IntPtr input, IntPtr output, IntPtr error)
    {
        int size;
        GetTokenInformation(token, 6, IntPtr.Zero, 0, out size);
        Check(size > 0, "GetTokenInformation(TokenDefaultDacl size)");
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            Check(GetTokenInformation(token, 6, buffer, size, out size), "GetTokenInformation(TokenDefaultDacl)");
            var acl = Marshal.ReadIntPtr(buffer);
            int count = 0;
            bool userAce = false;
            if (acl != IntPtr.Zero)
            {
                var bytes = new byte[(ushort)Marshal.ReadInt16(acl, 2)];
                Marshal.Copy(acl, bytes, 0, bytes.Length);
                var entries = new RawAcl(bytes, 0);
                count = entries.Count;
                foreach (GenericAce entry in entries)
                {
                    var ace = entry as QualifiedAce;
                    if (ace != null && ace.AceQualifier == AceQualifier.AccessAllowed && ace.SecurityIdentifier.Equals(user))
                        userAce = true;
                }
            }
            var desktop = new StringBuilder(256);
            int required;
            var desktopName = GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2,
                desktop, desktop.Capacity * 2, out required) ? desktop.ToString() : "unavailable";
            Console.WriteLine("Restricted launch: default DACL entries={0}, user allow ACE={1}, inherited handle types={2}/{3}/{4}, console={5}, desktop={6}",
                count, userAce, GetFileType(input), GetFileType(output), GetFileType(error), GetConsoleWindow() != IntPtr.Zero, desktopName);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    static GCHandle Pin(SecurityIdentifier sid)
    {
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        return GCHandle.Alloc(bytes, GCHandleType.Pinned);
    }

    static IntPtr CopyStandardHandle(int type)
    {
        var process = GetCurrentProcess();
        IntPtr copy;
        var handle = GetStdHandle(type);
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return IntPtr.Zero;
        Check(DuplicateHandle(process, handle, process, out copy, 0, true, 2), "DuplicateHandle");
        return copy;
    }

    static string Quote(string value)
    {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value)
        {
            if (ch == '\\') { slashes++; continue; }
            result.Append('\\', ch == '"' ? slashes * 2 + 1 : slashes).Append(ch);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    static void Check(bool ok, string operation)
    {
        if (ok) return;
        int error = Marshal.GetLastWin32Error();
        throw new Win32Exception(error, operation + " failed (Win32 " + error + ")");
    }
}
'@
exit [InstallerRunnerToken]::Run($node, [string[]]$args, (Get-Location).ProviderPath)
