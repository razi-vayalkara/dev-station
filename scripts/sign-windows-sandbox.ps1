param(
    [string]$Mode = 'sign',
    [string]$Path
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:DEVSTATION_SANDBOX_SIGNING -ne 'true') {
    throw 'Disposable signing requires an isolated GitHub-hosted Windows runner.'
}
Import-Module -Name (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1')

switch ($Mode) {
    'create' {
        $settings = @{
            Type = 'CodeSigningCert'
            Subject = 'CN=DevStation Release Sandbox'
            CertStoreLocation = 'Cert:\CurrentUser\My'
            HashAlgorithm = 'SHA256'
            KeyAlgorithm = 'RSA'
            KeyLength = 3072
            NotAfter = (Get-Date).AddDays(2)
        }
        $cert = New-SelfSignedCertificate @settings
        $file = Join-Path $env:RUNNER_TEMP "$($cert.Thumbprint).cer"
        "DEVSTATION_SANDBOX_THUMBPRINT=$($cert.Thumbprint)" >> $env:GITHUB_ENV
        Export-Certificate -Cert $cert -FilePath $file | Out-Null
        # The isolated hosted VM allows machine trust without the user-root confirmation dialog.
        Import-Certificate -FilePath $file -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
        $sha = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
        "DEVSTATION_SIGN_CERTIFICATE_SHA256=$sha" >> $env:GITHUB_ENV
    }
    'clean' {
        $thumbprint = $env:DEVSTATION_SANDBOX_THUMBPRINT
        if (-not $thumbprint) { return }
        if ($thumbprint -cnotmatch '^[0-9A-F]{40}$') { throw 'Invalid sandbox certificate ID.' }
        Remove-Item -LiteralPath "Cert:\LocalMachine\Root\$thumbprint" -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath "Cert:\CurrentUser\My\$thumbprint" -DeleteKey -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $env:RUNNER_TEMP "$thumbprint.cer") -ErrorAction SilentlyContinue
    }
    'sign' {
        if ($env:DEVSTATION_SANDBOX_THUMBPRINT -cnotmatch '^[0-9A-F]{40}$') {
            throw 'Missing disposable signing certificate.'
        }
        $cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$env:DEVSTATION_SANDBOX_THUMBPRINT"
        $signature = Set-AuthenticodeSignature -LiteralPath $Path -Certificate $cert -HashAlgorithm SHA256
        if ($signature.Status -ne 'Valid') { throw 'Disposable Authenticode signing failed.' }
    }
    default { throw 'Unknown disposable signing mode.' }
}
