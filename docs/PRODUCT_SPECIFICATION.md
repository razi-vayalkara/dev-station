# Local Station Product Specification

## Smart service configuration

Add and Edit Service can discover technology from an accessible directory in the registered project. Available launchers and declared project commands can be searched independently. Add suggests a run command when discovery provides a compatible startup choice. Edit keeps the saved command until the user changes it or applies a recommendation.

Services can store an ordered list of optional pre-commands and preview it with the main run command. Start executes the saved steps sequentially with the selected environment profile before launching the service. Preparing shows completed steps, offers Stop and View logs, and keeps configuration changes locked. A failed step ends the attempt and leaves its output in Service Logs. Restart of a running service runs the steps again. Start All reports admission per service, and Stop All includes preparing services.

## Development Ports workspace

Ports lists active managed development listeners and external development servers with verified process evidence. Search matches port, process, service and project. Selecting a listener opens a compact contextual header and starts the integrated Service Logs workspace in maximized mode when the associated execution captured output. The header stays visible during maximize and collapse. A stopped listener can retain its inspection and execution context while a replacement appears as a separate selectable listener.

The Ports navbar contains Kill port. Explicit inspection can still show listeners outside the development list, and stopping any owner requires a fresh confirmation. Browser actions appear only for recognized local HTTP endpoints. Port Details shows observed endpoints and verified owner information. See [PR-25 Development Ports Workspace](prs/PR-25-development-ports-workspace.md).

## Service Overview actions (PR-24)

Back to project services is a ghost-styled link that returns to the owning registered project's services page.

The dedicated service page groups Start, Stop, Restart, View logs, Environment variables, Edit service, and Remove service in its bordered Overview, below the runtime metadata and working directory. Each action uses a labeled ghost button. On narrow screens the action group wraps with every label visible. Runtime state and operation progress govern availability. View logs opens contextual Service Logs in the integrated workspace, and Remove service requires confirmation. See [PR-24 Service Overview Action Refinements](prs/PR-24-service-overview-actions.md).

## Workspace UI refinements (PR-22)

The project details page groups Edit Project and Remove Project in Root Directory, with an ellipsis menu at narrow container widths. Open Terminal and Copy Path sit below the registered path's status and timestamps. Copy Path copies the complete registered path. Services uses a matching container with a header divider and flat, individually separated rows.

The Environment Variables dialog presents Development and Testing in a compact table with directly editable Variable and Value cells. New variables are protected when saved. Existing variables keep their saved sensitivity, and the eye control changes only temporary visibility. A protected saved value requires an explicit authorized reveal or copy request. Locking preserves the existing editing and deletion restrictions. Add variable appears in the final table row, and pending edits follow the existing Save and Cancel flow.

## Service stack discovery (PR-21)

The service details page scans the registered working directory for technology evidence, declared versions, supported manifests and configured, declared or suggested commands. Users can rescan, search and filter commands, and copy available invocation previews. The scan is read-only and service-scoped. See [PR-21 discovery coverage and limits](prs/PR-21-service-stack-discovery.md).

## Service environment profiles (PR-20)

Every registered service supports separate Development and Testing variables. The compact service action and details page open one shared Environment Variables dialog with editable key/value rows, persistent locks, secret masking, explicit reveal/copy, validation, and saved PostgreSQL storage. The project header selects the profile for future Start and Start All actions, defaulting to Development. Restart preserves the running execution's profile and reloads its saved values. Changes to saved variables apply on the next start or restart. Dedicated configured-port editing is removed from the service interface; the Ports page still reports observed TCP/UDP sockets and protects Kill Port operations. A variable named `PORT` expresses application configuration, not proof that a socket is listening.

## Product summary

Local Station is a local, Windows-first workspace for registering development projects, running their services, inspecting ports and logs, and working in PowerShell without moving between unrelated tools. It is a local control plane rather than a hosted deployment platform.

The default landing page is Home at `/projects`. It provides compact Create Project and Add Existing Project actions and up to five recently opened projects. The contextual Projects sidebar remains the complete registered-project navigation. A first-time user can select an existing local directory, register it as a project, configure services, and return to it later without re-entering its configuration.

## Goals

- Make local multi-service projects easy to discover, start, stop, restart, and troubleshoot.
- Put project state, service state, ports, logs, and terminals in one compact interface.
- Keep destructive operations explicit and show their scope before execution.
- Remain responsive when an individual service, terminal, daemon connection, or database operation fails.
- Secure privileged local capabilities even though the product listens only on the local machine.
- Treat Windows and PowerShell behavior as first-class product constraints.

