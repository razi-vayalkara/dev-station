param(
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '../dist/redistribution')
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.Net.Http

$inventoryPath = Join-Path $PSScriptRoot '../windows/redistribution/MPL-SOURCE.json'
$inventory = Get-Content -LiteralPath $inventoryPath -Raw | ConvertFrom-Json
if ($inventory.archiveName -cne 'DevStation-Windows-MPL-Source.zip' -or $inventory.archiveSha256 -cnotmatch '^[a-f0-9]{64}$') {
    throw 'Invalid MPL source archive name or checksum.'
}
$null = New-Item -ItemType Directory -Path $OutputDirectory -Force
$output = Join-Path (Resolve-Path -LiteralPath $OutputDirectory).Path $inventory.archiveName
$scratch = "$output.$([Guid]::NewGuid().ToString('N')).tmp"
$utf8 = [Text.UTF8Encoding]::new($false)

function Write-ZipEntry($Zip, [string]$Path, [byte[]]$Bytes) {
    $entry = $Zip.CreateEntry($Path, [IO.Compression.CompressionLevel]::NoCompression)
    $entry.LastWriteTime = [DateTimeOffset]::new(1980, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
    $entry.ExternalAttributes = 0
    $stream = $entry.Open()
    try { $stream.Write($Bytes, 0, $Bytes.Length) } finally { $stream.Dispose() }
}

if (-not (Test-Path -LiteralPath $output)) {
    $client = [Net.Http.HttpClient]::new()
    $digest = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::Open($scratch, 'CreateNew', 'ReadWrite', 'None')
        try {
            $zip = [IO.Compression.ZipArchive]::new($stream, 'Create', $true)
            try {
                $intro = @(
                    'DevStation Windows companion source under MPL 2.0',
                    '',
                    "Next.js $($inventory.nextRelease) at $($inventory.nextSourceCommit)",
                    "Windows addon SHA-256 $($inventory.binarySha256)",
                    '',
                    'The crates/ files are original gzip-compressed crate source archives.',
                    'The next/ directory contains the covered Next.js workspace crate and pinned build context.',
                    'MPL-covered files remain under MPL 2.0. The Next.js build context retains its MIT terms.',
                    'No patch overrides affect the listed MPL inputs.',
                    'The installer supplies the versioned source inventory and upstream URLs.'
                )
                Write-ZipEntry $zip 'README.txt' ($utf8.GetBytes(($intro -join "`n") + "`n"))
                $sums = foreach ($file in $inventory.files) {
                    if ($file.path -notmatch '^[a-zA-Z0-9_.@/-]+$' -or $file.path -match '(?:^|/)\.\.(?:/|$)' -or $file.path.StartsWith('/')) {
                        throw "Invalid archive path $($file.path)"
                    }
                    if ($file.url -notmatch '^https://(?:static\.crates\.io/crates/|raw\.githubusercontent\.com/vercel/next\.js/[0-9a-f]{40}/|www\.mozilla\.org/media/MPL/2\.0/)') {
                        throw "Unexpected source URL for $($file.path)"
                    }
                    $bytes = $client.GetByteArrayAsync($file.url).GetAwaiter().GetResult()
                    $hash = ([BitConverter]::ToString($digest.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
                    if ($bytes.Length -ne $file.bytes -or $hash -cne $file.sha256) {
                        throw "Source length or SHA-256 mismatch for $($file.path)"
                    }
                    Write-ZipEntry $zip $file.path $bytes
                    "$hash  $($file.path)"
                }
                Write-ZipEntry $zip 'SHA256SUMS.txt' ($utf8.GetBytes(($sums -join "`n") + "`n"))
            } finally { $zip.Dispose() }
        } finally { $stream.Dispose() }
        $hash = (Get-FileHash -LiteralPath $scratch).Hash.ToLowerInvariant()
        if ($hash -cne $inventory.archiveSha256) {
            throw 'Generated MPL source archive does not match the pinned SHA-256.'
        }
        [IO.File]::Move($scratch, $output)
    } finally {
        $client.Dispose()
        $digest.Dispose()
        if (Test-Path -LiteralPath $scratch) { Remove-Item -LiteralPath $scratch }
    }
}

$hash = (Get-FileHash -LiteralPath $output).Hash.ToLowerInvariant()
if ($hash -cne $inventory.archiveSha256) {
    throw 'Existing MPL source archive does not match the pinned SHA-256.'
}
[IO.File]::WriteAllText("$output.sha256", "$hash  $($inventory.archiveName)`n", $utf8)
Write-Output "$hash  $output"
