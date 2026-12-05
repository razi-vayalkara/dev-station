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

public static partial class InstallerRunnerToken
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
        uint disabledCount, IntPtr disabled, uint deleteCount, IntPtr deleted, uint restrictedCount, IntPtr restricted,
        out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint rights, out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(SafeAccessTokenHandle token,
        int type, ref SidEntry label, int size);
    [DllImport("advapi32.dll", EntryPoint = "SetTokenInformation", SetLastError = true)] static extern bool SetTokenDefaultDacl(
        SafeAccessTokenHandle token, int type, ref IntPtr acl, int size);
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
        using (var token = CreateRunnerToken())
        using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
        {
            EnsureRunnerDefaultDacl(token, identity.User);
            return RunWithToken(token, identity.User, node, arguments, directory);
        }
    }

    static SafeAccessTokenHandle CreateRunnerToken()
    {
        using (var current = WindowsIdentity.GetCurrent())
        {
            var adminSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            GCHandle admin = default(GCHandle), medium = default(GCHandle), disabledEntry = default(GCHandle);
            SafeAccessTokenHandle token = null;
            try
            {
                admin = Pin(adminSid);
                medium = Pin(new SecurityIdentifier("S-1-16-8192"));
                var disabled = new SidEntry { Sid = admin.AddrOfPinnedObject() };
                disabledEntry = GCHandle.Alloc(disabled, GCHandleType.Pinned);
                var label = new SidEntry { Sid = medium.AddrOfPinnedObject(), Attributes = 0x20 };
                SafeAccessTokenHandle primary;
                uint disable = new WindowsPrincipal(current).IsInRole(adminSid) ? 1u : 0u;
                Check(OpenProcessToken(GetCurrentProcess(), 0x008B, out primary), "OpenProcessToken");
                using (primary)
                    Check(CreateRestrictedToken(primary, 1, disable, disable == 0 ? IntPtr.Zero : disabledEntry.AddrOfPinnedObject(),
                        0, IntPtr.Zero, 0, IntPtr.Zero, out token), "CreateRestrictedToken");
                Check(SetTokenInformation(token, 25, ref label, Marshal.SizeOf<SidEntry>() + ((byte[])medium.Target).Length), "SetTokenInformation(TokenIntegrityLevel)");
                return token;
            }
            catch
            {
                if (token != null) token.Dispose();
                throw;
            }
            finally
            {
                if (disabledEntry.IsAllocated) disabledEntry.Free();
                if (admin.IsAllocated) admin.Free();
                if (medium.IsAllocated) medium.Free();
            }
        }
    }

    static int RunWithToken(SafeAccessTokenHandle token, SecurityIdentifier user, string node, string[] arguments, string directory)
    {
        IntPtr stdin = IntPtr.Zero, stdout = IntPtr.Zero, stderr = IntPtr.Zero;
        try
        {
            stdin = CopyStandardHandle(-10);
            stdout = CopyStandardHandle(-11);
            stderr = CopyStandardHandle(-12);
            if (Environment.GetEnvironmentVariable("DEVSTATION_PREFLIGHT_TOKEN_DIAGNOSTICS") == "1")
                ReportLaunchContext(token, user, stdin, stdout, stderr);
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
        finally
        {
            foreach (var handle in new[] { stdin, stdout, stderr }) if (handle != IntPtr.Zero) CloseHandle(handle);
        }
    }

    const int TokenDefaultDacl = 6;
    const int GenericAll = 0x10000000;

    static RawAcl ReadDefaultDacl(SafeAccessTokenHandle token)
    {
        int size;
        bool read = GetTokenInformation(token, TokenDefaultDacl, IntPtr.Zero, 0, out size);
        Check(!read && Marshal.GetLastWin32Error() == 122 && size >= IntPtr.Size, "GetTokenInformation(TokenDefaultDacl size)");
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            Check(GetTokenInformation(token, TokenDefaultDacl, buffer, size, out size), "GetTokenInformation(TokenDefaultDacl)");
            var acl = Marshal.ReadIntPtr(buffer);
            long offset = acl.ToInt64() - buffer.ToInt64();
            if (offset < IntPtr.Size || offset > size - 8)
                throw new InvalidOperationException("The restricted token has no valid default DACL.");
            int length = (ushort)Marshal.ReadInt16(acl, 2);
            if (length < 8 || length > size - offset)
                throw new InvalidOperationException("The restricted token default DACL has an invalid length.");
            var bytes = new byte[length];
            Marshal.Copy(acl, bytes, 0, bytes.Length);
            return new RawAcl(bytes, 0);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    static bool HasRunnerDefaultAccess(RawAcl entries, SecurityIdentifier user)
    {
        foreach (GenericAce entry in entries)
        {
            var ace = entry as CommonAce;
            if (ace != null && !ace.IsCallback && ace.AceQualifier == AceQualifier.AccessAllowed &&
                (ace.AceFlags & AceFlags.InheritOnly) == 0 && ace.SecurityIdentifier.Equals(user) &&
                (ace.AccessMask & GenericAll) != 0) return true;
        }
        return false;
    }

    static void EnsureRunnerDefaultDacl(SafeAccessTokenHandle token, SecurityIdentifier user)
    {
        // The elevated runner's default DACL can rely on the Administrators SID we just disabled.
        // Native tools can reopen several kinds of objects with all-access masks (including MSVC
        // compiler startup). Match normal user default access only for this SID on new objects.
        var entries = ReadDefaultDacl(token);
        if (HasRunnerDefaultAccess(entries, user)) return;
        foreach (GenericAce entry in entries)
        {
            var ace = entry as QualifiedAce;
            if (ace != null && ace.AceQualifier == AceQualifier.AccessDenied &&
                (ace.AceFlags & AceFlags.InheritOnly) == 0 && ace.SecurityIdentifier.Equals(user))
                throw new InvalidOperationException("The restricted token default DACL explicitly denies access to its user.");
        }
        entries.InsertAce(entries.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, GenericAll, user, false, null));
        WriteDefaultDacl(token, entries);
    }

    static void WriteDefaultDacl(SafeAccessTokenHandle token, RawAcl entries)
    {
        var bytes = new byte[entries.BinaryLength];
        entries.GetBinaryForm(bytes, 0);
        var pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try
        {
            var acl = pinned.AddrOfPinnedObject();
            Check(SetTokenDefaultDacl(token, TokenDefaultDacl, ref acl, IntPtr.Size), "SetTokenInformation(TokenDefaultDacl)");
        }
        finally { pinned.Free(); }
    }

    static void ReportLaunchContext(SafeAccessTokenHandle token, SecurityIdentifier user, IntPtr input, IntPtr output, IntPtr error)
    {
        var entries = ReadDefaultDacl(token);
        var desktop = new StringBuilder(256);
        int required;
        var desktopName = GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2,
            desktop, desktop.Capacity * 2, out required) ? desktop.ToString() : "unavailable";
        Console.WriteLine("Restricted launch: default DACL entries={0}, user allow ACE={1}, inherited handle types={2}/{3}/{4}, console={5}, desktop={6}",
            entries.Count, HasRunnerDefaultAccess(entries, user), GetFileType(input), GetFileType(output), GetFileType(error), GetConsoleWindow() != IntPtr.Zero, desktopName);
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
