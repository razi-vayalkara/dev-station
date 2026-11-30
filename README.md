# DevStation

DevStation is a local, Windows-first control plane for registered development projects, structured service processes, ports, retained live logs, and interactive Windows PowerShell terminals. It is intended for one trusted local developer and is not a remote administration service or an operating-system sandbox.

## Requirements

- Windows 11 x64 (the verified platform; supported native helpers require x64 Windows and .NET Framework 4.x)
- Node.js 20.9 or newer; Node.js 22.23.3 is the release-readiness verification runtime
- PostgreSQL with separate application and test databases
- npm and the repository lockfile

Copy `.env.example` to `.env`, set `DATABASE_URL`, create a high-entropy `DAEMON_AUTH_TOKEN` with `npm.cmd run daemon:secret`, and keep the daemon and web Host/port values on loopback and mutually consistent. Never expose the bearer token to browser code or logs.

## Development

Prepare the database and generated client, then start the daemon and web runtime in separate terminals:

```powershell
npm.cmd ci
npm.cmd run db:generate
npm.cmd run db:migrate:deploy
npm.cmd run daemon:dev
npm.cmd run dev
```

The supported development server uses the custom HTTP entry point and Webpack workflow. Do not replace it with a separate `next dev` listener because fixed SSE and WebSocket routes belong to the custom server.

## Production startup

```powershell
npm.cmd ci
npm.cmd run db:generate
npm.cmd run db:migrate:deploy
npm.cmd run build
npm.cmd run daemon:build
npm.cmd run daemon:start
npm.cmd run start
```

Run the daemon and web commands as separate supervised processes under the same Windows user. Stop them with Ctrl+C or a normal termination signal and allow their bounded shutdown paths to complete. Deploy `dist/daemon`, `.next`, `public`, `package.json`, the lockfile, production dependencies, the generated Prisma client, and all four native helper executables under `dist/daemon/windows`.

Run production from the built project checkout. The custom web entry point loads `scripts/web-http-listener.mjs` and the local transport modules at startup. See [HTTP reception and transport deadlines](docs/DAEMON.md).

Settings → File & Folder Selection controls Browse in project and service forms. DevStation Explorer is the default. System Default uses `DevStation.FolderPicker.exe` and requires the daemon to run in the interactive Windows desktop session. If the dialog is behind the browser, check the taskbar or cancel the selection in DevStation. Use the explicit Explorer fallback or type a local folder path if native selection is unavailable.

## Verification

Primary checks are `npm.cmd run typecheck`, `npm.cmd run daemon:typecheck`, `npm.cmd run lint`, `npm.cmd run test:persistence`, `npm.cmd run test:persistence:integration`, `npm.cmd run test:daemon`, `npm.cmd run build`, and `npm.cmd run daemon:build`. Database status and connectivity commands are listed in `package.json`.

See [the architecture](docs/ARCHITECTURE.md), [daemon operations](docs/DAEMON.md), [database operations](docs/DATABASE.md), [development workflow](docs/DEVELOPMENT_WORKFLOW.md), and [PR-10 release-readiness record](docs/prs/PR-10-runtime-hardening.md) for security boundaries, resource limits, recovery behavior, and current residual risks.
