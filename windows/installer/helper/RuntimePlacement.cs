using System.Runtime.InteropServices;

namespace DevStation.Launcher;

internal sealed class RuntimePlacementFailure(int nativeError) : Exception
{
    internal int NativeError { get; } = nativeError;
}

internal static class RuntimePlacement
{
    private const uint MoveWriteThrough = 8;

    // No replace/copy flags, no ACL changes and no retry of collisions or missing paths.
    // Antivirus/indexing or a briefly held Windows handle can deny a directory rename.
    // Preserve the verified placement journal and report the real Windows error if busy persists.
    internal static Task MoveAsync(string source, string destination, CancellationToken stop) =>
        MoveWithRetryAsync(() =>
        {
            if (MoveFileEx(source, destination, MoveWriteThrough)) return 0;
            int error = Marshal.GetLastWin32Error();
            return error == 0 ? 31 : error; // Unknown Win32 failure must never become success.
        }, stop);

    internal static async Task MoveWithRetryAsync(Func<int> move, CancellationToken stop)
    {
        for (int attempt = 0; ; attempt++)
        {
            stop.ThrowIfCancellationRequested();
            int error = move();
            if (error == 0) return;
            if (error is not (5 or 32 or 33) || attempt >= 5)
                throw new RuntimePlacementFailure(error);
            // Bounded 3.1s total delay; persistent access denial fails closed.
            await Task.Delay(100 << attempt, stop);
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool MoveFileEx(string existing, string destination, uint flags);
}
