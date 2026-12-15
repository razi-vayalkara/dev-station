param(
    [ValidateSet('Create', 'Verify')][string]$Action,
    [ValidatePattern('^[0-9a-f]{32}$')][string]$Id
)

$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) "DevStation.SQLite.$Id"
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$principals = @($user.Value, $system.Value)

if ($Action -eq 'Create') {
    if (Test-Path -LiteralPath $root) { throw 'The fixture already exists.' }
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetOwner($user)
    $security.SetAccessRuleProtection($true, $false)
    foreach ($principal in @($user, $system)) {
        $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $principal, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    [void][IO.Directory]::CreateDirectory($root, $security)
}

function Assert-PrivateItem([IO.FileSystemInfo]$Entry, [bool]$Directory) {
    if ($Entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected SQLite fixture.' }
    $acl = $Entry.GetAccessControl()
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $user.Value -or
        $acl.AreAccessRulesProtected -ne $Directory -or $rules.Count -ne 2 -or
        (Compare-Object $principals @($rules.IdentityReference.Value))) { throw 'Unexpected SQLite fixture owner or ACL.' }
    foreach ($rule in $rules) {
        if ($rule.FileSystemRights -ne 'FullControl' -or $rule.AccessControlType -ne 'Allow' -or
            $rule.IsInherited -eq $Directory) { throw 'Unexpected SQLite fixture access grant.' }
    }
}

Assert-PrivateItem (Get-Item -LiteralPath $root) $true
Get-ChildItem -LiteralPath $root -File -Force | ForEach-Object { Assert-PrivateItem $_ $false }
