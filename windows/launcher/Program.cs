using System.Runtime.InteropServices;

namespace DevStation.Launcher;

internal static class Program
{
    [STAThread]
    private static async Task<int> Main(string[] arguments)
    {
        bool interactive = arguments.Length == 0;
        void Notify(string message)
        {
            if (interactive) MessageBoxW(IntPtr.Zero, message, "DevStation", 0x10);
        }

        try
        {
            string image = SafePaths.Canonical(Environment.ProcessPath ?? throw new IOException());
            string root = Path.GetDirectoryName(image) ?? throw new IOException();
            var identity = LogonIdentity.Current();
            var config = LauncherConfiguration.Load(root, arguments, identity);
            var store = new InstanceStore(config, identity);
            try
            {
                var package = RuntimePackage.Verify(root);
                await new RuntimeController(config, package, identity).RunAsync(Notify);
            }
            catch (LauncherException error)
            {
                store.Log(error.Code);
                throw;
            }
            return 0;
        }
        catch (LauncherException error)
        {
            Notify(error.Message);
            return 1;
        }
        catch (Exception)
        {
            Notify("DevStation could not open its packaged runtime. Check the installation and try again.");
            return 1;
        }
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBoxW(IntPtr window, string text, string caption, uint type);
}
