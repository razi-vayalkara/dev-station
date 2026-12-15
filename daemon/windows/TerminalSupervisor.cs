using System;
using System.ComponentModel;
using System.Collections.Concurrent;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// Single-use ConPTY owner. Stdout is a bounded line protocol; terminal bytes are base64 records.
internal static class TerminalSupervisor
{
    private const uint KillOnJobClose = 0x2000;
    private const uint ExtendedStartupInfoPresent = 0x80000;
    private const uint CreateUnicodeEnvironment = 0x400;
    private const int JobObjectBasicAccountingInformation = 1;
    private const int JobObjectExtendedLimitInformation = 9;
    private static readonly IntPtr PseudoConsoleAttribute = new IntPtr(0x20016);
    private static readonly IntPtr JobListAttribute = new IntPtr(0x2000D);
    private static readonly object OutputLock = new object();
    private static readonly object ConsoleLock = new object();
    private static volatile bool stop;
    private static SafeFileHandle protocolOutput;
    private static SafeFileHandle protocolInput;
    private static int pendingInputBytes;
    private static int pendingInputFrames;

    [StructLayout(LayoutKind.Sequential)] private struct Coord { public short X, Y; }
    [StructLayout(LayoutKind.Sequential)] private struct Security { public int Size; public IntPtr Descriptor; public int Inherit; }
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimits { public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinWorkingSet, MaxWorkingSet; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimits { public BasicLimits Basic; public ulong ReadOperations, WriteOperations, OtherOperations; public ulong ReadBytes, WriteBytes, OtherBytes; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory; }
    [StructLayout(LayoutKind.Sequential)] private struct Accounting { public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime; public uint Faults, Total, Active, Terminated; }
    [StructLayout(LayoutKind.Sequential)] private struct Startup { public int Size; public IntPtr Reserved, Desktop, Title; public uint X, Y, Width, Height, Columns, Rows, Fill, Flags; public ushort ShowWindow, ReservedSize; public IntPtr ReservedData, Input, Output, Error, Attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public IntPtr Process, Thread; public uint Pid, Tid; }

    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] private static extern SafeFileHandle CreateJobObjectW(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool QueryInformationJobObject(SafeFileHandle job, int type, out Accounting accounting, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr key, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, ref Security attributes, int size);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool WriteFile(SafeFileHandle handle, byte[] buffer, int count, out int written, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool ReadFile(SafeFileHandle handle, byte[] buffer, int count, out int read, IntPtr overlapped);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError=true)] private static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool SetStdHandle(int kind, IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out SafeFileHandle target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern int CreatePseudoConsole(Coord size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr console);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern int ResizePseudoConsole(IntPtr console, Coord size);
    [DllImport("kernel32.dll")] private static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern uint WaitForSingleObject(SafeFileHandle handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool member);

    private static void Check(bool success) { if (!success) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    private static void CheckHResult(int result) { if (result < 0) Marshal.ThrowExceptionForHR(result); }
    private static string Number(uint value) { return value.ToString(CultureInfo.InvariantCulture); }
    private static string Quote(string argument) { return "\"" + Regex.Replace(argument, "(\\\\*)(\"|\\z)", m => m.Groups[1].Value + m.Groups[1].Value + (m.Groups[2].Value.Length == 0 ? "" : "\\\"")) + "\""; }
    private static void Send(string record) { lock (OutputLock) { var data = Encoding.ASCII.GetBytes(record + "\r\n"); int written; if (protocolOutput == null || protocolOutput.IsInvalid || !WriteFile(protocolOutput, data, data.Length, out written, IntPtr.Zero) || written != data.Length) throw new IOException("The terminal ownership protocol closed."); } }

    private static ProcessInfo Launch(string executable, string directory, string[] arguments, SafeFileHandle job, IntPtr console)
    {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        if (size == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr list = Marshal.AllocHGlobal(size);
        IntPtr values = Marshal.AllocHGlobal(IntPtr.Size);
        bool initialized = false;
        try {
            Check(InitializeProcThreadAttributeList(list, 2, 0, ref size)); initialized = true;
            Marshal.WriteIntPtr(values, 0, job.DangerousGetHandle());
            // PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE uniquely takes HPCON itself as
            // lpValue, not a pointer to a handle slot.
            Check(UpdateProcThreadAttribute(list, 0, PseudoConsoleAttribute, console, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            Check(UpdateProcThreadAttribute(list, 0, JobListAttribute, values, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            var startup = new Startup { Size = Marshal.SizeOf(typeof(Startup)), Attributes = list };
            var command = new StringBuilder(Quote(executable) + (arguments.Length == 0 ? "" : " " + string.Join(" ", Array.ConvertAll(arguments, Quote))));
            ProcessInfo info;
            Check(CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, false, ExtendedStartupInfoPresent | CreateUnicodeEnvironment, IntPtr.Zero, directory, ref startup, out info));
            return info;
        } finally {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(values); Marshal.FreeHGlobal(list);
        }
    }

    private static Thread Relay(SafeFileHandle output)
    {
        var thread = new Thread(() => {
            try { using (var stream = new FileStream(output, FileAccess.Read)) { var bytes = new byte[8192]; int length; while ((length = stream.Read(bytes, 0, bytes.Length)) != 0) Send("O " + Convert.ToBase64String(bytes, 0, length)); } }
            catch (IOException) { }
        });
        thread.IsBackground = true; thread.Start(); return thread;
    }

    private static void Control(SafeFileHandle input, IntPtr console)
    {
        // Account for commands waiting in the helper as well as the write
        // currently blocked in ConPTY. Node keeps the same bytes reserved until A.
        // Node can have one resize in flight in addition to its 64 input frames.
        var commands = new BlockingCollection<string>(65);
        var worker = new Thread(() => {
            try {
                foreach (string line in commands.GetConsumingEnumerable()) {
                    if (line.StartsWith("I ")) {
                        byte[] data = Convert.FromBase64String(line.Substring(2));
                        if (data.Length > 65536) throw new IOException("Input frame exceeds limit.");
                        int written;
                        Check(WriteFile(input, data, data.Length, out written, IntPtr.Zero) && written == data.Length);
                        Interlocked.Add(ref pendingInputBytes, -data.Length);
                        Interlocked.Decrement(ref pendingInputFrames);
                        // The daemon can send more input as soon as it receives A.
                        Send("A " + Number((uint)data.Length));
                    } else {
                        var match = Regex.Match(line, "^Z ([1-9][0-9]{0,3}) ([1-9][0-9]{0,3})$");
                        short columns, rows;
                        if (!match.Success || !short.TryParse(match.Groups[1].Value, out columns) ||
                            !short.TryParse(match.Groups[2].Value, out rows) || columns > 500 || rows > 200)
                            throw new IOException("Invalid terminal dimensions.");
                        uint size = 0;
                        lock (ConsoleLock) {
                            if (!stop && ResizePseudoConsole(console, new Coord { X = columns, Y = rows }) >= 0)
                                size = (uint)(columns * 256 + rows);
                        }
                        Send("Z " + Number(size));
                    }
                }
            } catch { stop = true; }
        });
        worker.IsBackground = true; worker.Start();
        var thread = new Thread(() => {
            try {
                var buffer = new StringBuilder();
                var nextByte = new byte[1]; int count;
                while (ReadFile(protocolInput, nextByte, 1, out count, IntPtr.Zero) && count == 1) {
                    int next = nextByte[0];
                    if (next == '\n') {
                        string line = buffer.ToString().TrimEnd('\r'); buffer.Clear();
                        if (line == "S") break;
                        if (line.StartsWith("I ")) {
                            int encoded = line.Length - 2;
                            if (encoded < 4 || encoded > 87384 || (encoded & 3) != 0) break;
                            int padding = line.EndsWith("==") ? 2 : line.EndsWith("=") ? 1 : 0;
                            int bytes = encoded / 4 * 3 - padding;
                            if (bytes < 1 || bytes > 65536 ||
                                Volatile.Read(ref pendingInputFrames) >= 64 ||
                                bytes > 131072 - Volatile.Read(ref pendingInputBytes)) break;
                            // This reader is the only producer; the worker only
                            // decrements, so these reservations cannot overshoot.
                            Interlocked.Increment(ref pendingInputFrames);
                            Interlocked.Add(ref pendingInputBytes, bytes);
                            if (!commands.TryAdd(line)) {
                                Interlocked.Add(ref pendingInputBytes, -bytes);
                                Interlocked.Decrement(ref pendingInputFrames);
                                break;
                            }
                        } else if (!commands.TryAdd(line)) break;
                    } else if (buffer.Length < 90000) buffer.Append((char)next);
                    else break;
                }
            } catch (IOException) { }
            // EOF means the daemon disappeared; the main ownership loop performs
            // a verified job termination instead of abandoning the job handle.
            stop = true;
            commands.CompleteAdding();
            // Even a wedged ConPTY or output sink cannot keep the sole job handle alive.
            Thread.Sleep(1500);
            Environment.Exit(2);
        });
        thread.IsBackground = true; thread.Start();
    }

    public static int Main(string[] arguments)
    {
        bool launched = false; IntPtr console = IntPtr.Zero;
        try {
            if (arguments.Length != 5) return 1;
            short columns, rows;
            if (!short.TryParse(arguments[2], out columns) || !short.TryParse(arguments[3], out rows) || columns < 1 || columns > 500 || rows < 1 || rows > 200) return 1;
            var shellArguments = Encoding.UTF8.GetString(Convert.FromBase64String(arguments[4])).Split(new[] {'\0'}, StringSplitOptions.RemoveEmptyEntries);
            using (var job = CreateJobObjectW(IntPtr.Zero, null)) {
                Check(!job.IsInvalid);
                var limits = new ExtendedLimits(); limits.Basic.Flags = KillOnJobClose;
                Check(SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))));
                var security = new Security { Size = Marshal.SizeOf(typeof(Security)), Inherit = 1 };
                IntPtr current = GetCurrentProcess();
                Check(DuplicateHandle(current, GetStdHandle(-11), current, out protocolOutput, 0, false, 2));
                Check(DuplicateHandle(current, GetStdHandle(-10), current, out protocolInput, 0, false, 2));
                // A console client launched from a GUI-style host has no parent
                // standard streams to inherit; ConPTY installs its own handles.
                Check(SetStdHandle(-11, IntPtr.Zero));
                Check(SetStdHandle(-10, IntPtr.Zero));
                Check(SetStdHandle(-12, IntPtr.Zero));
                // The detached Node launch creates a process group with Ctrl+C
                // disabled by default. Clear that inherited bit before spawning PowerShell.
                Check(SetConsoleCtrlHandler(IntPtr.Zero, false));
                SafeFileHandle inputRead, inputWrite, outputRead, outputWrite;
                Check(CreatePipe(out inputRead, out inputWrite, ref security, 0));
                Check(CreatePipe(out outputRead, out outputWrite, ref security, 0));
                using (inputRead) using (inputWrite) using (outputRead) using (outputWrite) {
                    Check(SetHandleInformation(inputWrite, 1, 0)); Check(SetHandleInformation(outputRead, 1, 0));
                    CheckHResult(CreatePseudoConsole(new Coord { X = columns, Y = rows }, inputRead, outputWrite, 0, out console));
                    var info = Launch(arguments[0], arguments[1], shellArguments, job, console); launched = true;
                    inputRead.Dispose(); outputWrite.Dispose();
                    using (var root = new SafeFileHandle(info.Process, true)) using (var rootThread = new SafeFileHandle(info.Thread, true)) {
                        bool member; Check(IsProcessInJob(root, job, out member)); if (!member) throw new InvalidOperationException("The terminal root did not join its job.");
                        Send("S " + Number(info.Pid)); Control(inputWrite, console); var relay = Relay(outputRead);
                        uint rootCode = 1; bool rootExited = false; bool terminating = false;
                        while (true) {
                            if (!rootExited && WaitForSingleObject(root, 0) == 0) { Check(GetExitCodeProcess(root, out rootCode)); rootExited = true; Send("R " + Number(rootCode)); stop = true; }
                            if (stop && !terminating) { Check(TerminateJobObject(job, rootExited ? rootCode : 1)); terminating = true; }
                            Accounting accounting; Check(QueryInformationJobObject(job, JobObjectBasicAccountingInformation, out accounting, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
                            if (accounting.Active == 0 && (rootExited || terminating)) break;
                            Thread.Sleep(20);
                        }
                        lock (ConsoleLock) { ClosePseudoConsole(console); console = IntPtr.Zero; }
                        inputRead.Dispose(); outputWrite.Dispose();
                        relay.Join(1000); Send("E " + Number(rootCode));
                    }
                }
            }
            return 0;
        } catch (Exception exception) {
            var error = exception as Win32Exception; Send((launched ? "U " : "F ") + Number(error == null ? 0 : (uint)error.NativeErrorCode)); return 1;
        } finally {
            if (console != IntPtr.Zero) ClosePseudoConsole(console);
            if (protocolOutput != null) protocolOutput.Dispose();
            if (protocolInput != null) protocolInput.Dispose();
        }
    }
}
