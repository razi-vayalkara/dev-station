# First unsigned Windows preview

This procedure is for an explicitly authorized public prerelease in the same Windows x64 installer form planned for signed production. The first preview is `v0.1.0-rc.1`. The stable production release remains subject to the [code signing policy](CODE_SIGNING_POLICY.md) and the [release operations runbook](WINDOWS_RELEASE_OPERATIONS.md). The existing release workflow targets the private sandbox only. [Preview release notes and qualification](WINDOWS_PREVIEW_RC1.md)

## Before staging

1. Obtain owner approval for the first-party license and redistribution. Close the release blockers in the [redistribution audit](WINDOWS_REDISTRIBUTION_AUDIT.md). Complete the [privacy network checks](PRIVACY.md) and [Windows qualification](WINDOWS_DISTRIBUTION_QUALIFICATION.md) on disposable Windows 11 x64 fixtures. Record the supported Chrome and Windows versions, install and uninstall behavior, and retained data.
2. Set the preview version in `package.json` and both root version fields in `package-lock.json` in a reviewed PR. Keep Git tag creation for the approved release step. Use the reviewed release commit with a passing full CI gate. Record the promotion PR, exact commit, CI run and attempt, and verified runtime artifact and manifest digests.
3. Reuse the unsigned candidate produced by the same verified CI attempt. Check the installer, `DevStation-Setup-x64.build.json`, and `SHA256SUMS.txt` against the recorded source and the final bytes. Prepare the checksummed [MPL source companion](WINDOWS_MPL_SOURCE.md) and confirm it matches the installed source inventory. Keep the original bundle for a retry. Qualify the exact installer before attaching it to a draft.

## Approval and publication

After explicit owner authorization to stage, use the repository's GitHub Releases UI with the approved release commit and protected preview tag. Keep the release as a draft while attaching and verifying the installer, build metadata, MPL source companion and checksum list. Use the prerelease setting and leave the stable release channel alone. The download page should describe the development workflow, local port and process controls, PowerShell, Windows requirements, publisher status, and uninstall and retention behavior. Link to the privacy and code signing policies.

Get separate publication approval for that exact draft and bundle. Release notes should clearly say **Unsigned Windows preview**. Windows may warn about the unsigned installer. A checksum establishes integrity against the published digest. Leave Windows protections enabled and use the source build instructions if your policy requires a signed installer. The preview creates no production signing exception or unsigned fallback for production.

Once separately approved and publicly released, record the permanent download and source links for the SignPath application. Apply only after reconciling the installer audit, role, MFA, privacy and verifiable-build requirements. [SignPath Foundation terms](https://signpath.org/terms)
