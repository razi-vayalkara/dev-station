param([int] $ServerPort, [int] $ClientPort)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class PeerProbe {
    [DllImport("iphlpapi.dll")]
    static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sorted, int family, int kind, uint reserved);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool GetTokenInformation(IntPtr token, int info, IntPtr buffer, int size, out int needed);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr process, int flags, System.Text.StringBuilder path, ref int size);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr buffer, int size, out int needed);
    static int Port(IntPtr row, int offset) {
        return (Marshal.ReadByte(row, offset) << 8) | Marshal.ReadByte(row, offset + 1);
    }
    public static int Owner(int server, int client) {
        int size = 0;
        GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 5, 0);
        if (size < 4 || size > 1048576) throw new Exception("TCP table size");
        IntPtr table = Marshal.AllocHGlobal(size);
        try {
            uint error = GetExtendedTcpTable(table, ref size, false, 2, 5, 0);
            if (error != 0) throw new Win32Exception((int)error);
            int result = 0;
            for (int i = 0; i < Marshal.ReadInt32(table); i++) {
                IntPtr row = IntPtr.Add(table, 4 + i * 24);
                if (Marshal.ReadInt32(row) != 5 || Marshal.ReadInt32(row, 4) != 0x0100007f ||
                    Marshal.ReadInt32(row, 12) != 0x0100007f || Port(row, 8) != client ||
                    Port(row, 16) != server) continue;
                if (result != 0) throw new Exception("Ambiguous TCP owner");
                result = Marshal.ReadInt32(row, 20);
            }
            if (result == 0) throw new Exception("No established TCP owner");
            return result;
        } finally { Marshal.FreeHGlobal(table); }
    }
    public static string[] Identity(int pid) {
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) throw new Win32Exception();
        try {
            int size = 32768;
            var path = new System.Text.StringBuilder(size);
            if (!QueryFullProcessImageName(process, 0, path, ref size)) throw new Win32Exception();
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token)) throw new Win32Exception();
            try {
                IntPtr details = Marshal.AllocHGlobal(256);
                try {
                    if (!GetTokenInformation(token, 10, details, 256, out size)) throw new Win32Exception();
                    string logon = Marshal.ReadInt32(details, 12) + ":" + Marshal.ReadInt32(details, 8);
                    using (var identity = new WindowsIdentity(token)) {
                        return new[] { path.ToString(), identity.User.Value, logon };
                    }
                } finally { Marshal.FreeHGlobal(details); }
            } finally { CloseHandle(token); }
        } finally { CloseHandle(process); }
    }
    public static bool IsNetworkService(int pid) {
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) throw new Win32Exception();
        IntPtr buffer = Marshal.AllocHGlobal(65536);
        try {
            int needed;
            int status = NtQueryInformationProcess(process, 60, buffer, 65536, out needed);
            if (status != 0) throw new Exception("Command line query status " + status);
            string command = Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size), Marshal.ReadInt16(buffer) / 2);
            return command.Contains("--type=utility") && command.Contains("--utility-sub-type=network.mojom.NetworkService");
        } finally { Marshal.FreeHGlobal(buffer); CloseHandle(process); }
    }
}
"@
$owner = [PeerProbe]::Owner($ServerPort, $ClientPort)
$process = Get-Process -Id $owner
$peer = [PeerProbe]::Identity($owner)
$current = [PeerProbe]::Identity($PID)
[pscustomobject]@{
    pid = $owner
    image = $peer[0]
    sameUser = $peer[1] -eq $current[1]
    sameLogon = $peer[2] -eq $current[2]
    sameSession = $process.SessionId -eq (Get-Process -Id $PID).SessionId
    networkService = [PeerProbe]::IsNetworkService($owner)
    created = $process.StartTime.ToUniversalTime().ToString('o')
} | ConvertTo-Json -Compress
