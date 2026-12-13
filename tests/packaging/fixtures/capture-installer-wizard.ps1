param(
    [Parameter(Mandatory)][string]$ArtifactDirectory,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Capture the production wizard on a disposable hosted Windows runner.'
}
$installer = Join-Path $ArtifactDirectory 'DevStation-Setup-x64.exe'
$inventory = Get-Content -LiteralPath (Join-Path $ArtifactDirectory 'SHA256SUMS.txt') -Raw
$digest = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
if ($inventory -cnotmatch "(?m)^$digest  DevStation-Setup-x64\.exe\r?$") {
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
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr window, Visit callback, IntPtr context);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(
        IntPtr window, uint message, IntPtr wparam, StringBuilder text, uint flags, uint timeout, out IntPtr result);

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

function Wait-WizardPage([string]$Caption) {
    $end = [DateTime]::UtcNow.AddSeconds(45)
    do {
        $parent.Refresh()
        if ($parent.HasExited) { throw "Setup exited before the '$Caption' page." }
        $processes = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($parent.Id)" |
            ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue })
        foreach ($process in @($parent) + $processes) {
            if ($process.MainWindowHandle -eq [IntPtr]::Zero -or $process.MainWindowTitle -notlike '*Setup*DevStation*') { continue }
            $labels = [WizardWindow]::Labels($process.MainWindowHandle)
            if ($labels.Values -like $Caption) {
                return @{ Handle = $process.MainWindowHandle; Labels = $labels }
            }
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $end)
    throw "The wizard did not show the '$Caption' page."
}

function Save-WizardPage($Page, [string]$Name) {
    $rect = New-Object WizardWindow+Rect
    if (-not [WizardWindow]::GetWindowRect($Page.Handle, [ref]$rect)) { throw 'Could not measure the installer window.' }
    $bitmap = [Drawing.Bitmap]::new(($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top))
    try {
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try {
            $device = $graphics.GetHdc()
            try {
                if (-not [WizardWindow]::PrintWindow($Page.Handle, $device, 2)) { throw 'Could not render the installer window.' }
            } finally { $graphics.ReleaseHdc($device) }
        } finally { $graphics.Dispose() }
        $colors = @(for ($x = 0; $x -lt $bitmap.Width; $x += 12) {
            for ($y = 0; $y -lt $bitmap.Height; $y += 12) { $bitmap.GetPixel($x, $y).ToArgb() }
        }) | Select-Object -Unique
        if (@($colors).Count -lt 6) { throw 'Installer screenshot is blank.' }
        $bitmap.Save((Join-Path $OutputDirectory "$Name.png"), [Drawing.Imaging.ImageFormat]::Png)
    } finally { $bitmap.Dispose() }
}

$parent = Start-Process -FilePath $installer -ArgumentList '/SP-', '/LANG=english' -PassThru
$page = $null
try {
    $screens = [ordered]@{
        '01-welcome' = 'Welcome to the *Setup Wizard'
        '02-notices' = 'Information'
        '03-location' = 'Select Destination Location'
        '04-shortcuts' = 'Select Additional Tasks'
        '05-ready' = 'Ready to Install'
    }
    foreach ($screen in $screens.GetEnumerator()) {
        $page = Wait-WizardPage $screen.Value
        Save-WizardPage $page $screen.Key
        if ($screen.Key -eq '05-ready') { break }
        $next = @($page.Labels.GetEnumerator() | Where-Object { $_.Value -eq 'Next >' -and [WizardWindow]::IsWindowEnabled($_.Key) })
        if ($next.Count -ne 1 -or -not [WizardWindow]::PostMessage($next[0].Key, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)) {
            throw 'Could not advance the installer wizard.'
        }
    }
} finally {
    # The capture never invokes Install. Close only the launched wizard.
    if ($page) { [void][WizardWindow]::PostMessage($page.Handle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
    if (-not $parent.WaitForExit(3000)) {
        $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($parent.Id)")
        foreach ($child in $children) {
            if ($child.Name -like 'DevStation-Setup-x64*.tmp') {
                $process = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
                if ($process -and $process.StartTime -ge $parent.StartTime) { $process.Kill() }
            }
        }
        if (-not $parent.WaitForExit(3000)) { $parent.Kill() }
    }
    $parent.Dispose()
}
