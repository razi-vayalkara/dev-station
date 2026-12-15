using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class FolderPicker
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--editor-icons")
            return WriteEditorIcons();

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

    private static int WriteEditorIcons()
    {
        string files = Environment.GetEnvironmentVariable("DEVSTATION_ICON_PATHS");
        if (String.IsNullOrEmpty(files)) return 2;
        foreach (string file in files.Split('|'))
            Console.WriteLine(ReadEditorIcon(file));
        return 0;
    }

    private static string ReadEditorIcon(string file)
    {
        IntPtr handle = IntPtr.Zero;
        try
        {
            uint count = ExtractIconExW(file, 0, out handle, IntPtr.Zero, 1);
            if (count != 1 || handle == IntPtr.Zero) return "-";
            using (Icon icon = Icon.FromHandle(handle))
            using (Bitmap bitmap = icon.ToBitmap())
            using (MemoryStream output = new MemoryStream())
            {
                bitmap.Save(output, ImageFormat.Png);
                return Convert.ToBase64String(output.ToArray());
            }
        }
        catch { return "-"; }
        finally
        {
            if (handle != IntPtr.Zero) DestroyIcon(handle);
        }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint ExtractIconExW(string file, int index, out IntPtr large, IntPtr small, uint count);

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr icon);
}
