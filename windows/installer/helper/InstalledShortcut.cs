using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace DevStation.Launcher;

internal static class InstalledShortcut
{
    private static readonly Type ShellLink = Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046"))!;

    internal static void Create(string file, string executable, Guid installationId)
    {
        var instance = Activator.CreateInstance(ShellLink)!;
        try
        {
            var link = (IShellLink)instance;
            link.SetPath(executable);
            link.SetWorkingDirectory(Path.GetDirectoryName(executable)!);
            link.SetArguments("");
            link.SetDescription(Description(installationId));
            ((IPersistFile)instance).Save(file, false);
        }
        finally { Marshal.FinalReleaseComObject(instance); }
    }

    internal static bool Matches(string file, string executable, Guid installationId)
    {
        var instance = Activator.CreateInstance(ShellLink)!;
        try
        {
            ((IPersistFile)instance).Load(file, 0);
            var link = (IShellLink)instance;
            var value = new StringBuilder(1024);
            link.GetPath(value, value.Capacity, IntPtr.Zero, 4);
            if (!value.ToString().Equals(executable, StringComparison.OrdinalIgnoreCase)) return false;
            link.GetWorkingDirectory(value, value.Capacity);
            if (!value.ToString().Equals(Path.GetDirectoryName(executable), StringComparison.OrdinalIgnoreCase)) return false;
            link.GetArguments(value, value.Capacity);
            if (value.Length != 0) return false;
            link.GetDescription(value, value.Capacity);
            return value.ToString() == Description(installationId);
        }
        finally { Marshal.FinalReleaseComObject(instance); }
    }

    private static string Description(Guid installationId) => "DevStation installation " + installationId.ToString("N");

    // Native Unicode IShellLinkW vtable, in Windows SDK order.
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLink
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int capacity, IntPtr findData, uint flags);
        void GetIDList(out IntPtr item);
        void SetIDList(IntPtr item);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int capacity);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder folder, int capacity);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string folder);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int capacity);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
        void GetHotkey(out short hotkey);
        void SetHotkey(short hotkey);
        void GetShowCmd(out int command);
        void SetShowCmd(int command);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int capacity, out int icon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string file, int icon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string file, uint reserved);
        void Resolve(IntPtr window, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
    }
}
