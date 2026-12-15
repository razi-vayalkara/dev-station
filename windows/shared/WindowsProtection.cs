using System.Runtime.InteropServices;
using System.ComponentModel;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace DevStation.Launcher;

internal static class SafePaths
{
    internal static string Canonical(string path)
    {
        if (!Path.IsPathFullyQualified(path) || path.Length < 3 || !char.IsAsciiLetter(path[0]) ||
            path[1] != ':' || path[2] != '\\' || path.AsSpan(2).Contains(':'))
            throw new IOException("Expected a local absolute path.");
        return Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
    }

    internal static void Verify(string path, bool directory = false)
    {
        path = Canonical(path);
        var attributes = File.GetAttributes(path);
        if (attributes.HasFlag(FileAttributes.Directory) != directory || attributes.HasFlag(FileAttributes.ReparsePoint))
            throw new IOException("Unexpected filesystem entry.");
        for (string? parent = Path.GetDirectoryName(path); parent is not null; parent = Path.GetDirectoryName(parent))
        {
            var parentAttributes = File.GetAttributes(parent);
            if (!parentAttributes.HasFlag(FileAttributes.Directory) || parentAttributes.HasFlag(FileAttributes.ReparsePoint))
                throw new IOException("Unexpected parent directory.");
        }
    }

    internal static byte[] ReadBounded(string path, int maximum)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        if (stream.Length is < 1 || stream.Length > maximum) throw new InvalidDataException();
        var bytes = new byte[stream.Length];
        stream.ReadExactly(bytes);
        if (stream.ReadByte() != -1) throw new InvalidDataException();
        return bytes;
    }
}

internal static class UserProtection
{
    internal static byte[] Protect(byte[] clear) => Transform(clear, true);
    internal static byte[] Unprotect(byte[] encrypted) => Transform(encrypted, false);

    private static byte[] Transform(byte[] bytes, bool protect)
    {
        if (bytes.Length is < 1 or > 32 * 1024) throw new InvalidDataException();
        var input = new Blob { Size = bytes.Length, Data = Marshal.AllocHGlobal(bytes.Length) };
        try
        {
            Marshal.Copy(bytes, 0, input.Data, input.Size);
            Blob output;
            if (!(protect ? CryptProtectData(ref input, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 1, out output)
                : CryptUnprotectData(ref input, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 1, out output)))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                if (output.Size < 1 || output.Size > (protect ? 32 : 16) * 1024) throw new InvalidDataException();
                var clear = new byte[output.Size];
                Marshal.Copy(output.Data, clear, 0, output.Size);
                return clear;
            }
            finally
            {
                for (int i = 0; i < output.Size; i++) Marshal.WriteByte(output.Data, i, 0);
                LocalFree(output.Data);
            }
        }
        finally
        {
            for (int i = 0; i < input.Size; i++) Marshal.WriteByte(input.Data, i, 0);
            Marshal.FreeHGlobal(input.Data);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Blob
    {
        internal int Size;
        internal IntPtr Data;
    }

    [DllImport("crypt32.dll", SetLastError = true)]
    private static extern bool CryptUnprotectData(ref Blob input, IntPtr description, IntPtr entropy, IntPtr reserved,
        IntPtr prompt, int flags, out Blob clear);
    [DllImport("crypt32.dll", SetLastError = true)]
    private static extern bool CryptProtectData(ref Blob input, IntPtr description, IntPtr entropy, IntPtr reserved,
        IntPtr prompt, int flags, out Blob encrypted);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr allocation);
}

internal sealed class DirectoryPins : IDisposable
{
    private readonly List<SafeFileHandle> handles = [];

