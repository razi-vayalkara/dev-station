param([Parameter(Mandatory)][string]$NodeExecutable)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
$wrapper = Get-Content -Raw -LiteralPath (Join-Path $root 'scripts/invoke-installer-standard-user.ps1')
$native = [regex]::Match($wrapper, '(?s)Add-Type -TypeDefinition @''\r?\n(.*?)\r?\n''@').Groups[1].Value
if (-not $native) { throw 'Installer token implementation could not be loaded.' }

$fixture = @'
public static partial class InstallerRunnerToken
{
    public static void TestDefaultDacl(string node, string child, string directory)
    {
        SafeAccessTokenHandle primary;
        Check(OpenProcessToken(GetCurrentProcess(), 0x0008, out primary), "OpenProcessToken(test query)");
        using (primary)
        using (var parent = WindowsIdentity.GetCurrent())
        {
            var original = AclBytes(ReadDefaultDacl(primary));
            var administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            string expectAdmin = new WindowsPrincipal(parent).IsInRole(administrators) ? "required" : "optional";
            using (var token = CreateRunnerToken())
            using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
            {
                if (!identity.User.Equals(parent.User)) throw new InvalidOperationException("The reduced token changed the account SID.");
                var acl = new RawAcl(2, 4);
                var unrelated = new SecurityIdentifier(WellKnownSidType.LocalServiceSid, null);
                var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
                acl.InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessDenied, GenericAll, unrelated, false, null));
                acl.InsertAce(1, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, GenericAll, system, false, null));
                acl.InsertAce(2, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, GenericAll, administrators, false, null));
                WriteDefaultDacl(token, acl);
                if (HasRunnerDefaultAccess(ReadDefaultDacl(token), identity.User))
                    throw new InvalidOperationException("The fixture unexpectedly has a user allow ACE.");

                EnsureRunnerDefaultDacl(token, identity.User);
                var corrected = ReadDefaultDacl(token);
                acl.InsertAce(3, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, GenericAll, identity.User, false, null));
                CheckAcl(acl, corrected, "Adding same-user access changed existing ACL entries.");
                EnsureRunnerDefaultDacl(token, identity.User);
                CheckAcl(corrected, ReadDefaultDacl(token), "A sufficient user ACE must remain byte-for-byte unchanged.");
                int exitCode = RunWithToken(token, identity.User, node, new[] { "--input-type=commonjs", "-e", child, expectAdmin }, directory);
                if (exitCode != 0) throw new InvalidOperationException("Reduced-token child failed: " + exitCode);

                acl.RemoveAce(3);
                acl.InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessDenied, GenericAll, identity.User, false, null));
                WriteDefaultDacl(token, acl);
                bool rejected = false;
                try { EnsureRunnerDefaultDacl(token, identity.User); }
                catch (InvalidOperationException error)
                {
                    if (!error.Message.Contains("explicitly denies")) throw;
                    rejected = true;
                }
                if (!rejected) throw new InvalidOperationException("An explicit deny for the runner user must prevent adding access.");
                CheckAcl(acl, ReadDefaultDacl(token), "The explicit deny or another ACL entry changed.");
            }
            if (Convert.ToBase64String(original) != Convert.ToBase64String(AclBytes(ReadDefaultDacl(primary))))
                throw new InvalidOperationException("The original process token DACL changed.");
        }
    }

    static byte[] AclBytes(RawAcl acl)
    {
        var bytes = new byte[acl.BinaryLength];
        acl.GetBinaryForm(bytes, 0);
        return bytes;
    }

    static void CheckAcl(RawAcl expected, RawAcl actual, string message)
    {
        if (Convert.ToBase64String(AclBytes(expected)) != Convert.ToBase64String(AclBytes(actual)))
            throw new InvalidOperationException(message);
    }
}
'@
Add-Type -TypeDefinition ($native + "`n" + $fixture)

$child = @'
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { join } = require('node:path')
const { randomBytes } = require('node:crypto')
assert.equal(randomBytes(16).length, 16)
const result = spawnSync(join(process.env.SystemRoot, 'System32', 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], {
  encoding: 'utf8', timeout: 8000, windowsHide: true,
})
assert.ifError(result.error)
assert.equal(result.status, 0, 'whoami /groups failed under the reduced token')
assert.match(result.stdout, /"S-1-16-8192"/, 'The reduced token must have medium integrity')
const admin = result.stdout.split(/\r?\n/).find((line) => line.includes('"S-1-5-32-544"'))
if (admin || process.argv[1] === 'required') assert.match(admin ?? '', /\bdeny only\b/i)
'@
[InstallerRunnerToken]::TestDefaultDacl($NodeExecutable, $child, $root)
