using System;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class FolderPicker
{
    [STAThread]
    private static int Main(string[] args)
    {
        using (Process current = Process.GetCurrentProcess())
            if (!Environment.UserInteractive || current.SessionId == 0) return 3;
        if (args.Length > 1) return 2;

        // The daemon owns the write end. Its disappearance must close the dialog.
        Thread watchdog = new Thread(delegate()
        {
            try { Console.OpenStandardInput().ReadByte(); }
            finally { Environment.Exit(2); }
        });
        watchdog.IsBackground = true;
        watchdog.Start();

        try
        {
            using (FolderBrowserDialog dialog = new FolderBrowserDialog())
            {
                dialog.Description = "DevStation — Select a folder";
                dialog.ShowNewFolderButton = false;
                if (args.Length == 1) dialog.SelectedPath = args[0];
                if (dialog.ShowDialog() != DialogResult.OK) return 1;
                Console.Write(Convert.ToBase64String(Encoding.UTF8.GetBytes(dialog.SelectedPath)));
                return 0;
            }
        }
        catch { return 2; }
    }
}
