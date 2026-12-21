using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Microsoft.Win32;

namespace DevStation.Launcher;

internal sealed class ChromeLauncher(string executable, string profile, int webPort)
{
    private const string AppPath = @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe";
    private const string PolicyPath = @"SOFTWARE\Policies\Google\Chrome";
    internal string Executable { get; } = executable;
    private string Profile { get; } = profile;
    private int WebPort { get; } = webPort;

    internal static ChromeLauncher Find(string profile, int port)
    {
        CheckProfilePolicy();
        return Find(profile, port, Candidates());
    }

    internal static ChromeLauncher Find(string profile, int port, IEnumerable<string> candidates)
    {
        foreach (string candidate in candidates.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            try
            {
                string path = SafePaths.Canonical(candidate);
                if (!Path.GetFileName(path).Equals("chrome.exe", StringComparison.OrdinalIgnoreCase)) continue;
                SafePaths.Verify(path);
                if (GoogleSignature(path)) return new ChromeLauncher(path, profile, port);
            }
            catch (Exception error) when (error is IOException or ArgumentException or UnauthorizedAccessException or CryptographicException)
            {
                // Continue through verified registration and the fixed stable installation locations.
            }
        }
        throw new LauncherException("CHROME_UNAVAILABLE", "Install a supported, Google-signed copy of Chrome and open Local Station again.");
    }

    private static void CheckProfilePolicy()
    {
        foreach (var hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            using var registry = RegistryKey.OpenBaseKey(hive, view);
            using var policy = registry.OpenSubKey(PolicyPath);
            if (policy?.GetValue("UserDataDir") is not null)
                throw new LauncherException("CHROME_PROFILE_POLICY", "Chrome policy redirects its user data directory. Local Station needs a dedicated Chrome profile.");
        }

    }

    private static IEnumerable<string> Candidates()
    {
        foreach (var hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            using var registry = RegistryKey.OpenBaseKey(hive, view);
            using var key = registry.OpenSubKey(AppPath);
            if (key?.GetValue(null) is string candidate) yield return candidate;
        }

        foreach (var folder in new[] { Environment.SpecialFolder.LocalApplicationData,
                 Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86 })
        {
            string parent = Environment.GetFolderPath(folder);
            if (!string.IsNullOrEmpty(parent)) yield return Path.Combine(parent, "Google", "Chrome", "Application", "chrome.exe");
        }
    }

#if !SETUP_HOST
    internal ProcessStamp? Open()
    {
        CheckProfilePolicy();
        SafePaths.Verify(Profile, directory: true);
        SafePaths.Verify(Executable);
        if (!GoogleSignature(Executable))
            throw new LauncherException("CHROME_CHANGED", "Chrome changed during startup. Open Local Station again after Chrome finishes updating.");
        var start = new ProcessStartInfo(Executable)
        {
            WorkingDirectory = Path.GetDirectoryName(Executable)!,
            UseShellExecute = false
        };
        start.ArgumentList.Add($"--app=http://127.0.0.1:{WebPort}");
        start.ArgumentList.Add("--user-data-dir=" + Profile);
        start.ArgumentList.Add("--no-first-run");
        start.ArgumentList.Add("--no-default-browser-check");
        start.Environment.Clear();
        foreach (var pair in LauncherConfiguration.StandardEnvironment())
            start.Environment.Add(pair.Key, pair.Value);
        using var child = Process.Start(start) ??
            throw new LauncherException("CHROME_LAUNCH", "Windows could not open the Local Station Chrome window.");
        try
        {
            return new ProcessStamp(child.Id, child.StartTime.ToUniversalTime().ToFileTimeUtc(), Executable);
        }
        catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            return null;
        }
    }

    internal bool Matches(WindowsPeer peer, LogonIdentity identity) =>
        peer.IsLive && identity.MatchesBrowserLogon(peer.Identity) &&
        peer.Image.Equals(Executable, StringComparison.OrdinalIgnoreCase) && GoogleSignature(Executable) && peer.IsLive;
#endif

    private static bool GoogleSignature(string path)
    {
        IntPtr name = Marshal.StringToHGlobalUni(path);
        IntPtr file = Marshal.AllocHGlobal(Marshal.SizeOf<TrustFile>());
        try
        {
            Marshal.StructureToPtr(new TrustFile { Size = Marshal.SizeOf<TrustFile>(), Path = name }, file, false);
            var action = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
            var data = new TrustData
            {
                Size = Marshal.SizeOf<TrustData>(), Ui = 2, Choice = 1, File = file,
                Action = 1, Flags = 0x1000
            };
            try
            {
                if (WinVerifyTrust(new IntPtr(-1), ref action, ref data) != 0 || data.State == IntPtr.Zero)
                    return false;
                IntPtr provider = WTHelperProvDataFromStateData(data.State);
                if (provider == IntPtr.Zero) return false;
                IntPtr signer = WTHelperGetProvSignerFromChain(provider, 0, false, 0);
                if (signer == IntPtr.Zero) return false;
                IntPtr entry = WTHelperGetProvCertFromChain(signer, 0);
                if (entry == IntPtr.Zero) return false;
                IntPtr certificateContext = Marshal.ReadIntPtr(entry, IntPtr.Size);
                if (certificateContext == IntPtr.Zero) return false;
                IntPtr encoded = Marshal.ReadIntPtr(certificateContext, IntPtr.Size);
                int length = Marshal.ReadInt32(certificateContext, 2 * IntPtr.Size);
                if (encoded == IntPtr.Zero || length is < 1 or > 64 * 1024) return false;
                var bytes = new byte[length];
                Marshal.Copy(encoded, bytes, 0, length);
                using var certificate = X509CertificateLoader.LoadCertificate(bytes);
                return certificate.GetNameInfo(X509NameType.SimpleName, forIssuer: false) == "Google LLC";
            }
            finally
            {
                data.Action = 2;
                _ = WinVerifyTrust(new IntPtr(-1), ref action, ref data);
            }
        }
        finally
        {
            Marshal.FreeHGlobal(file);
            Marshal.FreeHGlobal(name);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TrustFile
    {
        internal int Size;
        internal IntPtr Path, File, Subject;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData
    {
        internal int Size;
        internal IntPtr Callback, Client;
        internal int Ui, Revocation, Choice;
        internal IntPtr File;
        internal int Action;
        internal IntPtr State, Url;
        internal int Flags, Context;
        internal IntPtr SignatureSettings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern int WinVerifyTrust(IntPtr window, ref Guid action, ref TrustData data);
    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern IntPtr WTHelperProvDataFromStateData(IntPtr state);
    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern IntPtr WTHelperGetProvSignerFromChain(IntPtr provider, int signer, bool counterSigner, int counter);
    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern IntPtr WTHelperGetProvCertFromChain(IntPtr signer, int index);
}
