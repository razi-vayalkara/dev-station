# DevStation 0.1.0-rc.1

Draft release notes for the first public Windows preview. Public distribution is blocked pending the copyright notice findings and versioned installer qualification below.

## Preview release notes

DevStation brings local development projects, services, logs, PowerShell terminals and port inspection into one Windows app. It stores application data in per-user SQLite state. The installer bundles Node.js, .NET and SQLite. Uninstall through Windows Apps & Features retains application state for reinstall.

This unsigned prerelease targets Windows 11 x64 build 26100 or later and requires a supported Google Chrome Stable installation. Windows may display an unsigned publisher warning. Verify the installer SHA-256 before running it and keep Windows protections enabled. The first-party code uses MIT. Third-party notices and the matching MPL source ZIP accompany the installer. [Windows requirements](../README.md) · [Privacy policy](PRIVACY.md) · [MPL source](WINDOWS_MPL_SOURCE.md)

## Copyright notice gaps

The packaged attribution records declared MIT terms and upstream authors where original copyright texts could not be recovered. The open items are the two Timer cssnano adapters and the locked Rust crates `qstring`, `parcel_sourcemap`, `seahash`, and `st-map`. Release-matched SWC link maps and complete Next.js ncc module maps were also unavailable. The audit identifies the locked build inputs covered by the current notices. [Redistribution evidence](WINDOWS_REDISTRIBUTION_CANDIDATE.md)

1. Check each locked source revision, release archive and upstream history for the original notice. Record the version, source URL, digest, and evidence for each item. Check for notice files and headers retained in earlier source history that also apply to the shipped revision.
2. If a gap remains, send one consolidated request per relevant upstream project for the version-matched copyright text and any authoritative build inventory it has. Follow up once after seven calendar days if needed. Review the evidence at the end of 14 calendar days. Record which items were resolved and which still block distribution. Silence leaves an item open.
3. Add verified text and coverage to the notice files. Rebuild and requalify if installer bytes change. If gaps remain at the review, keep public distribution blocked and bring the specific unresolved items back for a decision.

## Exact-artifact Windows qualification

Execute this checklist after the versioned candidate is available. Use the installer from the same successful CI attempt as its build metadata. Record the candidate source commit, CI run and attempt, installer SHA-256, embedded manifest SHA-256, MPL ZIP SHA-256, Windows build, Chrome version, install path, tested account type, and result for each check.

- [ ] Verify `DevStation-Setup-x64.exe` and its build metadata against the CI checksum list. Verify the existing `DevStation-Windows-MPL-Source.zip` against the installed `MPL-SOURCE.json` and its companion checksum. The existing ZIP SHA-256 is `29c5e9bbc8145d44dfcb4cb67e7f18229c8034509d58a4515f8ce3345c032955`. [Source verification](WINDOWS_MPL_SOURCE.md)
- [ ] Verify Setup and `DevStation.exe` report product version `0.1.0-rc.1` and numeric file version `0.1.0.1`. Verify Apps & Features displays `0.1.0-rc.1`.
- [ ] Use a clean Windows 11 x64 build 26100 VM with supported Chrome Stable preinstalled. Disconnect networking before installation. Install and cold launch as a standard user. Check branding, both shortcuts, Chrome App Mode, service controls, logs, PowerShell, SQLite persistence, and uninstall retention. Complete the existing Windows qualification checklist and record separate evidence for privacy network observations. [Windows qualification](WINDOWS_DISTRIBUTION_QUALIFICATION.md) · [Privacy checks](PRIVACY.md)
- [ ] Record the results and retain the tested installer, metadata, checksum list, and matching source ZIP together. If any installer bytes change, repeat qualification with the replacement artifact. Keep distribution blocked until the licensing and qualification requirements are resolved and publication is separately approved. [Unsigned preview procedure](WINDOWS_UNSIGNED_PREVIEW.md)
