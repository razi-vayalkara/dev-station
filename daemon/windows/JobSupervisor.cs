using System;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// A single-use supervisor. Its stdout belongs to the protocol, never to the service.
internal static class JobSupervisor
{
    private const uint KillOnJobClose = 0x2000;
    private const uint ExtendedStartupInfoPresent = 0x80000;
    private const uint CreateNoWindow = 0x08000000;
    private const uint StartfUseStdHandles = 0x100;
    private const int JobObjectBasicAccountingInformation = 1;
    private const int JobObjectExtendedLimitInformation = 9;
    private static readonly IntPtr HandleList = new IntPtr(0x20002);
    private static readonly IntPtr JobList = new IntPtr(0x2000D);
    private static readonly object OutputLock = new object();
    private static volatile bool stop;

    [StructLayout(LayoutKind.Sequential)]
    private struct Security
    {
        public int Size;
        public IntPtr Descriptor;
        public int Inherit;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations;
        public ulong ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint Faults, Total, Active, Terminated;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error, Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint Pid, Tid;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateJobObjectW(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(SafeFileHandle job, int type, out Accounting accounting, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr key, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, ref Security attributes, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, ref Security attributes, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeFileHandle handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool member);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(SafeFileHandle process, out ulong creation, out ulong exit, out ulong kernel, out ulong user);

    private static void Check(bool success)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    // Inverse of Windows CRT argument parsing. No command shell parses this buffer.
    private static string Quote(string argument)
    {
        return "\"" + Regex.Replace(argument, "(\\\\*)(\"|\\z)", match =>
            match.Groups[1].Value + match.Groups[1].Value +
            (match.Groups[2].Value.Length == 0 ? "" : "\\\"")) + "\"";
    }

    private static void Send(string record)
    {
        lock (OutputLock) Console.WriteLine(record);
    }

    private static string Number(uint value)
    {
        return value.ToString(CultureInfo.InvariantCulture);
    }

    private static Thread Relay(SafeFileHandle handle, string channel)
    {
        var thread = new Thread(() =>
        {
            try
            {
                using (var stream = new FileStream(handle, FileAccess.Read))
                {
                    var bytes = new byte[3072];
                    int length;
                    while ((length = stream.Read(bytes, 0, bytes.Length)) != 0)
                        Send(channel + " " + Convert.ToBase64String(bytes, 0, length));
                }
            }
            catch (IOException) { Environment.Exit(3); }
        });
        thread.IsBackground = true;
        thread.Start();
        return thread;
    }

    private static void Membership(SafeFileHandle job, string request, string pidText, string creationText)
    {
        uint pid;
        ulong expectedCreation;
        if (!Regex.IsMatch(request, "^[A-Za-z0-9-]{1,64}$") ||
            !uint.TryParse(pidText, NumberStyles.None, CultureInfo.InvariantCulture, out pid) || pid == 0 ||
            !ulong.TryParse(creationText, NumberStyles.None, CultureInfo.InvariantCulture, out expectedCreation))
            return;
        string result = "2";
        using (var process = OpenProcess(0x101000, false, pid))
        {
            if (!process.IsInvalid)
            {
                bool member;
                ulong creation, exit, kernel, user;
                if (GetProcessTimes(process, out creation, out exit, out kernel, out user) &&
                    (expectedCreation == 0 || creation == expectedCreation) &&
                    IsProcessInJob(process, job, out member) && WaitForSingleObject(process, 0) == 258)
                    result = member ? "1" : "0";
            }
        }
        Send("M " + Convert.ToBase64String(Encoding.UTF8.GetBytes(request + "|" + result)));
    }

    private static void WatchDaemon(SafeFileHandle job)
    {
        var thread = new Thread(() =>
        {
            try
            {
                var input = Console.OpenStandardInput();
                var line = new StringBuilder();
                int value;
                while ((value = input.ReadByte()) != -1)
                {
                    if (value == '\n')
                    {
                        string command = line.ToString().TrimEnd('\r');
                        line.Clear();
                        if (command == "S") stop = true;
                        else
                        {
                            string[] fields = command.Split(' ');
                            if (fields.Length == 4 && fields[0] == "Q") Membership(job, fields[1], fields[2], fields[3]);
                        }
                    }
                    else if (line.Length < 128) line.Append((char)value);
                    else line.Clear();
                }
            }
            catch (IOException) { }
            // The kernel closes this process's sole job handle, even if a relay is blocked.
            Environment.Exit(2);
        });
        thread.IsBackground = true;
        thread.Start();
    }

    private static ProcessInfo Launch(string[] arguments, SafeFileHandle job, SafeFileHandle input, SafeFileHandle output, SafeFileHandle error)
    {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        if (size == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr list = Marshal.AllocHGlobal(size);
        IntPtr values = Marshal.AllocHGlobal(4 * IntPtr.Size);
        bool initialized = false;
        try
        {
            Check(InitializeProcThreadAttributeList(list, 2, 0, ref size));
            initialized = true;
            Marshal.WriteIntPtr(values, 0, input.DangerousGetHandle());
            Marshal.WriteIntPtr(values, IntPtr.Size, output.DangerousGetHandle());
            Marshal.WriteIntPtr(values, 2 * IntPtr.Size, error.DangerousGetHandle());
            Marshal.WriteIntPtr(values, 3 * IntPtr.Size, job.DangerousGetHandle());
            Check(UpdateProcThreadAttribute(list, 0, HandleList, values, new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            Check(UpdateProcThreadAttribute(list, 0, JobList, IntPtr.Add(values, 3 * IntPtr.Size), new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            var startup = new Startup
            {
                Size = Marshal.SizeOf(typeof(Startup)), Flags = StartfUseStdHandles,
                Input = input.DangerousGetHandle(), Output = output.DangerousGetHandle(),
                Error = error.DangerousGetHandle(), Attributes = list
            };
            var command = new StringBuilder(string.Join(" ", Array.ConvertAll(arguments, Quote)));
            ProcessInfo info;
            Check(CreateProcessW(arguments[0], command, IntPtr.Zero, IntPtr.Zero, true,
                ExtendedStartupInfoPresent | CreateNoWindow, IntPtr.Zero, null, ref startup, out info));
            return info;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(values);
            Marshal.FreeHGlobal(list);
        }
    }

    private static void Monitor(SafeFileHandle job, SafeFileHandle root, Thread stdout, Thread stderr)
    {
        uint? rootCode = null;
        bool terminating = false;
        while (true)
        {
            if (stop && !terminating)
            {
                Check(TerminateJobObject(job, 1));
                terminating = true;
            }
            if (!rootCode.HasValue)
            {
                uint wait = WaitForSingleObject(root, 0);
                Check(wait == 0 || wait == 258);
                if (wait == 0)
                {
                    uint code;
                    Check(GetExitCodeProcess(root, out code));
                    rootCode = code;
                    Send("R " + Number(code));
                }
            }
            Accounting accounting;
            Check(QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                out accounting, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
            if (accounting.Active == 0 && rootCode.HasValue)
            {
                stdout.Join(250);
                stderr.Join(250);
                Send("E " + Number(rootCode.Value));
                return;
            }
            Thread.Sleep(20);
        }
    }

    public static int Main(string[] arguments)
    {
        bool launched = false;
        try
        {
            if (arguments.Length == 0) return 1;
            using (var job = CreateJobObjectW(IntPtr.Zero, null))
            {
                Check(!job.IsInvalid);
                var limits = new ExtendedLimits();
                limits.Basic.Flags = KillOnJobClose;
                Check(SetInformationJobObject(job, JobObjectExtendedLimitInformation,
                    ref limits, Marshal.SizeOf(typeof(ExtendedLimits))));
                WatchDaemon(job);
                var security = new Security { Size = Marshal.SizeOf(typeof(Security)), Inherit = 1 };
                using (var input = CreateFileW("NUL", 0x80000000, 3, ref security, 3, 0, IntPtr.Zero))
                {
                    Check(!input.IsInvalid);
                    SafeFileHandle outputRead, outputWrite;
                    Check(CreatePipe(out outputRead, out outputWrite, ref security, 0));
                    using (outputRead)
                    using (outputWrite)
                    {
                        SafeFileHandle errorRead, errorWrite;
                        Check(CreatePipe(out errorRead, out errorWrite, ref security, 0));
                        using (errorRead)
                        using (errorWrite)
                        {
                            Check(SetHandleInformation(outputRead, 1, 0));
                            Check(SetHandleInformation(errorRead, 1, 0));
                            var info = Launch(arguments, job, input, outputWrite, errorWrite);
                            launched = true;
                            using (var root = new SafeFileHandle(info.Process, true))
                            {
                                new SafeFileHandle(info.Thread, true).Dispose();
                                bool member;
                                Check(IsProcessInJob(root, job, out member));
                                if (!member) throw new InvalidOperationException("The root did not join its job.");
                                outputWrite.Dispose();
                                errorWrite.Dispose();
                                Send("S " + Number(info.Pid));
                                Monitor(job, root, Relay(outputRead, "O"), Relay(errorRead, "D"));
                            }
                        }
                    }
                }
            }
            return 0;
        }
        catch (Exception exception)
        {
            var error = exception as Win32Exception;
            Send((launched ? "U " : "F ") + Number(error == null ? 0 : (uint)error.NativeErrorCode));
            return 1;
        }
    }
}
