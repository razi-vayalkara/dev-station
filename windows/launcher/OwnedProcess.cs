using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace DevStation.Launcher;

internal sealed class OwnedProcess : IDisposable
{
    private readonly SafeFileHandle job;
    private readonly SafeFileHandle process;
    private readonly SafeFileHandle thread;
    private readonly AnonymousPipeServerStream bootstrap;
    private readonly AnonymousPipeServerStream? response;
    internal int Pid { get; }
    internal long CreationTime { get; }

    private OwnedProcess(SafeFileHandle job, ProcessInfo info, AnonymousPipeServerStream bootstrap, AnonymousPipeServerStream? response)
    {
        this.job = job;
        process = new SafeFileHandle(info.Process, true);
        thread = new SafeFileHandle(info.Thread, true);
        this.bootstrap = bootstrap;
        this.response = response;
        Pid = info.Pid;
        try
        {
            Check(GetProcessTimes(process, out var created, out _, out _, out _));
            CreationTime = created;
            Check(IsProcessInJob(process, job, out bool member) && member);
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    internal static OwnedProcess Create(string executable, IReadOnlyList<string> arguments, string directory,
        IReadOnlyDictionary<string, string> environment, bool redirectOutput = false)
    {
        var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        AnonymousPipeServerStream? bootstrap = null, response = null;
        IntPtr attributes = IntPtr.Zero, handles = IntPtr.Zero, environmentBlock = IntPtr.Zero;
        int environmentLength = 0;
        bool initialized = false;
        try
        {
            Check(!job.IsInvalid);
            var limits = new Limits { Basic = new BasicLimits { Flags = 0x2000 } };
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf<Limits>()));
            bootstrap = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
            if (redirectOutput) response = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
            var security = new Security { Size = Marshal.SizeOf<Security>(), Inherit = 1 };
            using var output = CreateFileW("NUL", 0x40000000, 3, ref security, 3, 0, IntPtr.Zero);
            Check(!output.IsInvalid);

            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            Check(size != IntPtr.Zero);
            attributes = Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(attributes, 2, 0, ref size));
            initialized = true;
            handles = Marshal.AllocHGlobal(4 * IntPtr.Size);
            var client = bootstrap.ClientSafePipeHandle.DangerousGetHandle();
            var sink = output.DangerousGetHandle();
            Marshal.WriteIntPtr(handles, 0, client);
            Marshal.WriteIntPtr(handles, IntPtr.Size, sink);
            var stdout = response?.ClientSafePipeHandle.DangerousGetHandle() ?? sink;
            if (response is not null) Marshal.WriteIntPtr(handles, 2 * IntPtr.Size, stdout);
            Marshal.WriteIntPtr(handles, 3 * IntPtr.Size, job.DangerousGetHandle());
            Check(UpdateProcThreadAttribute(attributes, 0, 0x20002, handles, (IntPtr)((redirectOutput ? 3 : 2) * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            Check(UpdateProcThreadAttribute(attributes, 0, 0x2000D, IntPtr.Add(handles, 3 * IntPtr.Size),
                (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));

            var startup = new Startup
            {
                Size = Marshal.SizeOf<Startup>(), Flags = 0x100, Input = client,
                Output = stdout, Error = sink, Attributes = attributes
            };
            string variables = string.Join('\0', environment.OrderBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase)
                .Select(pair => $"{pair.Key}={pair.Value}"));
            environmentLength = variables.Length + 2;
            environmentBlock = Marshal.StringToHGlobalUni(variables + "\0");
            var command = new StringBuilder(string.Join(' ', new[] { executable }.Concat(arguments).Select(Quote)));
            // CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW.
            Check(CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08080404,
                environmentBlock, directory, ref startup, out var info));
            var owned = new OwnedProcess(job, info, bootstrap, response);
            owned.bootstrap.DisposeLocalCopyOfClientHandle();
            owned.response?.DisposeLocalCopyOfClientHandle();
            return owned;
        }
        catch
        {
            job.Dispose();
            bootstrap?.Dispose();
            response?.Dispose();
            throw;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            Marshal.FreeHGlobal(handles);
            if (environmentBlock != IntPtr.Zero)
            {
                for (int index = 0; index < environmentLength; index++)
                    Marshal.WriteInt16(environmentBlock, index * sizeof(char), 0);
                Marshal.FreeHGlobal(environmentBlock);
            }
        }
    }

    internal async Task StartAsync(ReadOnlyMemory<byte> credentials, CancellationToken cancellationToken)
    {
        Check(ResumeThread(thread) == 1);
        thread.Dispose();
        try
        {
            await bootstrap.WriteAsync(credentials, cancellationToken);
        }
        finally
        {
            bootstrap.Dispose();
        }
    }

    internal (Stream Input, Stream Output) StartProtocol()
    {
        if (response is null) throw new InvalidOperationException();
        Check(ResumeThread(thread) == 1);
        thread.Dispose();
        return (response, bootstrap);
    }

    internal bool Exited => WaitForSingleObject(process, 0) switch
    {
        0 => true,
        258 => false,
        _ => throw new Win32Exception()
    };

    internal string ExitStatus()
    {
        if (!Exited) return "active";
        return GetExitCodeProcess(process, out uint code) ? $"{code:X8}" : "unknown";
    }

    internal uint ActiveProcesses
    {
        get
        {
            Check(QueryInformationJobObject(job, 1, out var accounting, Marshal.SizeOf<Accounting>(), IntPtr.Zero));
            return accounting.Active;
        }
    }

    internal void ForceExit() => Check(TerminateJobObject(job, 1));
    internal bool Matches(int pid, long created) => pid == Pid && created == CreationTime && !Exited;

    public void Dispose()
    {
        job.Dispose();
        bootstrap.Dispose();
        response?.Dispose();
        thread.Dispose();
        process.Dispose();
    }

    internal static long Created(SafeFileHandle handle)
    {
        Check(GetProcessTimes(handle, out long created, out _, out _, out _));
        return created;
    }

    internal static string Quote(string value)
    {
        var result = new StringBuilder().Append('"');
        int slashes = 0;
        foreach (char character in value)
        {
            if (character == '\\')
            {
                slashes++;
                continue;
            }
            result.Append('\\', character == '"' ? slashes * 2 + 1 : slashes).Append(character);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    internal static void Check(bool condition)
    {
        if (!condition) throw new Win32Exception();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        internal long PerProcess, PerJob;
        internal uint Flags;
        internal IntPtr MinimumWorkingSet, MaximumWorkingSet;
        internal uint ActiveProcesses;
        internal IntPtr Affinity;
        internal uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Limits
    {
        internal BasicLimits Basic;
        internal ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        internal IntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        internal long User, Kernel, PeriodUser, PeriodKernel;
        internal uint Faults, Total, Active, Terminated;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Security
    {
        internal int Size;
        internal IntPtr Descriptor;
        internal int Inherit;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup
    {
        internal int Size;
        internal IntPtr Reserved, Desktop, Title;
        internal uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        internal ushort ShowWindow, ReservedLength;
        internal IntPtr ReservedData, Input, Output, Error, Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        internal IntPtr Process, Thread;
        internal int Pid, Tid;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref Limits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out Accounting accounting, int size, IntPtr result);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, nint attribute, IntPtr value, IntPtr size,
        IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, int share, ref Security security,
        int mode, int flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory,
        ref Startup startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool member);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(SafeFileHandle thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeFileHandle process, uint milliseconds);
    [DllImport("kernel32.dll")]
    private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(SafeFileHandle process, out long created, out long exited, out long kernel, out long user);
}
