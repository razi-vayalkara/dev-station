# DevStation

<img src="app/icon.png" alt="DevStation logo" width="96" height="96">

DevStation is a local, Windows-first control plane for registered development projects, structured service processes, ports, retained live logs, and interactive Windows PowerShell terminals. It is intended for one trusted local developer and is not a remote administration service or an operating-system sandbox.

## Requirements

- Windows 11 x64 (the verified platform; supported native helpers require x64 Windows and .NET Framework 4.x)
- Node.js 22.23.5 for development and packaging
- npm and the repository lockfile

Copy `.env.example` to `.env`, set `DEVSTATION_SQLITE_FILE` to an absolute path in an existing directory, generate a separate `DEVSTATION_ENV_ENCRYPTION_KEY`, create a high-entropy `DAEMON_AUTH_TOKEN` with `npm.cmd run daemon:secret`, and keep the daemon and web Host/port values on loopback and mutually consistent. Never expose the bearer token to browser code or logs.

## Development

Generate the SQLite client, then start the daemon and web runtime in separate terminals. The daemon initializes the development database the first time it starts.

```powershell
npm.cmd ci
npm.cmd run db:generate
npm.cmd run daemon:dev
npm.cmd run dev
```

The supported development server uses the custom HTTP entry point and Webpack workflow. Do not replace it with a separate `next dev` listener because fixed SSE and WebSocket routes belong to the custom server.

## Windows installation

The Windows installer includes the application runtime, Node.js, .NET, and the verified SQLite binding. It requires Windows 11 x64 and supported Chrome. Setup creates the application database in private per-user storage and preserves it during uninstall. Start the installed application through its launcher or shortcuts. See [installation and database maintenance](docs/DATABASE.md).

Settings â†’ File & Folder Selection controls Browse in project and service forms. DevStation Explorer is the default. System Default uses `DevStation.FolderPicker.exe` and requires the daemon to run in the interactive Windows desktop session. If the dialog is behind the browser, check the taskbar or cancel the selection in DevStation. Use the explicit Explorer fallback or type a local folder path if native selection is unavailable.

## Verification

Primary checks are `npm.cmd run typecheck`, `npm.cmd run daemon:typecheck`, `npm.cmd run lint`, `npm.cmd run test:persistence`, `npm.cmd run test:persistence:integration`, `npm.cmd run test:daemon`, `npm.cmd run build`, and `npm.cmd run daemon:build`. Database status and connectivity commands are listed in `package.json`.

See [the architecture](docs/ARCHITECTURE.md), [daemon operations](docs/DAEMON.md), [database operations](docs/DATABASE.md), [development workflow](docs/DEVELOPMENT_WORKFLOW.md), and [PR-10 release-readiness record](docs/prs/PR-10-runtime-hardening.md) for security boundaries, resource limits, recovery behavior, and current residual risks.
