using System.ComponentModel;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;

namespace DevStation.Launcher;

internal static class TcpOwnership
{
    private const int IPv4 = 2, IPv6 = 23;
    private const int Loopback = 0x0100007f;
    internal readonly record struct Row(int State, int Local, int LocalPort, int Remote, int RemotePort, int Pid);

    internal static bool PortOccupied(int port) =>
        Read(IPv4, 3).Any(row => row.LocalPort == port && (row.Local is Loopback or 0)) ||
        Read(IPv6, 3).Any(row => row.LocalPort == port && row.Local == 0);

    internal static int Owner(int localPort, int remotePort)
        => Owner(Read(IPv4, 5), localPort, remotePort);

    internal static int PeerOwner(int serverPort, int peerPort, int serverPid)
        => PeerOwner(Read(IPv4, 5), serverPort, peerPort, serverPid);

    internal static int PeerOwner(IReadOnlyList<Row> rows, int serverPort, int peerPort, int serverPid)
        => serverPid > 0 && Owner(rows, serverPort, peerPort) == serverPid
            ? Owner(rows, peerPort, serverPort)
            : 0;

    private static int Owner(IReadOnlyList<Row> rows, int localPort, int remotePort)
    {
        int found = 0;
        foreach (var row in rows)
        {
            if (row.State != 5 || row.Local != Loopback || row.Remote != Loopback ||
                row.LocalPort != localPort || row.RemotePort != remotePort) continue;
            if (found != 0 || row.Pid <= 0) return 0;
            found = row.Pid;
        }
        return found;
    }

    internal static HttpClient Client(OwnedProcess process, int port, int maxBytes = 2 * 1024 * 1024)
    {
        var handler = new SocketsHttpHandler
        {
            UseProxy = false, UseCookies = false, AllowAutoRedirect = false,
            ConnectCallback = async (_, cancellationToken) =>
            {
                var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
                try
                {
                    await socket.ConnectAsync(IPAddress.Loopback, port, cancellationToken);
                    int clientPort = ((IPEndPoint)socket.LocalEndPoint!).Port;
                    if (process.Exited || Owner(port, clientPort) != process.Pid || process.Exited)
                        throw new UnauthorizedAccessException("Listener peer identity could not be verified.");
                    return new NetworkStream(socket, ownsSocket: true);
                }
                catch
                {
                    socket.Dispose();
                    throw;
                }
            }
        };
        return new HttpClient(handler)
        {
            BaseAddress = new Uri($"http://127.0.0.1:{port}/"),
            Timeout = TimeSpan.FromSeconds(5),
            MaxResponseContentBufferSize = maxBytes
        };
    }

    private static List<Row> Read(int family, int kind)
    {
        int size = 0;
        _ = GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, kind, 0);
        for (int attempt = 0; attempt < 3; attempt++)
        {
            if (size is < 4 or > 16 * 1024 * 1024) throw new IOException("Invalid TCP table size.");
            int capacity = size;
            IntPtr table = Marshal.AllocHGlobal(capacity);
            try
            {
                uint result = GetExtendedTcpTable(table, ref size, false, family, kind, 0);
                if (result == 122) continue;
                if (result != 0) throw new Win32Exception((int)result);
                int count = Marshal.ReadInt32(table);
                int rowSize = family == IPv4 ? 24 : 56;
                if (count < 0 || count > (capacity - 4) / rowSize) throw new IOException("Invalid TCP table.");
                var rows = new List<Row>(count);
                for (int index = 0; index < count; index++)
                {
                    var row = IntPtr.Add(table, 4 + index * rowSize);
                    if (family == IPv4)
                    {
                        rows.Add(new Row(Marshal.ReadInt32(row), Marshal.ReadInt32(row, 4), ReadPort(row, 8),
                            Marshal.ReadInt32(row, 12), ReadPort(row, 16), Marshal.ReadInt32(row, 20)));
                    }
                    else
                    {
                        bool wildcard = Marshal.ReadInt64(row) == 0 && Marshal.ReadInt64(row, 8) == 0;
                        rows.Add(new Row(Marshal.ReadInt32(row, 48), wildcard ? 0 : 1, ReadPort(row, 20),
                            0, 0, Marshal.ReadInt32(row, 52)));
                    }
                }
                return rows;
            }
            finally
            {
                Marshal.FreeHGlobal(table);
            }
        }
        throw new IOException("TCP ownership changed during verification.");
    }

    private static int ReadPort(IntPtr row, int offset) =>
        (Marshal.ReadByte(row, offset) << 8) | Marshal.ReadByte(row, offset + 1);

    [DllImport("iphlpapi.dll")]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sorted, int family, int kind, uint reserved);
}
