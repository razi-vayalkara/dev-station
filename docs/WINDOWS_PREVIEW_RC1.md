# DevStation 0.1.0-rc.1

Draft notes for the unsigned GitHub prerelease. Reuse the [accepted uninstall safety evidence](prs/PR-54-installer-reliability-timeout-handling.md#retained-reinstall-and-preview-decision).

## Preview release notes

DevStation brings local development projects, services, logs, PowerShell terminals and port inspection into one Windows app. It stores application data in per-user SQLite state. The installer bundles Node.js, .NET and SQLite. Uninstall through Windows Apps & Features retains application state for reinstall.

This unsigned prerelease targets Windows 11 x64 build 26100 or later and requires a supported Google Chrome Stable installation. Windows may display an unsigned publisher warning. Verify the installer SHA-256 before running it and keep Windows protections enabled. The first-party code uses MIT. Third-party notices are included in the installation. Download DevStation-Windows-MPL-Source.zip from this release for the corresponding MPL-covered source. [Windows requirements](../README.md) · [Privacy policy](PRIVACY.md) · [MPL source](WINDOWS_MPL_SOURCE.md)

## Redistribution

Verify the shipped notices and matching source companion against the [candidate audit](WINDOWS_REDISTRIBUTION_CANDIDATE.md#redistribution-requirements). Optional upstream research does not delay this preview.

## Exact-artifact Windows qualification

Execute this checklist after the versioned candidate is available. Use the installer from the same successful CI attempt as its build metadata. Record the candidate source commit, CI run and attempt, installer SHA-256, embedded manifest SHA-256, MPL ZIP SHA-256, Windows build, Chrome version, install path, tested account type, and result for each check.

- [ ] Verify `DevStation-Setup-x64.exe` and its build metadata against the CI checksum list. Verify the existing `DevStation-Windows-MPL-Source.zip` against the installed `MPL-SOURCE.json` and its companion checksum. The existing ZIP SHA-256 is `29c5e9bbc8145d44dfcb4cb67e7f18229c8034509d58a4515f8ce3345c032955`. [Source verification](WINDOWS_MPL_SOURCE.md)
- [ ] Verify Setup and `DevStation.exe` report product version `0.1.0-rc.1` and numeric file version `0.1.0.1`. Verify Apps & Features displays `0.1.0-rc.1`.
- [ ] Use a clean Windows 11 x64 build 26100 VM with supported Chrome Stable preinstalled. Disconnect networking before installation. Install and cold launch as a standard user. Check branding, both shortcuts, Chrome App Mode, service controls, logs, PowerShell, SQLite persistence, and uninstall retention. Complete the existing Windows qualification checklist and record separate evidence for privacy network observations. [Windows qualification](WINDOWS_DISTRIBUTION_QUALIFICATION.md) · [Privacy checks](PRIVACY.md)
- [ ] Record the results and retain the tested installer, metadata, checksum list, and matching source ZIP together. If any installer bytes change, repeat qualification with the replacement artifact. Keep distribution blocked until the licensing and qualification requirements are resolved and publication is separately approved. [Unsigned preview procedure](WINDOWS_UNSIGNED_PREVIEW.md)
