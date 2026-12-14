<p align="center">
  <img src="app/icon.png" width="96" height="96" alt="DevStation logo">
</p>

<h1 align="center">DevStation</h1>

<p align="center">Run your local services, follow live logs and open PowerShell in one workspace.</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-11%20x64-0078D4" alt="Windows 11 x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16835D" alt="MIT license"></a>
  <a href="https://github.com/razi-vayalkara/dev-station/releases/tag/v0.1.0-rc.1"><img src="https://img.shields.io/github/v/release/razi-vayalkara/dev-station?include_prereleases&amp;label=release" alt="Latest release including prereleases"></a>
  <a href="https://github.com/razi-vayalkara/dev-station/releases"><img src="https://img.shields.io/github/downloads/razi-vayalkara/dev-station/total?label=downloads" alt="Total release asset downloads"></a>
  <a href="https://github.com/razi-vayalkara/dev-station/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/razi-vayalkara/dev-station/ci.yml?branch=main&amp;label=build" alt="Build status on main"></a>
</p>

<p align="center">
  <strong><a href="https://github.com/razi-vayalkara/dev-station/releases/download/v0.1.0-rc.1/DevStation-Setup-x64.exe">Download for Windows</a></strong>
  · <a href="https://github.com/razi-vayalkara/dev-station/releases/tag/v0.1.0-rc.1">v0.1.0-rc.1 release notes</a>
  · <a href="https://github.com/razi-vayalkara/dev-station/releases/download/v0.1.0-rc.1/SHA256SUMS.txt">SHA-256 checksums</a>
</p>

DevStation brings your local development projects together. Start a frontend and API, watch their output and see which process is using a busy port without switching between terminal windows.

**Available only for Windows 11 x64.** The current release is an unsigned experimental preview.

## What you can do

| Feature | How it helps |
| --- | --- |
| Projects | Create a project or add an existing folder. Reopen recent projects with their saved service settings. |
| Service controls | Save startup commands and environment profiles, then start, stop or restart services. |
| Integrated PowerShell | Open interactive terminals alongside your running services. |
| Live logs | Follow service output as it arrives and spot startup errors. |
| Port management | Find the process using a local TCP or UDP port before deciding what to stop. |
| Local storage | Keep projects and settings in per-user SQLite storage. DevStation encrypts sensitive environment values. |

<details>
<summary>View the Home screen in light and dark modes</summary>

These screenshots show an earlier development build while the project list was loading.

| Light | Dark |
| --- | --- |
| ![Light Home screen with options to create or add a project](docs/images/home-light.png) | ![Dark Home screen with the project sidebar and terminal shortcut](docs/images/home-dark.png) |

</details>

## Install on Windows

You need **Windows 11 x64 build 26100 or later** and **Google Chrome Stable** for the app window. Setup includes Node.js, .NET and SQLite. You don’t need to install them separately to run DevStation.

> [!WARNING]
> The installer is unsigned. Windows may show an unknown publisher or SmartScreen warning. Keep Windows protections enabled. If your organization requires signed software, skip this preview. Back up important data before trying it.

1. Download `DevStation-Setup-x64.exe` and `SHA256SUMS.txt` from the [preview release](https://github.com/razi-vayalkara/dev-station/releases/tag/v0.1.0-rc.1).
2. Open PowerShell in your download folder and run `Get-FileHash .\DevStation-Setup-x64.exe -Algorithm SHA256`. Compare the hash with the installer entry in `SHA256SUMS.txt`. Stop if they differ. A matching hash verifies file integrity but cannot identify the publisher.
3. Run the installer and follow the prompts. File verification can take several minutes.
4. Launch **DevStation** from the Start menu. Choose **Add Existing Project** to select your project folder, or **Create Project** to start a new one.

## Privacy, security and removal

Use DevStation with trusted projects on your own Windows account. Services and terminal commands run with your permissions. The web interface and daemon listen on loopback. Chrome and commands you run can access the network. Logs and terminal output may contain secrets. Redact them before sharing.

To uninstall, open **Settings → Apps → Installed apps**, find **DevStation** and select **Uninstall**. Review the listed workloads before confirming. Removal stops DevStation services and closes its terminals. Your project files, local database and encrypted settings remain on disk for reinstall.

[Privacy policy](docs/PRIVACY.md) · [Code signing policy](docs/CODE_SIGNING_POLICY.md) · [Backups and data retention](docs/DATABASE.md)

## Build from source

For development, use Windows 11 x64, Node.js 22.23.5 and npm. The native helpers require .NET Framework 4.x.

1. Run `npm.cmd ci` from the repository root and copy `.env.example` to `.env`.
2. Set `DEVSTATION_SQLITE_FILE` to an absolute path in an existing directory. Follow the instructions in [`.env.example`](.env.example) to generate a separate `DEVSTATION_ENV_ENCRYPTION_KEY`.
3. Run `npm.cmd run daemon:secret` and save the result as `DAEMON_AUTH_TOKEN`. Keep the web and daemon addresses on loopback with matching port settings. Keep credentials out of source control, browser code and logs.
4. Run `npm.cmd run db:generate`. The daemon initializes the development database on first launch.

Start the two processes in separate terminals.

| Process | Command |
| --- | --- |
| Daemon | `npm.cmd run daemon:dev` |
| Web app | `npm.cmd run dev` |

Use the supplied web command. Its custom HTTP server handles live event streams and terminal WebSockets. For native folder selection, run the daemon in an interactive Windows desktop session. You can also use the built-in DevStation Explorer under **Settings → File & Folder Selection**.

[Architecture](docs/ARCHITECTURE.md) · [Daemon operations](docs/DAEMON.md) · [Development workflow](docs/DEVELOPMENT_WORKFLOW.md)

### Verification

| Check | Commands |
| --- | --- |
| Types and lint | `npm.cmd run typecheck`, `npm.cmd run daemon:typecheck`, `npm.cmd run lint` |
| Persistence and daemon | `npm.cmd run test:persistence`, `npm.cmd run test:persistence:integration`, `npm.cmd run test:daemon` |
| Builds | `npm.cmd run build`, `npm.cmd run daemon:build` |

## Contributing and support

[Report a bug or request a feature](https://github.com/razi-vayalkara/dev-station/issues). For vulnerabilities, follow the [security policy](SECURITY.md) and keep sensitive details private. Before contributing, read the [contribution guidelines](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md).

## License

DevStation’s first-party code and artwork use the [MIT License](LICENSE). Third-party components retain their own licenses and notices. See the [redistribution details](docs/WINDOWS_REDISTRIBUTION_CANDIDATE.md) and [MPL source archive](https://github.com/razi-vayalkara/dev-station/releases/download/v0.1.0-rc.1/DevStation-Windows-MPL-Source.zip).
