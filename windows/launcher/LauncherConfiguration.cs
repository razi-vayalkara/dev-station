using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.Json;

namespace DevStation.Launcher;

internal sealed class LauncherException(string code, string message) : Exception(message)
{
    internal string Code { get; } = code;
}

internal sealed record Installation(Guid Id, string Root, int WebPort, int DaemonPort);
internal sealed record Secrets(string DatabaseUrl, string DaemonToken, string EnvironmentKey);

internal sealed class LauncherConfiguration
{
    internal Installation Installation { get; }
    internal Secrets Secrets { get; }
    internal string DataRoot { get; }
    internal string State => Path.Combine(DataRoot, "State");
    internal string Logs => Path.Combine(DataRoot, "Logs");
    internal string Browser => Path.Combine(DataRoot, "Browser");

    internal LauncherConfiguration(string root, Installation installation, Secrets secrets)
    {
        DataRoot = root;
        Installation = installation;
        Secrets = secrets;
    }

    internal static LauncherConfiguration Load(string runtimeRoot, string[] arguments, LogonIdentity identity)
    {
        string directory = "DevStation";
        if (arguments.Length == 2 && arguments[0] == "--test-config" &&
            Guid.TryParseExact(arguments[1], "N", out var fixture))
        {
            directory = "DevStation.Test." + fixture.ToString("N");
        }
        else if (arguments.Length != 0)
        {
            throw new LauncherException("INVALID_ARGUMENTS", "Open DevStation from its installation or a provisioned test fixture.");
        }

        try
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string root = SafePaths.Canonical(Path.Combine(localAppData, directory));
            string config = Path.Combine(root, "Config");
            SafePaths.Verify(root, directory: true);
            foreach (string child in new[] { root, config, Path.Combine(root, "State"), Path.Combine(root, "Logs"), Path.Combine(root, "Browser") })
            {
                SafePaths.Verify(child, directory: true);
                ValidateAccess(new DirectoryInfo(child).GetAccessControl(), identity.UserSid, directory: true);
            }
            byte[] settings = ReadPrivate(Path.Combine(config, "installation.json"), identity.UserSid, 16 * 1024);
            using var registration = ParseObject(settings, "schemaVersion", "installationId", "runtimeRoot", "webPort", "daemonPort");
            var record = registration.RootElement;
            Guid id = record.GetProperty("installationId").GetGuid();
            string registeredRoot = record.GetProperty("runtimeRoot").GetString() ?? throw new InvalidDataException();
            int web = record.GetProperty("webPort").GetInt32();
            int daemon = record.GetProperty("daemonPort").GetInt32();
            if (record.GetProperty("schemaVersion").GetInt32() != 1 || id == Guid.Empty ||
                web is < 1 or > 65535 || daemon is < 1 or > 65535 || web == daemon ||
                !registeredRoot.Equals(runtimeRoot, StringComparison.OrdinalIgnoreCase) ||
                !registeredRoot.Equals(SafePaths.Canonical(registeredRoot), StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException();

            byte[] protectedSecrets = ReadPrivate(Path.Combine(config, "secrets.bin"), identity.UserSid, 32 * 1024);
            byte[] clear = UserProtection.Unprotect(protectedSecrets);
            try
            {
                using var secrets = ParseObject(clear, "schemaVersion", "installationId", "databaseUrl",
                    "daemonAuthToken", "environmentEncryptionKey");
                var values = secrets.RootElement;
                if (values.GetProperty("schemaVersion").GetInt32() != 1 || values.GetProperty("installationId").GetGuid() != id)
                    throw new InvalidDataException();
                string url = RequiredText(values, "databaseUrl", 4096);
                string token = RequiredText(values, "daemonAuthToken", 128);
                string key = RequiredText(values, "environmentEncryptionKey", 44);
                if (!Uri.TryCreate(url, UriKind.Absolute, out var database) ||
                    database.Scheme is not ("postgresql" or "postgres") || database.Host.Length == 0 ||
                    Uri.UnescapeDataString(database.AbsolutePath) != "/devstation" ||
                    token.Length < 43 || token.Any(ch => !(char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_')))
                    throw new InvalidDataException();
                byte[] decoded = Convert.FromBase64String(key);
                try
                {
                    if (decoded.Length != 32 || Convert.ToBase64String(decoded) != key) throw new InvalidDataException();
                }
                finally
                {
                    CryptographicOperations.ZeroMemory(decoded);
                }
                return new LauncherConfiguration(root, new(id, registeredRoot, web, daemon), new(url, token, key));
            }
            finally
            {
                CryptographicOperations.ZeroMemory(clear);
            }
        }
        catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException or JsonException or
            InvalidOperationException or ArgumentException or FormatException or System.ComponentModel.Win32Exception)
        {
            throw new LauncherException("INVALID_CONFIGURATION",
                "DevStation could not validate its installation registration or protected credentials. Repair the configuration for this Windows account.");
        }
    }

    private static string RequiredText(JsonElement value, string name, int maximum)
    {
        string? text = value.GetProperty(name).GetString();
        if (string.IsNullOrEmpty(text) || text.Length > maximum || text.Any(char.IsControl)) throw new InvalidDataException();
        return text;
    }

    private static JsonDocument ParseObject(byte[] bytes, params string[] fields)
    {
        var document = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 4 });
        try
        {
            var expected = fields.ToHashSet(StringComparer.Ordinal);
            foreach (var property in document.RootElement.EnumerateObject())
            {
                if (!expected.Remove(property.Name)) throw new InvalidDataException();
            }
            if (expected.Count != 0) throw new InvalidDataException();
            return document;
        }
        catch
        {
            document.Dispose();
            throw;
        }
    }

    internal static byte[] ReadPrivate(string path, string sid, int maximum)
    {
        SafePaths.Verify(path);
        ValidateAccess(new FileInfo(path).GetAccessControl(), sid, directory: false);
        return SafePaths.ReadBounded(path, maximum);
    }

    private static void ValidateAccess(FileSystemSecurity acl, string sid, bool directory)
    {
        if (acl.GetOwner(typeof(SecurityIdentifier))?.Value != sid ||
            (directory && !acl.AreAccessRulesProtected))
            throw new UnauthorizedAccessException();

        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            if (rule.AccessControlType == AccessControlType.Allow &&
                rule.IdentityReference.Value != sid && rule.IdentityReference.Value != "S-1-5-18")
                throw new UnauthorizedAccessException();
        }
    }