## Non-goals for the initial product

- Remote project hosting, deployment, or collaboration.
- Container orchestration or replacement of Docker/Kubernetes.
- A general-purpose IDE or source editor.
- Cross-machine terminal access.
- Automatic discovery and execution of untrusted repository commands without confirmation.

## Core concepts

### Project

A project is a registered local directory with user-managed metadata and one or more services. Registration stores the canonical directory path; it does not copy or upload project files. The product should detect missing or inaccessible directories and offer repair or removal without silently deleting configuration.

### Service

A service is a runnable process configuration belonging to a project. Built-in roles are `frontend` and `backend`; users may add any number of `custom` services. A service has a name, role, working directory, executable with ordered arguments, Development and Testing environment profiles, and lifecycle state. Legacy registrations may retain an internal expected port for collision preflight.

Service controls include start, stop, and restart. Command edits and environment saves are allowed while running and take effect on the next start or restart.

### Process

The independent Node.js daemon owns spawned process lifecycles. The web application displays daemon-reported state and sends explicit commands; it must not infer that a process is healthy merely because a request succeeded. Process states should distinguish at least stopped, starting, running, stopping, failed, and unknown/disconnected.

### Port

Ports are discovered from the machine. Existing registrations with an internal expected port retain a preflight collision check before launch; new service forms do not configure one. A value such as `PORT` in an environment profile is application input, not evidence of an observed listener. Port ownership can be incomplete because of permissions, short-lived processes, or operating-system limitations; unknown ownership must be represented honestly.

### Terminal session

A terminal session is an interactive PowerShell process with an independent working directory, dimensions, lifecycle, and scrollback stream. Users can create multiple global terminals and project-specific terminals. Project terminals begin in their project directory by default.

## Primary experiences

### Home and project navigation

The `/` route redirects to Home at `/projects`. Home presents Create Project, Add Existing Project, and up to five recently opened projects. The contextual Projects sidebar provides the complete registered-project list, search, runtime indicators, and project actions. Its Create Project and Add Project actions use the shared registration dialog, and Add Project starts at the directory field. Loading, empty, error, and daemon-disconnected states remain intentional presentations.

### Project registration

The user opens the shared Create Project dialog from Home or contextual navigation, invokes a local directory picker, reviews the canonical path and proposed project name, and confirms registration without leaving the current workspace. Add Existing Project focuses the same form's directory field because both actions register an existing directory. Browser sandboxing cannot provide an unrestricted native filesystem path by itself, so directory selection is brokered by the trusted local daemon. Registration validates accessibility and duplicate canonical paths. No startup command is executed during registration. Direct `/projects/new` links show Home with this same dialog open.

### Project management

Project detail and Settings use the full padded main workspace width. Ports keeps its selected context immediately above the integrated workspace. The Services container encloses the header, actions, and flat service rows, with a separator below the header and between adjacent services. Home centers the full welcome group in the space above the bottom workspace, with main-region scrolling when height is limited. Dialogs and form controls retain their width limits.

The default Services list is a compact control center with name, category, runtime status, running profile, and accessible icon actions. The section header contains the project-scoped execution-environment selector, Start All, and Stop All. The Eye action opens `/projects/[projectId]/services/[serviceId]`, where configuration, runtime diagnostics, environment management, lifecycle actions, logs, and removal remain accessible. Removing a service from its details page returns to its owning project. The nested page follows project selection and recent-project navigation; it does not create a separate service history.

Each project has a stable route such as `/projects/[projectId]`. The page shows project metadata, services, runtime status, service controls, recent logs, and entry points to project terminals. Project metadata is edited in a shared dialog that can target a project from the contextual sidebar or detail page without changing the current selection. Project deletion removes Local Station registration data only; deleting source files is outside product scope.

### Service configuration and control

Users can add frontend, backend, and custom services; edit names, commands, working directories, and environment variables; and start, stop, or restart services. Starting validates the stored configuration and performs port-conflict preflight when an internal expected port exists. Control feedback is optimistic only where reconciliation with daemon events is reliable; otherwise the UI shows a pending state until the daemon acknowledges a lifecycle transition.

### Port management

The `/ports` route lists verified development listeners and offers a separate numeric inspection of current owners. The Ports navbar exposes Kill port and opens the existing confirmation dialog. The dialog requires a port, resolves current ownership, explains impact, and obtains explicit confirmation before termination. The product must re-check ownership immediately before killing to reduce time-of-check/time-of-use risk.

### Terminal workspace

