using System.Runtime.InteropServices;
using System.Text;
using System.Security.Principal;

namespace DevStation.Launcher;

internal static class Program
{
    [STAThread]
    private static async Task<int> Main(string[] arguments)
    {
        bool interactive = arguments.Length == 0;
        void Notify(string message)
        {
            if (interactive) MessageBoxW(IntPtr.Zero, message, "Local Station", 0x10);
        }

        InstanceStore? store = null;
        int Fail(string code, string message)
        {
            if (!interactive) WriteStatus(code);
            store?.Log(code, details: $" launcher={Environment.ProcessId}");
            Notify(message);
            return 1;
        }

        try
        {
            string image = SafePaths.Canonical(Environment.ProcessPath ?? throw new IOException());
            string root = Path.GetDirectoryName(image) ?? throw new IOException();
            var identity = LogonIdentity.Current();
            bool validateFixture = arguments is ["--validate-test-config" or "--validate-test-secure-config", _];
            if (validateFixture)
                arguments = [arguments[0] == "--validate-test-config" ? "--test-config" : "--test-secure-config", arguments[1]];
            bool probe = arguments is ["--installation-probe"];
            var config = LauncherConfiguration.Load(root, probe ? [] : arguments, identity.UserSid);
            if (validateFixture)
            {
                WriteStatus("CONFIGURATION_VALID");
                return 0;
            }
            if (config.Installation.Generation != Guid.Empty)
            {
                try { InstallationActivation.Authorize(new ConfigurationStore(config.DataRoot, new SecurityIdentifier(identity.UserSid)), config.Installation, root, probe); }
                catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException or
                    System.Text.Json.JsonException or System.ComponentModel.Win32Exception)
                {
                    return Fail("INSTALLATION_PENDING", "Local Station installation has not been verified. Complete setup or use maintenance before launching.");
                }
            }
            store = new InstanceStore(config, identity);
            var package = RuntimePackage.Verify(root);
            await new RuntimeController(config, package, identity).RunAsync(Notify, probe);
            return 0;
        }
        catch (LauncherException error)
        {
            return Fail(error.Code, error.Message);
        }
        catch (Exception)
        {
            return Fail("INTERNAL_STARTUP_ERROR",
                "Local Station could not open its packaged runtime. Check the installation and try again.");
        }
    }

    private static void WriteStatus(string code)
    {
        try
        {
            // WinExe has no console, but a caller can supply an inherited standard error pipe.
            using var output = Console.OpenStandardError();
            output.Write(Encoding.ASCII.GetBytes($"DEVSTATION_LAUNCHER {code}\n"));
            output.Flush();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // A caller that supplies no output handle still receives the exit code.
        }
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBoxW(IntPtr window, string text, string caption, uint type);
}
