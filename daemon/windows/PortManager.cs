using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

// Fixed-purpose Windows listener inventory and identity-safe external termination helper.
// Stdout is an ASCII protocol. It never executes a command shell.
internal static class PortManager
{
    private const int AfInet = 2;
    private const int AfInet6 = 23;
    private const int ErrorInsufficientBuffer = 122;
    private const int TcpOwnerPidListener = 3;
    private const int UdpOwnerPid = 1;
    private const uint TcpListen = 2;
    private const uint ProcessTerminate = 0x0001;
    private const uint Synchronize = 0x00100000;
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint StillActive = 259;
    private const uint WaitObject0 = 0;
    private const uint WaitTimeout = 258;
    private const int MaxRows = 8192;

    [StructLayout(LayoutKind.Sequential)]
    private struct FileTime { public uint Low; public uint High; }

    [StructLayout(LayoutKind.Sequential)]
    private struct Tcp4Row
    {
        public uint State, LocalAddress, LocalPort, RemoteAddress, RemotePort, Pid;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Tcp6Row
    {
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public byte[] LocalAddress;
        public uint LocalScope, LocalPort;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public byte[] RemoteAddress;
        public uint RemoteScope, RemotePort, State, Pid;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Udp4Row { public uint LocalAddress, LocalPort, Pid; }

    [StructLayout(LayoutKind.Sequential)]
    private struct Udp6Row
    {
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public byte[] LocalAddress;
        public uint LocalScope, LocalPort, Pid;
    }

    private sealed class Endpoint
    {
        public string Protocol, Family, Address;
        public uint Scope, Pid;
        public int Port;
    }

    private sealed class Identity
    {
        public string Name = "", Path = "", Creation = "", Session = "", Status = "INACCESSIBLE";
        public int HttpPort;
        public string HttpBind = "";
    }

    // ProcessCommandLineInformation is optional. Unsupported or denied queries omit web evidence.
    private const int ProcessCommandLineInformation = 60;
    private const int MaxCommandLineBytes = 8192;
    private const int MaxDevelopmentInspections = 64;

    [StructLayout(LayoutKind.Sequential)]
    private struct UnicodeString { public ushort Length, MaximumLength; public IntPtr Buffer; }

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(SafeFileHandle process, int informationClass, IntPtr buffer, int capacity, out int returned);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr CommandLineToArgvW(string commandLine, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);
    [DllImport("iphlpapi.dll", SetLastError = true)]
    private static extern uint GetExtendedUdpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(SafeFileHandle process, out FileTime creation, out FileTime exit, out FileTime kernel, out FileTime user);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageNameW(SafeFileHandle process, uint flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(SafeFileHandle process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeFileHandle process, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessCritical(SafeFileHandle process, out bool critical);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(SafeFileHandle process, uint access, out SafeFileHandle token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(SafeFileHandle token, int kind, IntPtr buffer, int size, out int returned);
    [DllImport("advapi32.dll")]
    private static extern bool EqualSid(IntPtr first, IntPtr second);

    private static bool SameTokenInformation(SafeFileHandle first, SafeFileHandle second, int kind, bool sid)
    {
        int capacity = sid ? 512 : sizeof(int);
        IntPtr left = Marshal.AllocHGlobal(capacity);
        IntPtr right = Marshal.AllocHGlobal(capacity);
        try
        {
            int length;
            if (!GetTokenInformation(first, kind, left, capacity, out length) ||
                !GetTokenInformation(second, kind, right, capacity, out length)) return false;
            return sid ? EqualSid(Marshal.ReadIntPtr(left), Marshal.ReadIntPtr(right))
                       : Marshal.ReadInt32(left) == Marshal.ReadInt32(right);
        }
        finally { Marshal.FreeHGlobal(right); Marshal.FreeHGlobal(left); }
    }

    private static bool EligibleBoundary(SafeFileHandle process)
    {
        bool critical;
        if (!IsProcessCritical(process, out critical) || critical) return false;
        using (var self = OpenProcess(ProcessQueryLimitedInformation, false, (uint)Process.GetCurrentProcess().Id))
        {
            SafeFileHandle callerToken, targetToken;
            if (self.IsInvalid || !OpenProcessToken(self, 8, out callerToken)) return false;
            using (callerToken)
            {
                if (!OpenProcessToken(process, 8, out targetToken)) return false;
                using (targetToken)
                    foreach (int kind in new[] { 1, 25, 12, 20 })
                        if (!SameTokenInformation(callerToken, targetToken, kind, kind == 1 || kind == 25))
                            return false;
            }
        }
        return true;
    }


    private static int Port(uint value)
    {
        return (ushort)IPAddress.NetworkToHostOrder((short)(value & 0xffff));
    }

    private static string Encode(string value)
    {
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(value));
    }

    private static void Record(string kind, string value)
    {
        Console.WriteLine(kind + " " + Encode(value));
    }

    private static IntPtr ReadTable(bool tcp, int family, out int length)
    {
        int size = 0;
        uint result = tcp
            ? GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, TcpOwnerPidListener, 0)
            : GetExtendedUdpTable(IntPtr.Zero, ref size, false, family, UdpOwnerPid, 0);
        if (result != ErrorInsufficientBuffer || size <= 0 || size > 16 * 1024 * 1024)
            throw new Win32Exception((int)result, "Listener table sizing failed.");
        for (int attempt = 0; attempt < 3; attempt++)
        {
            IntPtr buffer = Marshal.AllocHGlobal(size);
            int actual = size;
            result = tcp
                ? GetExtendedTcpTable(buffer, ref actual, false, family, TcpOwnerPidListener, 0)
                : GetExtendedUdpTable(buffer, ref actual, false, family, UdpOwnerPid, 0);
            if (result == 0 && actual >= sizeof(int) && actual <= size) { length = actual; return buffer; }
            Marshal.FreeHGlobal(buffer);
            if (result != ErrorInsufficientBuffer || actual <= 0 || actual > 16 * 1024 * 1024)
                throw new Win32Exception((int)result, "Listener enumeration failed.");
            size = actual;
        }
        throw new Win32Exception(ErrorInsufficientBuffer, "Listener table changed repeatedly.");
    }

    private static void AddTable(List<Endpoint> endpoints, bool tcp, int family)
    {
        int length;
        IntPtr buffer = ReadTable(tcp, family, out length);
        try
        {
            int count = Marshal.ReadInt32(buffer);
            if (count < 0 || count > 100000) throw new InvalidDataException("Invalid listener count.");
            Type type = tcp
                ? (family == AfInet ? typeof(Tcp4Row) : typeof(Tcp6Row))
                : (family == AfInet ? typeof(Udp4Row) : typeof(Udp6Row));
            int rowSize = Marshal.SizeOf(type);
            if (count > (length - sizeof(int)) / rowSize) throw new InvalidDataException("Invalid listener table size.");
            IntPtr row = IntPtr.Add(buffer, 4);
            for (int index = 0; index < count && endpoints.Count < MaxRows; index++, row = IntPtr.Add(row, rowSize))
            {
                if (tcp && family == AfInet)
                {
                    Tcp4Row value = (Tcp4Row)Marshal.PtrToStructure(row, type);
                    if (value.State == TcpListen) endpoints.Add(new Endpoint { Protocol = "TCP", Family = "IPV4", Address = new IPAddress(BitConverter.GetBytes(value.LocalAddress)).ToString(), Scope = 0, Port = Port(value.LocalPort), Pid = value.Pid });
                }
                else if (tcp)
                {
                    Tcp6Row value = (Tcp6Row)Marshal.PtrToStructure(row, type);
                    uint scope = unchecked((uint)IPAddress.NetworkToHostOrder((int)value.LocalScope));
                    if (value.State == TcpListen) endpoints.Add(new Endpoint { Protocol = "TCP", Family = "IPV6", Address = new IPAddress(value.LocalAddress, scope).ToString(), Scope = scope, Port = Port(value.LocalPort), Pid = value.Pid });
                }
                else if (family == AfInet)
                {
                    Udp4Row value = (Udp4Row)Marshal.PtrToStructure(row, type);
                    endpoints.Add(new Endpoint { Protocol = "UDP", Family = "IPV4", Address = new IPAddress(BitConverter.GetBytes(value.LocalAddress)).ToString(), Scope = 0, Port = Port(value.LocalPort), Pid = value.Pid });
                }
                else
                {
                    Udp6Row value = (Udp6Row)Marshal.PtrToStructure(row, type);
                    uint scope = unchecked((uint)IPAddress.NetworkToHostOrder((int)value.LocalScope));
                    endpoints.Add(new Endpoint { Protocol = "UDP", Family = "IPV6", Address = new IPAddress(value.LocalAddress, scope).ToString(), Scope = scope, Port = Port(value.LocalPort), Pid = value.Pid });
                }
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static List<Endpoint> Enumerate()
    {
        var endpoints = new List<Endpoint>();
        AddTable(endpoints, true, AfInet);
        AddTable(endpoints, true, AfInet6);
        AddTable(endpoints, false, AfInet);
        AddTable(endpoints, false, AfInet6);
        return endpoints;
    }

    private static ulong CreationValue(FileTime time)
    {
        return ((ulong)time.High << 32) | time.Low;
    }

    private static string Argument(IntPtr argv, int index)
    {
        return Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, index * IntPtr.Size));
    }

    private static void InspectDevelopmentServer(SafeFileHandle process, Identity identity)
    {
        IntPtr buffer = Marshal.AllocHGlobal(MaxCommandLineBytes);
        try
        {
            int returned;
            if (NtQueryInformationProcess(process, ProcessCommandLineInformation, buffer, MaxCommandLineBytes, out returned) != 0 ||
                returned < Marshal.SizeOf(typeof(UnicodeString)) || returned > MaxCommandLineBytes) return;
            UnicodeString value = (UnicodeString)Marshal.PtrToStructure(buffer, typeof(UnicodeString));
            long offset = value.Buffer.ToInt64() - buffer.ToInt64();
            if (offset < Marshal.SizeOf(typeof(UnicodeString)) || offset > returned ||
                value.Length == 0 || value.Length % 2 != 0 || value.Length > returned - offset) return;
            string command = Marshal.PtrToStringUni(value.Buffer, value.Length / 2);
            if (command.IndexOf((char)0) >= 0) return;
            int count;
            IntPtr argv = CommandLineToArgvW(command, out count);
            if (argv == IntPtr.Zero) return;
            try
            {
                // Isolated Python loads the standard-library module without project or PYTHONPATH shadowing.
                // This grammar deliberately excludes all other flags, including TLS and CGI options.
                if (count != 7 || Argument(argv, 1) != "-I" || Argument(argv, 2) != "-m" ||
                    Argument(argv, 3) != "http.server" || Argument(argv, 5) != "--bind") return;
                int port;
                if (!int.TryParse(Argument(argv, 4), NumberStyles.None, CultureInfo.InvariantCulture, out port) ||
                    port < 1 || port > 65535) return;
                string address = Argument(argv, 6);
                if (address != "127.0.0.1" && address != "::1" && address != "0.0.0.0" && address != "::") return;
                identity.HttpPort = port;
                identity.HttpBind = address;
            }
            finally { LocalFree(argv); }
        }
        finally
        {
            // The native buffer may contain unrelated secret-bearing arguments.
            Marshal.Copy(new byte[MaxCommandLineBytes], 0, buffer, MaxCommandLineBytes);
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static string LocalHttpHost(Endpoint endpoint, Identity identity)
    {
        if (endpoint.Protocol != "TCP" || endpoint.Port != identity.HttpPort ||
            endpoint.Address != identity.HttpBind || endpoint.Scope != 0) return "";
        return endpoint.Family == "IPV6" ? "[::1]" : "127.0.0.1";
    }

    private static Identity Inspect(uint pid, ref int developmentBudget)
    {
        var identity = new Identity();
        if (pid == 0) return identity;
        using (SafeFileHandle process = OpenProcess(ProcessQueryLimitedInformation | Synchronize, false, pid))
        {
            if (process.IsInvalid) return identity;
            FileTime creation, exit, kernel, user;
            if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) return identity;
            identity.Creation = CreationValue(creation).ToString(CultureInfo.InvariantCulture);
            var path = new StringBuilder(32768);
            int length = path.Capacity;
            if (QueryFullProcessImageNameW(process, 0, path, ref length))
            {
                identity.Path = path.ToString();
                identity.Name = Path.GetFileName(identity.Path);
            }
            uint session;
            if (ProcessIdToSessionId(pid, out session)) identity.Session = session.ToString(CultureInfo.InvariantCulture);
            if (WaitForSingleObject(process, 0) != WaitTimeout) return new Identity();
            identity.Status = identity.Name.Length > 0 && identity.Session.Length > 0
                ? (EligibleBoundary(process) ? "VERIFIED" : "RESTRICTED") : "PARTIAL";
            if (identity.Status == "VERIFIED" && developmentBudget > 0 &&
                (identity.Name.Equals("python.exe", StringComparison.OrdinalIgnoreCase) ||
                 identity.Name.Equals("python3.exe", StringComparison.OrdinalIgnoreCase)))
            {
                developmentBudget--;
                InspectDevelopmentServer(process, identity);
                if (WaitForSingleObject(process, 0) != WaitTimeout) return new Identity();
            }
            return identity;
        }
    }

    private static int Inventory()
    {
        long sampledBy = DateTime.UtcNow.ToFileTimeUtc();
        List<Endpoint> endpoints = Enumerate();
        var identities = new Dictionary<uint, Identity>();
        int developmentBudget = MaxDevelopmentInspections;
        Console.WriteLine("V 2");
        foreach (Endpoint endpoint in endpoints)
        {
            Identity identity;
            if (!identities.TryGetValue(endpoint.Pid, out identity))
            {
                identity = Inspect(endpoint.Pid, ref developmentBudget);
                ulong created;
                if (ulong.TryParse(identity.Creation, out created) && created >= (ulong)sampledBy) identity = new Identity();
                identities.Add(endpoint.Pid, identity);
            }
            string separator = "\u001f";
            Record("L", string.Join(separator, new[] {
                endpoint.Protocol, endpoint.Family, endpoint.Address,
                endpoint.Scope.ToString(CultureInfo.InvariantCulture), endpoint.Port.ToString(CultureInfo.InvariantCulture),
                endpoint.Pid.ToString(CultureInfo.InvariantCulture), identity.Name, identity.Path,
                identity.Creation, identity.Session, identity.Status, LocalHttpHost(endpoint, identity)
            }));
        }
        Console.WriteLine("E " + endpoints.Count.ToString(CultureInfo.InvariantCulture) + " " + (endpoints.Count >= MaxRows ? "1" : "0"));
        return 0;
    }

    private static bool Same(Endpoint endpoint, string protocol, string family, string address, uint scope, int port, uint pid)
    {
        IPAddress left, right;
        bool addressEqual = IPAddress.TryParse(endpoint.Address, out left) && IPAddress.TryParse(address, out right) && left.Equals(right);
        return endpoint.Protocol == protocol && endpoint.Family == family && addressEqual && endpoint.Scope == scope && endpoint.Port == port && endpoint.Pid == pid;
    }

    private static int Terminate(string[] arguments)
    {
        if (arguments.Length != 10) { Console.WriteLine("X INVALID_ARGUMENTS"); return 2; }
        uint pid, scope; int port;
        if (!uint.TryParse(arguments[1], NumberStyles.None, CultureInfo.InvariantCulture, out pid) || pid <= 4 ||
            !uint.TryParse(arguments[5], NumberStyles.None, CultureInfo.InvariantCulture, out scope) ||
            !int.TryParse(arguments[6], NumberStyles.None, CultureInfo.InvariantCulture, out port) || port < 1 || port > 65535 ||
            (arguments[3] != "IPV4" && arguments[3] != "IPV6") || (arguments[2] != "TCP" && arguments[2] != "UDP"))
        { Console.WriteLine("X INVALID_ARGUMENTS"); return 2; }
        IPAddress parsedAddress;
        if (!IPAddress.TryParse(arguments[4], out parsedAddress)) { Console.WriteLine("X INVALID_ARGUMENTS"); return 2; }
        string creation = arguments[7];
        int daemonPort, webPort;
        if (!int.TryParse(arguments[8], out daemonPort) || !int.TryParse(arguments[9], out webPort))
        { Console.WriteLine("X INVALID_ARGUMENTS"); return 2; }
        using (SafeFileHandle process = OpenProcess(ProcessQueryLimitedInformation | ProcessTerminate | Synchronize, false, pid))
        {
            if (process.IsInvalid) { Console.WriteLine("X PROCESS_UNAVAILABLE"); return 3; }
            uint exitCode;
            if (!GetExitCodeProcess(process, out exitCode) || exitCode != StillActive) { Console.WriteLine("X PROCESS_CHANGED"); return 4; }
            FileTime actual, exit, kernel, user;
            if (!GetProcessTimes(process, out actual, out exit, out kernel, out user) || CreationValue(actual).ToString(CultureInfo.InvariantCulture) != creation)
            { Console.WriteLine("X PROCESS_CHANGED"); return 4; }
            bool found = false;
            List<Endpoint> endpoints = Enumerate();
            if (endpoints.Count >= MaxRows || !EligibleBoundary(process))
            { Console.WriteLine("X TERMINATION_DENIED"); return 6; }
            foreach (Endpoint endpoint in endpoints)
            {
                if (endpoint.Pid == pid && (endpoint.Port == daemonPort || endpoint.Port == webPort))
                { Console.WriteLine("X TERMINATION_DENIED"); return 6; }
                if (Same(endpoint, arguments[2], arguments[3], arguments[4], scope, port, pid)) found = true;
            }
            if (WaitForSingleObject(process, 0) != WaitTimeout)
            { Console.WriteLine("X PROCESS_CHANGED"); return 4; }
            if (!found) { Console.WriteLine("X LISTENER_CHANGED"); return 5; }
            if (!TerminateProcess(process, 1)) { Console.WriteLine("X TERMINATION_DENIED"); return 6; }
            uint wait = WaitForSingleObject(process, 1500);
            if (wait == WaitTimeout) { Console.WriteLine("X TERMINATION_TIMEOUT"); return 7; }
            if (wait != WaitObject0) { Console.WriteLine("X TERMINATION_UNVERIFIED"); return 8; }
            Console.WriteLine("T VERIFIED");
            return 0;
        }
    }

    public static int Main(string[] arguments)
    {
        try
        {
            if (arguments.Length == 0 || (arguments.Length == 1 && arguments[0] == "inventory")) return Inventory();
            if (arguments[0] == "terminate") return Terminate(arguments);
            Console.WriteLine("X INVALID_ARGUMENTS");
            return 2;
        }
        catch (Exception exception)
        {
            var win32 = exception as Win32Exception;
            Console.WriteLine("X ENUMERATION_FAILED" + (win32 == null ? "" : "_" + win32.NativeErrorCode.ToString(CultureInfo.InvariantCulture)));
            return 1;
        }
    }
}