The primary terminal experience is the resizable integrated bottom workspace available from supported application pages through the right-aligned status-bar Terminal control and project-specific actions. There is no standalone `/terminal` application page. The workspace supports multiple named sessions, creation/closure, session switching, resize events, connection recovery, and explicit exit state. Project pages can create project-specific terminal sessions. PowerShell input/output is streamed over an authenticated WebSocket; terminal rendering and keyboard behavior must support common PowerShell workflows and accessibility fallbacks.

### Real-time logs

Service stdout and stderr are streamed from the daemon with service identity, timestamp/sequence metadata, and stream type. Logs support pause/follow, clear-view (without erasing source history unless explicitly defined), bounded client buffering, and disconnected/reconnecting states. Backpressure and retention limits prevent unbounded memory use.

## Global application structure

- A 56 px primary navigation rail for Projects, Ports, theme, and Settings; fixed 256 px contextual Projects and Ports sidebars on desktop, with a semantic right border, a persisted collapse preference, and no width resize control.
- The Projects sidebar contains search, Create Project, Add Project, and project actions. The Ports sidebar contains search and verified development listeners. Below 1024 px the active sidebar opens as a temporary drawer.
- The Ports workspace header exposes Kill port. The full-width status bar exposes the integrated Terminal workspace toggle.
- A compact global status bar reports daemon connectivity and relevant aggregate runtime status.
- Project selection follows the route; the contextual project list, Home selector, and recent-history reconciliation share the same project query cache.
- Dark mode uses the existing sidebar surface token as the application base background while retaining distinct cards, controls, and state surfaces. Light mode retains its established background.
- Settings distinguish editable browser presentation preferences from read-only runtime diagnostics and environment-managed endpoint configuration. Presentation values apply without restart; daemon/web/database changes remain deployment configuration and require an appropriate runtime restart.

## Data requirements

PostgreSQL is the durable store and Prisma is the application data layer. Expected entities include Project, Service, service environment/configuration records, and product preferences. Runtime process handles, terminal streams, and ephemeral connection state belong to the daemon/in-memory runtime, not relational records. Stable daemon runtime identifiers must not contain pull request numbers.

Schema design must define normalization of Windows paths, uniqueness behavior under case-insensitive filesystems, command storage, ordering of services, timestamps, and deletion semantics before migrations are created.

## Security and trust boundaries

- Bind HTTP and WebSocket listeners to loopback by default; never expose them on all interfaces implicitly.
- Authenticate every privileged HTTP and WebSocket operation with a high-entropy local secret or equivalent session handshake.
- Validate `Host` and `Origin`, use an explicit origin allowlist, and protect state-changing HTTP requests against cross-site request forgery.
- Do not place reusable secrets in query strings or logs. Redact environment secrets and sensitive command content.
- Validate all request payloads and authorize operations by capability, even on localhost.
- Canonicalize and validate paths before filesystem or process operations; reject path traversal outside an explicitly selected project where scope requires it.
- Model command execution and process termination as privileged actions with confirmations and audit-friendly structured events.
- Re-check PID/port identity at execution time. Prefer terminating the intended process tree rather than an unrelated reused PID.
- Bound WebSocket message sizes, terminal scrollback, log buffers, and reconnect rates.

## Quality attributes

- **Accessibility:** keyboard-operable controls, visible focus, semantic status announcements, labeled icon buttons, dialogs with focus management, and no color-only status meaning.
- **Responsiveness:** compact desktop layouts that adapt to narrower windows; critical actions remain available without a permanent sidebar.
- **Reliability:** idempotent lifecycle commands where possible, event sequence reconciliation, reconnect behavior, and stale-state indicators.
- **Performance:** bounded streams, paginated or virtualized large collections, and isolated rerenders for live output.
- **Observability:** structured daemon logs and correlation identifiers for control operations, without leaking secrets.

## Success criteria

A user can register a local Windows project, configure multiple services, detect and resolve port conflicts, manage processes, inspect real-time logs, and use multiple interactive PowerShell terminals. The interface clearly communicates when the daemon is unavailable, and no privileged local operation is exposed to an unauthenticated non-local caller.

## Open product decisions

- Distribution model: browser plus background service, packaged desktop host, or both.
- Whether service environment values are stored directly, referenced from files, or delegated to the spawned shell.
- Log persistence and retention versus session-only streaming.
- Whether project registration offers optional manifest detection, and which files are trusted.
- Exact semantics and permission escalation UX for killing processes not owned by the current user.
- Supported Windows and PowerShell versions, with a later portability boundary for other operating systems.
