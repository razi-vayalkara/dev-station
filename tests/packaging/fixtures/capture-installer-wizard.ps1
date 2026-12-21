param(
    [Parameter(Mandatory)][string]$ArtifactDirectory,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Capture the production wizard on a disposable hosted Windows runner.'
}
$installer = Join-Path $ArtifactDirectory 'LocalStation-Setup-x64.exe'
$inventory = Get-Content -LiteralPath (Join-Path $ArtifactDirectory 'SHA256SUMS.txt') -Raw
$digest = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
if ($inventory -cnotmatch "(?m)^$digest  LocalStation-Setup-x64\.exe\r?$") {
    throw 'The wizard capture input failed its installer hash check.'
}
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class WizardWindow {
    public delegate bool Visit(IntPtr handle, IntPtr context);
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr device, uint flags);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Visit callback, IntPtr context);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr window, Visit callback, IntPtr context);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int length);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(
        IntPtr window, uint message, IntPtr wparam, StringBuilder text, uint flags, uint timeout, out IntPtr result);

    public static IntPtr Find(int[] processes) {
        var found = IntPtr.Zero;
        EnumWindows(delegate (IntPtr window, IntPtr _) {
            if (!IsWindowVisible(window)) return true;
            int process;
            GetWindowThreadProcessId(window, out process);
            if (Array.IndexOf(processes, process) < 0) return true;
            var name = new StringBuilder(256);
            GetClassName(window, name, name.Capacity);
            if (name.ToString() != "TWizardForm") return true;
            found = window;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    public static Dictionary<IntPtr, string> Labels(IntPtr parent) {
        var labels = new Dictionary<IntPtr, string>();
        EnumChildWindows(parent, delegate (IntPtr window, IntPtr _) {
            if (!IsWindowVisible(window)) return true;
            var text = new StringBuilder(512);
            IntPtr size;
            if (SendMessageTimeout(window, 0x000D, (IntPtr)text.Capacity, text, 2, 100, out size) != IntPtr.Zero && size != IntPtr.Zero)
                labels[window] = text.ToString().Replace("&", "");
            return true;
        }, IntPtr.Zero);
        return labels;
    }
}
'@

function Wait-WizardPage([string]$Name) {
    $end = [DateTime]::UtcNow.AddSeconds(45)
    do {
        $parent.Refresh()
        if ($parent.HasExited) { throw "Setup exited before the '$Name' page." }
        if (Select-String -LiteralPath $log -SimpleMatch "DevStation wizard: $Name" -Quiet -ErrorAction SilentlyContinue) {
            [int[]]$processes = @($parent.Id) + @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($parent.Id)" |
                ForEach-Object { $_.ProcessId })
            $window = [WizardWindow]::Find($processes)
            if ($window -ne [IntPtr]::Zero) { return $window }
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $end)
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 25 | Write-Host }
    throw "The capture could not find the '$Name' page on the hosted desktop."
}

function Save-WizardPage([IntPtr]$Window, [string]$Name) {
    $rect = New-Object WizardWindow+Rect
    if (-not [WizardWindow]::GetWindowRect($Window, [ref]$rect)) { throw 'Could not measure the installer window.' }
    $bitmap = [Drawing.Bitmap]::new(($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top))
    try {
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try {
            $device = $graphics.GetHdc()
            try {
                if (-not [WizardWindow]::PrintWindow($Window, $device, 2)) { throw 'Could not render the installer window.' }
            } finally { $graphics.ReleaseHdc($device) }
        } finally { $graphics.Dispose() }
        $colors = @(for ($x = 0; $x -lt $bitmap.Width; $x += 12) {
            for ($y = 0; $y -lt $bitmap.Height; $y += 12) { $bitmap.GetPixel($x, $y).ToArgb() }
        }) | Select-Object -Unique
        if (@($colors).Count -lt 6) { throw 'Installer screenshot is blank.' }
        $bitmap.Save((Join-Path $OutputDirectory "$Name.png"), [Drawing.Imaging.ImageFormat]::Png)
    } finally { $bitmap.Dispose() }
}

$log = Join-Path $OutputDirectory 'wizard.log'
$parent = Start-Process -FilePath $installer -ArgumentList '/SP-', '/LANG=english', ('/LOG="' + $log + '"') -WindowStyle Normal -PassThru
$window = [IntPtr]::Zero
try {
    $screens = @('welcome', 'notices', 'location', 'shortcuts', 'ready')
    for ($index = 0; $index -lt $screens.Length; $index++) {
        $name = $screens[$index]
        $window = Wait-WizardPage $name
        Save-WizardPage $window ('{0:00}-{1}' -f ($index + 1), $name)
        if ($name -eq 'ready') { break }
        $labels = [WizardWindow]::Labels($window)
        $next = @($labels.GetEnumerator() | Where-Object { $_.Value.Trim() -in @('Next', 'Next >') -and [WizardWindow]::IsWindowEnabled($_.Key) })
        if ($next.Count -ne 1 -or -not [WizardWindow]::PostMessage($next[0].Key, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)) {
            throw "Could not advance the '$name' wizard page. Found $($next.Count) enabled Next buttons."
        }
    }
} finally {
    # The capture never invokes Install. Close only the launched wizard.
    if ($window -ne [IntPtr]::Zero) { [void][WizardWindow]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
    if (-not $parent.WaitForExit(3000)) {
        $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($parent.Id)")
        foreach ($child in $children) {
            if ($child.Name -like 'LocalStation-Setup-x64*.tmp') {
                $process = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
                if ($process -and $process.StartTime -ge $parent.StartTime) { $process.Kill() }
            }
        }
        if (-not $parent.WaitForExit(3000)) { $parent.Kill() }
    }
    $parent.Dispose()
}
