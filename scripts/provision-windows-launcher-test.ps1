[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string] $RuntimeRoot,
    [Parameter(Mandatory = $true)][guid] $FixtureId,
    [Parameter(Mandatory = $true)][ValidateRange(1,65535)][int] $WebPort,
    [Parameter(Mandatory = $true)][ValidateRange(1,65535)][int] $DaemonPort,
    [Parameter(Mandatory = $true)][switch] $DisposableDatabase
)
$ErrorActionPreference = 'Stop'
if (-not $DisposableDatabase -or $WebPort -eq $DaemonPort -or $FixtureId -eq [guid]::Empty) {
    throw 'Disposable fixture ID and separate ports are required.'
}
$runtime = Get-Item -LiteralPath ([IO.Path]::GetFullPath($RuntimeRoot))
if (-not $runtime.PSIsContainer -or ($runtime.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected a real packaged runtime directory.'
}
[uri]$database = $null
if (-not [uri]::TryCreate($env:DEVSTATION_PACKAGE_DATABASE_URL, [UriKind]::Absolute, [ref]$database) -or
    $database.Scheme -notin @('postgresql', 'postgres') -or $database.Host -ne '127.0.0.1' -or
    $database.AbsolutePath -ne '/devstation' -or $database.Port -lt 1 -or $database.UserInfo -notmatch '^[^:]+:.+$' -or
    $database.Fragment -or $database.Query -notin @('', '?schema=public')) {
    throw 'Set DEVSTATION_PACKAGE_DATABASE_URL to an explicitly selected disposable loopback devstation database.'
}
try {
    $keyBytes = [Convert]::FromBase64String($env:DEVSTATION_ENV_ENCRYPTION_KEY)
    $validKey = $keyBytes.Length -eq 32 -and [Convert]::ToBase64String($keyBytes) -ceq $env:DEVSTATION_ENV_ENCRYPTION_KEY
    [Array]::Clear($keyBytes, 0, $keyBytes.Length)
    if (-not $validKey) { throw 'Invalid key' }
} catch { throw 'Supply the disposable database encryption key as canonical Base64 encoding of 32 bytes.' }

$root = Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)) ('DevStation.Test.' + $FixtureId.ToString('N'))
if (Test-Path -LiteralPath $root) { throw 'The disposable configuration directory already exists.' }
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$security = New-Object Security.AccessControl.DirectorySecurity
$security.SetOwner($user)
$security.SetAccessRuleProtection($true, $false)
foreach ($principal in @($user, $system)) {
    $rule = New-Object Security.AccessControl.FileSystemAccessRule(
        $principal, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'
    )
    $security.AddAccessRule($rule)
}
[IO.Directory]::CreateDirectory($root, $security) | Out-Null
foreach ($child in @('Config', 'State', 'Logs', 'Browser')) {
    [IO.Directory]::CreateDirectory((Join-Path $root $child), $security) | Out-Null
}
$encoding = [Text.UTF8Encoding]::new($false)
$config = Join-Path $root 'Config'
$registration = @{
    schemaVersion = 1
    installationId = $FixtureId.ToString()
    runtimeRoot = $runtime.FullName
    webPort = $WebPort
    daemonPort = $DaemonPort
}
[IO.File]::WriteAllText((Join-Path $config 'installation.json'), ($registration | ConvertTo-Json -Compress), $encoding)
$random = [Security.Cryptography.RandomNumberGenerator]::Create()
try {
    $tokenBytes = New-Object byte[] 32
    $random.GetBytes($tokenBytes)
    $token = [Convert]::ToBase64String($tokenBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    [Array]::Clear($tokenBytes, 0, $tokenBytes.Length)
} finally { $random.Dispose() }
$secrets = @{
    schemaVersion = 1
    installationId = $FixtureId.ToString()
    databaseUrl = $env:DEVSTATION_PACKAGE_DATABASE_URL
    daemonAuthToken = $token
    environmentEncryptionKey = $env:DEVSTATION_ENV_ENCRYPTION_KEY
}
Add-Type -AssemblyName System.Security
$bytes = $encoding.GetBytes(($secrets | ConvertTo-Json -Compress))
try {
    $ciphertext = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
    [IO.File]::WriteAllBytes((Join-Path $config 'secrets.bin'), $ciphertext)
} finally { [Array]::Clear($bytes, 0, $bytes.Length) }
Write-Output $root