    internal Dictionary<string, string> RuntimeEnvironment()
    {
        var env = StandardEnvironment();
        var install = Installation;
        env["NODE_ENV"] = "production";
        env["DEVSTATION_LAUNCHER_MODE"] = "1";
        env["DAEMON_HOST"] = "127.0.0.1";
        env["DAEMON_PORT"] = install.DaemonPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
        env["DAEMON_URL"] = $"http://127.0.0.1:{install.DaemonPort}";
        env["DEVSTATION_WEB_PORT"] = install.WebPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
        env["DATABASE_URL"] = Secrets.DatabaseUrl;
        env["DAEMON_AUTH_TOKEN"] = Secrets.DaemonToken;
        env["DEVSTATION_ENV_ENCRYPTION_KEY"] = Secrets.EnvironmentKey;
        return env;
    }

    internal static Dictionary<string, string> StandardEnvironment()
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (string name in new[]
        {
            "SystemRoot", "windir", "SystemDrive", "COMSPEC", "Path", "PATHEXT", "TEMP", "TMP",
            "USERNAME", "USERDOMAIN", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA",
            "LOCALAPPDATA", "ProgramData", "ALLUSERSPROFILE", "ProgramFiles", "ProgramFiles(x86)",
            "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432",
            "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "PUBLIC", "PSModulePath"
        })
        {
            if (Environment.GetEnvironmentVariable(name) is string value) result.Add(name, value);
        }
        return result;
    }
}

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
    internal static byte[] Unprotect(byte[] encrypted)
    {
        var input = new Blob { Size = encrypted.Length, Data = Marshal.AllocHGlobal(encrypted.Length) };
        try
        {
            Marshal.Copy(encrypted, 0, input.Data, input.Size);
            OwnedProcess.Check(CryptUnprotectData(ref input, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 1, out var output));
            try
            {
                if (output.Size is < 1 or > 16 * 1024) throw new InvalidDataException();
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
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr allocation);
}