    internal DirectoryPins(string path)
    {
        var parents = new Stack<string>();
        for (string? current = SafePaths.Canonical(path); current is not null; current = Path.GetDirectoryName(current))
            parents.Push(current);
        try
        {
            foreach (string parent in parents)
                handles.Add(PrivateFiles.OpenChecked(parent, true, 0x80, FileShare.ReadWrite));
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public void Dispose()
    {
        foreach (var handle in handles) handle.Dispose();
        handles.Clear();
    }
}

internal sealed class PrivateFiles(SecurityIdentifier user)
{
    private static readonly SecurityIdentifier SystemUser = new(WellKnownSidType.LocalSystemSid, null);

    internal static bool Exists(string path)
    {
        try { _ = File.GetAttributes(path); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }

    private void Apply(FileSystemSecurity acl, bool directory)
    {
        acl.SetOwner(user);
        acl.SetAccessRuleProtection(true, false);
        foreach (var principal in new[] { user, SystemUser })
            acl.AddAccessRule(new FileSystemAccessRule(principal, FileSystemRights.FullControl,
                directory ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit : InheritanceFlags.None,
                PropagationFlags.None, AccessControlType.Allow));
    }

    internal void Validate(FileSystemSecurity acl)
    {
        if (!user.Equals(acl.GetOwner(typeof(SecurityIdentifier))) || !acl.AreAccessRulesProtected)
            throw new UnauthorizedAccessException();
        var rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>().ToArray();
        if (rules.Length != 2 || new[] { user, SystemUser }.Any(sid => rules.Count(rule =>
            sid.Equals(rule.IdentityReference) && !rule.IsInherited &&
            rule.AccessControlType == AccessControlType.Allow && rule.FileSystemRights == FileSystemRights.FullControl &&
            rule.PropagationFlags == PropagationFlags.None) != 1))
            throw new UnauthorizedAccessException();
    }

    internal void RequireDirectory(string path)
    {
        using var pins = new DirectoryPins(path);
        Validate(new DirectoryInfo(path).GetAccessControl());
    }

    internal void EnsureDirectory(string path)
    {
        using var pins = new DirectoryPins(Path.GetDirectoryName(path)!);
        if (!Exists(path))
        {
            var security = new DirectorySecurity();
            Apply(security, true);
            new DirectoryInfo(path).Create(security);
        }
        RequireDirectory(path);
    }

    internal byte[] Read(string path, int maximum)
    {
        using var pins = new DirectoryPins(Path.GetDirectoryName(path)!);
        using var stream = new FileStream(OpenChecked(path, false, 0x80000000, FileShare.Read | FileShare.Delete), FileAccess.Read);
        Validate(stream.GetAccessControl());
        if (stream.Length < 1 || stream.Length > maximum) throw new InvalidDataException();
        byte[] bytes = new byte[stream.Length];
        stream.ReadExactly(bytes);
        if (stream.ReadByte() != -1) throw new InvalidDataException();
        return bytes;
    }

    internal void Publish(string path, byte[] bytes, bool replace)
    {
        string directory = Path.GetDirectoryName(path)!;
        using var pins = new DirectoryPins(directory);
        RequireDirectory(directory);
        if (replace && Exists(path)) _ = Read(path, 128 * 1024);
        var security = new FileSecurity();
        Apply(security, false);
        string scratch = Path.Combine(directory, "." + Guid.NewGuid().ToString("N") + ".tmp");
        bool created = false;
        try
        {
            using (var stream = new FileInfo(scratch).Create(FileMode.CreateNew,
                FileSystemRights.FullControl, FileShare.None, 4096, FileOptions.WriteThrough, security))
            {
                created = true;
                Validate(stream.GetAccessControl());
                stream.Write(bytes);
                stream.Flush(flushToDisk: true);
            }
            if (!MoveFileEx(scratch, path, 8 | (replace ? 1u : 0u)))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        finally
        {
            if (created) File.Delete(scratch);
        }
    }

    internal FileStream Lock(string path)
    {
        using var pins = new DirectoryPins(Path.GetDirectoryName(path)!);
        if (!Exists(path))
        {
            var security = new FileSecurity();
            Apply(security, false);
            try
            {
                return new FileInfo(path).Create(FileMode.CreateNew, FileSystemRights.FullControl,
                    FileShare.None, 4096, FileOptions.None, security);
            }
            catch (IOException error) when ((error.HResult & 0xffff) is 80 or 183) { }
        }
        var stream = new FileStream(OpenChecked(path, false, 0xc0000000, FileShare.None), FileAccess.ReadWrite);
        try { Validate(stream.GetAccessControl()); return stream; }
        catch { stream.Dispose(); throw; }
    }

    internal static SafeFileHandle OpenChecked(string path, bool directory, uint access, FileShare share)
    {
        string canonical = SafePaths.Canonical(path);
        string nativePath = canonical.Length < 260 ? canonical : @"\\?\" + canonical;
        var handle = CreateFile(nativePath, access, share, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            int code = Marshal.GetLastWin32Error();
            handle.Dispose();
            if (code == 2) throw new FileNotFoundException();
            if (code == 3) throw new DirectoryNotFoundException();
            throw new Win32Exception(code);
        }
        try
        {
            if (!GetFileInformationByHandle(handle, out var info))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (((info.Attributes & 0x10) != 0) != directory ||
                (info.Attributes & 0x400) != 0 || (!directory && info.Links != 1))
                throw new UnauthorizedAccessException();
            return handle;
        }
        catch { handle.Dispose(); throw; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        internal uint Attributes;
        internal System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, FileShare share,
        IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation result);
    [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool MoveFileEx(string origin, string destination, uint flags);
}
