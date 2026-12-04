using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class JobOwner
{
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long PerProcess, PerJob;
        public uint Flags;
        public IntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public IntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Limits
    {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public IntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort ShowWindow, ReservedLength;
        public IntPtr ReservedData, Input, Output, Error, Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint Pid, Tid;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref Limits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute,
        IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory,
        ref Startup startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool member);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(SafeFileHandle thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(SafeFileHandle process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeFileHandle process, uint milliseconds);

    private static void Check(bool ok)
    {
        if (!ok) throw new Win32Exception();
    }

    // Fixture arguments are absolute file paths and a short mode with no quotes or trailing slashes.
    private static string Quote(string value)
    {
        if (value.Contains("\"") || value.EndsWith("\\")) throw new ArgumentException("Unsupported fixture argument");
        return "\"" + value + "\"";
    }

    public static int Main(string[] args)
    {
        try
        {
            string directory = args[0];
            using (var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero))
            {
                Check(!job.IsInvalid);
                var limits = new Limits();
                limits.Basic.Flags = 0x2000;
                Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))));

                IntPtr size = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
                IntPtr list = Marshal.AllocHGlobal(size);
                IntPtr value = Marshal.AllocHGlobal(IntPtr.Size);
                bool initialized = false;
                try
                {
                    Check(InitializeProcThreadAttributeList(list, 1, 0, ref size));
                    initialized = true;
                    Marshal.WriteIntPtr(value, job.DangerousGetHandle());
                    Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000D), value, new IntPtr(IntPtr.Size),
                        IntPtr.Zero, IntPtr.Zero));
                    var startup = new Startup { Size = Marshal.SizeOf(typeof(Startup)), Attributes = list };
                    var command = new StringBuilder(string.Join(" ", Array.ConvertAll(args, Quote), 2, args.Length - 2));
                    ProcessInfo info;
                    // The child enters the job atomically and cannot execute before the membership assertion.
                    Check(CreateProcessW(args[2], command, IntPtr.Zero, IntPtr.Zero, false, 0x08080004,
                        IntPtr.Zero, directory, ref startup, out info));
                    using (var process = new SafeFileHandle(info.Process, true))
                    using (var thread = new SafeFileHandle(info.Thread, true))
                    {
                        bool member;
                        Check(IsProcessInJob(process, job, out member));
                        if (!member) throw new InvalidOperationException("Suspended process was outside the job.");
                        File.WriteAllText(Path.Combine(directory, args[1] + ".pid"), info.Pid.ToString());
                        if (args[1] == "suspended")
                        {
                            Thread.Sleep(30000);
                            return 0;
                        }
                        Check(ResumeThread(thread) == 1);
                        if (args[1] == "inner")
                        {
                            string inventory = Path.Combine(directory, "inventory.txt");
                            for (int retry = 0; !File.Exists(inventory) && retry < 250; retry++) Thread.Sleep(40);
                            foreach (var element in File.ReadAllLines(inventory))
                            {
                                int pid = int.Parse(element);
                                using (var descendant = OpenProcess(0x1000, false, pid))
                                {
                                    Check(!descendant.IsInvalid && IsProcessInJob(descendant, job, out member));
                                    if (!member) throw new InvalidOperationException("Descendant was outside the launcher job.");
                                }
                            }
                            File.WriteAllText(Path.Combine(directory, "members.ok"), "verified");
                        }
                        else if (args[1] == "outer")
                        {
                            string crash = Path.Combine(directory, "crash-inner");
                            for (int retry = 0; !File.Exists(crash) && retry < 400; retry++) Thread.Sleep(40);
                            if (!File.Exists(crash)) throw new TimeoutException("No crash signal received.");
                            Check(TerminateProcess(process, 99));
                            if (WaitForSingleObject(process, 5000) != 0) throw new TimeoutException("Controller did not exit.");
                            File.WriteAllText(Path.Combine(directory, "crash.ok"), "verified");
                        }
                        Thread.Sleep(30000);
                    }
                }
                finally
                {
                    if (initialized) DeleteProcThreadAttributeList(list);
                    Marshal.FreeHGlobal(value);
                    Marshal.FreeHGlobal(list);
                }
            }
            return 0;
        }
        catch (Exception error)
        {
            File.WriteAllText(Path.Combine(args[0], args[1] + ".error"), error.ToString());
            return 1;
        }
    }
}
