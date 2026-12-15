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
$fileSecurity = [Security.AccessControl.FileSecurity]::new()
$fileSecurity.SetOwner($user)
$fileSecurity.SetAccessRuleProtection($true, $false)
foreach ($principal in @($user, $system)) {
    $fileSecurity.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', 'Allow'))
}

function Confirm-PrivateFixturePath([IO.FileSystemInfo] $entry, [Security.AccessControl.InheritanceFlags] $inheritance) {
    $actual = $entry.GetAccessControl()
    $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $approved = @($user.Value, $system.Value)
    if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $actual.AreAccessRulesProtected -or
        $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $user.Value -or
        $rules.Count -ne $approved.Count -or (Compare-Object $approved @($rules.IdentityReference.Value))) {
        throw 'Fixture owner or ACL verification failed.'
    }
    foreach ($rule in $rules) {
        if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl' -or
            $rule.InheritanceFlags -ne $inheritance -or $rule.PropagationFlags -ne 'None') {
            throw 'Fixture ACL verification failed.'
        }
    }
}

function Write-PrivateFixtureFile([string] $path, [byte[]] $content) {
    $stream = [IO.FileStream]::new($path, 'CreateNew', 'Write', 'None', 4096, 'None', $fileSecurity)
    try { $stream.Write($content, 0, $content.Length) }
    finally { $stream.Dispose() }
    Confirm-PrivateFixturePath ([IO.FileInfo]::new($path)) 'None'
}

[IO.Directory]::CreateDirectory($root, $security) | Out-Null
Confirm-PrivateFixturePath ([IO.DirectoryInfo]::new($root)) 'ContainerInherit,ObjectInherit'
foreach ($child in @('Config', 'State', 'Logs', 'Browser')) {
    $dir = [IO.Directory]::CreateDirectory((Join-Path $root $child), $security)
    Confirm-PrivateFixturePath $dir 'ContainerInherit,ObjectInherit'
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
Write-PrivateFixtureFile (Join-Path $config 'installation.json') ($encoding.GetBytes(($registration | ConvertTo-Json -Compress)))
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
    Write-PrivateFixtureFile (Join-Path $config 'secrets.bin') $ciphertext
} finally { [Array]::Clear($bytes, 0, $bytes.Length) }
Write-Output $root
