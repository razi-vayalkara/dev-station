param(
    [Parameter(Mandatory)][string]$WorkDirectory,
    [Parameter(Mandatory)][string]$CacheDirectory,
    [switch]$Offline
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell's web progress renderer reads the console screen buffer,
# which is unavailable to the hosted restricted token with redirected streams.
$ProgressPreference = 'SilentlyContinue'
foreach ($module in 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Management') {
    Import-Module -Name (Join-Path $PSHOME "Modules/$module/$module.psd1")
}
$clock = [Diagnostics.Stopwatch]::StartNew()
$pin = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../windows/installer/inno-toolchain.json') | ConvertFrom-Json
$asset = Join-Path $CacheDirectory ([IO.Path]::GetFileName(([uri]$pin.url).AbsolutePath))
$compilerDirectory = Join-Path $WorkDirectory 'inno'
$downloaded = $false

function Assert-CompilerBootstrap([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $item.Length -ne $pin.bytes -or (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $pin.sha256) {
        throw 'Inno Setup bootstrap integrity mismatch.'
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne $pin.publisher) {
        throw 'Inno Setup bootstrap signature or publisher mismatch.'
    }
}

if (!(Test-Path -LiteralPath $asset)) {
    if ($Offline) { throw 'Pinned Inno Setup bootstrap is missing from the offline cache.' }
    # The fresh work directory avoids sharing a partially downloaded binary between builders.
    $download = Join-Path $WorkDirectory 'bootstrap.download.exe'
    Invoke-WebRequest -UseBasicParsing -Uri $pin.url -OutFile $download -TimeoutSec 120
    Assert-CompilerBootstrap $download
    try { [IO.File]::Copy($download, $asset, $false) }
    catch [IO.IOException] { if (!(Test-Path -LiteralPath $asset)) { throw } }
    $downloaded = $true
}

$acquisitionMilliseconds = $clock.ElapsedMilliseconds
# Verify and execute a private copy, never the mutable cache entry or a PATH compiler.
$bootstrap = Join-Path $WorkDirectory 'inno-bootstrap.exe'
[IO.File]::Copy($asset, $bootstrap, $false)
Assert-CompilerBootstrap $bootstrap
$signature = Get-AuthenticodeSignature -LiteralPath $bootstrap
$process = Start-Process -FilePath $bootstrap -ArgumentList @(
    '/PORTABLE=1', '/CURRENTUSER', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART',
    ('/DIR="' + $compilerDirectory + '"')
) -WindowStyle Hidden -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "Inno Setup portable bootstrap returned $($process.ExitCode)." }

$compiler = Join-Path $compilerDirectory 'ISCC.exe'
$compilerHash = (Get-FileHash -LiteralPath $compiler -Algorithm SHA256).Hash.ToLowerInvariant()
$compilerSignature = Get-AuthenticodeSignature -LiteralPath $compiler
if ($compilerHash -ne $pin.compilerSha256 -or $compilerSignature.Status -ne 'Valid' -or
    $compilerSignature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne $pin.publisher) {
    throw 'Extracted ISCC integrity or publisher mismatch.'
}
$version = & $compiler --version
if ($LASTEXITCODE -ne 0 -or $version -ne $pin.version) {
    throw 'Installed ISCC version does not match the toolchain lock.'
}

[ordered]@{
    version = $pin.version
    architecture = $pin.architecture
    url = $pin.url
    bootstrapBytes = $pin.bytes
    bootstrapSha256 = $pin.sha256
    publisher = $pin.publisher
    signerThumbprint = $signature.SignerCertificate.Thumbprint
    authenticodeStatus = [string]$signature.Status
    compilerSha256 = $compilerHash
    cacheHit = !$downloaded
    acquisitionMilliseconds = $acquisitionMilliseconds
    verificationAndExtractionMilliseconds = $clock.ElapsedMilliseconds - $acquisitionMilliseconds
} | ConvertTo-Json -Compress
