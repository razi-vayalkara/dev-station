# Daemon development

DevStation's daemon is an independent Node.js process. It owns no UI lifecycle and does not stop merely because Next.js stops. This foundation provides authenticated health, readiness, and safe system metadata only; it does not start projects or expose process, filesystem, port, log, or terminal operations.

## Local configuration

Copy `.env.example` to the ignored `.env` if it does not already exist. Preserve the existing `DATABASE_URL` and add:

```dotenv
DAEMON_HOST="127.0.0.1"
DAEMON_PORT="7701"
DAEMON_URL="http://127.0.0.1:7701"
DAEMON_AUTH_TOKEN="<generated secret>"
```

Generate a 32-byte base64url token locally:

```powershell
npm.cmd run daemon:secret
```

Copy the output into the ignored `.env`. Never commit the value, put it in a `NEXT_PUBLIC_` variable, pass it in a URL, or paste it into browser code. Next.js and the daemon read the same root `.env`, but only server-side code imports the gateway configuration.

`DAEMON_HOST` accepts only `127.0.0.1` or `::1`. `DAEMON_PORT` must be an integer from 1 through 65535. `DAEMON_URL` must use plain local `http:`, match the configured host and port exactly, and contain no credentials, path, query, or fragment. HTTP is acceptable here because traffic never leaves loopback and the high-entropy credential is not exposed to the browser; future remote transport would require a different security model.

## Development startup

Start Next.js and the daemon in separate terminals:

```powershell
npm.cmd run dev -- --hostname 127.0.0.1 --port 7700
npm.cmd run daemon:dev
```

The daemon validates all configuration before opening a listener. Starting either runtime does not start the other, and starting the daemon does not start registered projects.

## Production-style startup

Build both artifacts:

```powershell
npm.cmd run build
npm.cmd run daemon:build
```

Then start them independently:

```powershell
npm.cmd run start -- --hostname 127.0.0.1 --port 7700
npm.cmd run daemon:start
```

`daemon:build` regenerates Prisma Client before compiling. `daemon:start` executes `dist/daemon/src/index.js` with Node. Generated Prisma source is compiled into the daemon output; `tsx` is not used for production startup.

## HTTP endpoints

Every daemon endpoint requires the server-only header `Authorization: Bearer <DAEMON_AUTH_TOKEN>` and the configured exact `Host`. Direct requests containing an `Origin` are rejected. Responses use `Cache-Control: no-store` and consistent JSON envelopes.

| Endpoint | Success | Failure behavior |
| --- | --- | --- |
| `GET /health/live` | Daemon version and `live` | Independent of database connectivity |
| `GET /health/ready` | Database availability and check latency | `503 DATABASE_UNAVAILABLE` on failure or deadline |
| `GET /system/info` | Version, platform, uptime | No environment, credential, path, or user inventory |

The browser never calls these endpoints. It calls the fixed same-origin `GET /api/daemon/status` gateway, which can report Not configured, Connected, Degraded, or Disconnected. Connecting is the browser's initial in-flight state.

## Shutdown behavior

SIGINT and SIGTERM begin the same idempotent shutdown path. The daemon stops accepting HTTP work, gives active requests a bounded grace period, closes remaining connections if necessary, and disconnects the process-scoped Prisma client. A port conflict is reported without terminating another process. Windows automatic-start/service registration is not implemented.

## Verification

```powershell
npm.cmd run test:daemon
npm.cmd run daemon:typecheck
npm.cmd run daemon:build
npm.cmd run daemon:verify:browser
```

The browser verifier requires a completed Next.js production build, the configured PostgreSQL database, and Google Chrome at its standard 64-bit Windows path. It creates an ephemeral token and Chrome profile, starts the two compiled runtimes, validates live state transitions, and cleans up its child processes.

## Troubleshooting

- `DAEMON_AUTH_TOKEN is required`: generate a secret and add it only to the ignored `.env`.
- `DAEMON_URL hostname/port must match`: keep `DAEMON_HOST`, `DAEMON_PORT`, and `DAEMON_URL` consistent.
- `Daemon port 7701 is already in use`: inspect the existing listener; the daemon never kills it automatically.
- UI shows **Not configured**: Next.js did not receive a valid daemon URL/token configuration. Restart it after changing `.env`.
- UI shows **Disconnected**: the daemon is stopped, unreachable, returned an invalid contract, or rejected the configured token/Host.
- UI shows **Degraded**: the daemon is reachable but its bounded PostgreSQL readiness check failed. Verify `DATABASE_URL`, the PostgreSQL service, and migrations without stopping the shared service.
- Generated Prisma imports are missing after checkout: run `npm.cmd run db:generate`, then rebuild the daemon.

The readiness deadline bounds the HTTP result but cannot cancel an already-started Prisma driver operation. Shutdown still disconnects the process client; cancellable database probes can be revisited if later endpoints need stricter resource cancellation.
