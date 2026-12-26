<p align="center">
  <img src="app/icon.png" width="96" height="96" alt="Local Station logo">
</p>

<h1 align="center">Local Station</h1>

<p align="center">Your local development workspace for Windows.</p>

<p align="center">
  <a href="https://github.com/razi-vayalkara/local-station/releases"><img src="https://img.shields.io/badge/Download%20for%20Windows-0078D4?style=for-the-badge&amp;logo=windows&amp;logoColor=white" alt="Download for Windows"></a>
</p>

<p align="center">
  <a href="https://github.com/razi-vayalkara/local-station/releases"><img src="https://img.shields.io/github/v/release/razi-vayalkara/local-station?label=release" alt="Latest stable release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16835D" alt="MIT license"></a>
  <a href="https://github.com/razi-vayalkara/local-station/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/razi-vayalkara/local-station/ci.yml?branch=main&amp;label=build" alt="Build status on main"></a>
</p>

Local Station brings local development projects, services, live logs, PowerShell and port inspection into one workspace. Register your project folders, manage your development processes and open your preferred editor without switching between tools.

## Features

- **Projects and quick actions** — register local folders, open projects in an installed IDE, reveal folders in File Explorer and reopen recent projects.
- **Service management** — configure commands, ordered pre-commands and environment profiles, then start, stop or restart services.
- **Live logs and PowerShell** — inspect service output and work with interactive terminals in the same window.
- **Port inspection** — identify local TCP and UDP listeners and review processes before stopping them.
- **Local persistence** — retain projects and settings in per-user SQLite storage with encrypted sensitive environment values.
- **Light and dark appearance** — choose the theme that suits your workspace.

See [Import a workspace](docs/WORKSPACE_IMPORT.md) to review detected services, rescan a project, switch local branches and start a saved run profile.

## Screenshots

![Project details with a running service and live logs](docs/images/project-services.png)

![Project details and terminal panel in dark mode](docs/images/project-dark.png)

## System requirements

Local Station is available for **Windows 11 x64 only**, build 26100 or later. A supported **Google Chrome Stable** installation is required for the application window. Setup includes Node.js, .NET and SQLite.

## Installation

1. Download `LocalStation-Setup-x64.exe` (or `DevStation-Setup-x64.exe` for earlier releases) and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/razi-vayalkara/local-station/releases).
2. Open PowerShell in the download directory and verify the installer checksum.

   ```powershell
   Get-FileHash .\LocalStation-Setup-x64.exe -Algorithm SHA256
   ```

   For an earlier release, run the same command with its installer filename. Compare the result with the installer entry in `SHA256SUMS.txt`. Stop if they differ.
3. Run the installer and follow the prompts. File verification may take several minutes.
4. Launch Local Station from the Start menu and add an existing project or register a new project folder.

> **Windows SmartScreen Notice**
>
> Local Station currently ships with an unsigned Windows installer. Windows SmartScreen may display a security warning during installation. If you downloaded the installer from the official GitHub Releases page and verified its checksum, select More info → Run anyway, when available. Do not disable Windows security protections.

### Upgrade

Download and verify the latest installer, then run it under the same Windows account as your existing installation. Select the upgrade option and review any running workloads before confirming. Your projects, SQLite data and encrypted settings are kept. Back up important data beforehand. Existing DevStation installations may retain their original shortcut and Apps & Features display names.

## Privacy, security and removal

Use trusted projects on your own Windows account. Services and terminal commands run with your permissions. The web interface and daemon listen on loopback. Chrome and commands you run can access the network. Logs and terminal output may contain secrets, so redact them before sharing.

To uninstall, open **Settings → Apps → Installed apps**, find Local Station (or DevStation on an upgraded installation) and select **Uninstall**. Review running workloads before confirming. Removal stops owned services and closes terminals while retaining your project files, local database and encrypted settings for reinstall.

[Privacy policy](docs/PRIVACY.md) · [Release and signing policy](docs/CODE_SIGNING_POLICY.md) · [Backups and data retention](docs/DATABASE.md)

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

Use the supplied web command. Its custom HTTP server handles live event streams and terminal WebSockets. For native folder selection, run the daemon in an interactive Windows desktop session. You can also use the built-in Local Station Explorer under **Settings → File & Folder Selection**.

[Architecture](docs/ARCHITECTURE.md) · [Daemon operations](docs/DAEMON.md) · [Development workflow](docs/DEVELOPMENT_WORKFLOW.md)

### Verification

| Check | Commands |
| --- | --- |
| Types and lint | `npm.cmd run typecheck`, `npm.cmd run daemon:typecheck`, `npm.cmd run lint` |
| Persistence and daemon | `npm.cmd run test:persistence`, `npm.cmd run test:persistence:integration`, `npm.cmd run test:daemon` |
| Builds | `npm.cmd run build`, `npm.cmd run daemon:build` |

## Contributing and support

[Report a bug or request a feature](https://github.com/razi-vayalkara/local-station/issues). For vulnerabilities, follow the [security policy](SECURITY.md) and keep sensitive details private. Before contributing, read the [contribution guidelines](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md).

## License

Local Station’s first-party code and artwork use the [MIT License](LICENSE). Third-party components retain their own licenses and notices. See the [redistribution details](docs/WINDOWS_REDISTRIBUTION_CANDIDATE.md) and [MPL source archive](https://github.com/razi-vayalkara/local-station/releases/latest/download/DevStation-Windows-MPL-Source.zip).
