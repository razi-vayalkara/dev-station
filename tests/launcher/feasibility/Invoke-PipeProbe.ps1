[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$assembly = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'bin/Release/net10.0-windows/PipeProbe.dll')).Path
$client = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'pipe-client.mjs')).Path
$probeDotnet = (Get-Command dotnet.exe -CommandType Application | Select-Object -First 1).Source
$probeNode = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$tempParent = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd([IO.Path]::DirectorySeparatorChar)
$scratch = Join-Path $tempParent ('devstation-pipe-probe-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $scratch
$timer = [Diagnostics.Stopwatch]::StartNew()
$probe = $null
try {
    $start = [Diagnostics.ProcessStartInfo]::new($probeDotnet)
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $PSScriptRoot
    # These resolved filesystem paths contain neither quotes nor trailing separators.
    $start.Arguments = (@($assembly, $probeNode, $client, $scratch) | ForEach-Object { '"' + $_ + '"' }) -join ' '
    Write-Host 'Starting the compiled PipeProbe with a 65-second watchdog.'
    $probe = [Diagnostics.Process]::Start($start)
    if (-not $probe.WaitForExit(65000)) {
        throw 'PipeProbe hard deadline exceeded. See the last phase checkpoint.'
    }
    if ($probe.ExitCode -ne 0) {
        throw "PipeProbe failed with exit code $($probe.ExitCode). See the phase and failure category above."
    }
} finally {
    if ($null -ne $probe) {
        try {
            if (-not $probe.HasExited) {
                $probe.Kill()
                if (-not $probe.WaitForExit(5000)) { throw 'Could not verify PipeProbe exit.' }
            }
        } finally {
            $probe.Dispose()
        }
    }
    Write-Host ('[{0:F2}s] Remove the test-owned PipeProbe fixture directory.' -f $timer.Elapsed.TotalSeconds)
    $owned = Get-Item -LiteralPath $scratch
    if (-not $owned.PSIsContainer -or
        ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $owned.FullName -ne $scratch -or
        $owned.Parent.FullName.TrimEnd([IO.Path]::DirectorySeparatorChar) -ne $tempParent -or
        $owned.Name -cnotmatch '^devstation-pipe-probe-[0-9a-f]{32}$') {
        throw 'Unexpected PipeProbe cleanup path.'
    }
    Remove-Item -LiteralPath $owned.FullName -Recurse -Force
    Write-Host ('PipeProbe fixture removed after {0:F2}s.' -f $timer.Elapsed.TotalSeconds)
}
