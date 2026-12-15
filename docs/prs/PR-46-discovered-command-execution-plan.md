# PR #46 plan · Integrated Discovered Command Execution in PowerShell

## User flow

Add **Run in PowerShell** alongside **Copy** in service discovery. Offer it only for supported structured invocations. Confirm the command, working directory and source evidence before starting it. Each confirmed run opens and selects a new project-scoped tab in the existing integrated PowerShell panel. Output, prompts, Ctrl+C and subsequent input use the existing terminal controls. Surface stale discovery, unavailable launchers, session limits and startup failure with actionable messages.

## Implementation

1. **Identify the reviewed command.** Reuse the service discovery command ID and bind confirmation to the reviewed invocation, working directory, manifest fingerprint and project/service revisions. Add a fixed project/service launch endpoint through the authenticated daemon and same-origin web gateway. Accept only a strict command identity and confirmation binding. Retain the discovery GET and Copy behavior.
2. **Revalidate at launch.** Resolve the registered project and service again, rerun the pinned discovery reader and reject missing, changed or ambiguous evidence. Verify the contained working directory and resolve the supported launcher. Start with a narrow set of modeled declared and suggested commands and keep ineligible commands copy-only when a preview is available. Show a stale-command response and require review of a refreshed result.
3. **Reuse the owned terminal.** Extend terminal creation internally to accept the validated descriptor and directory. Admit work through existing creation bounds and shutdown gates, launch through the native ConPTY supervisor, and use the existing attachment and replay path. Build the initial PowerShell invocation from fixed code and data-only arguments with an explicitly supported serialization contract. Never interpret display previews or browser-supplied shell text, send an execution into an existing prompt, or retry when delivery is uncertain. Block duplicate confirmation and preserve filtered terminal environment handling, Windows Job Object ownership and cleanup. Keep managed service start/restart, SQLite and packaging outside the change.
4. **Connect the workspace.** Hand the returned terminal ID to the shared workspace, select it and show the Terminal tab. Keep the existing active terminal and Service Logs coordination. Distinguish terminal startup success from the discovered command’s exit status. A rejected run leaves the current terminal selection intact.

## Acceptance

- Prove explicit confirmation, cancellation, duplicate handling and correct selection of a new terminal. Use a disposable manifest and harmless command that prints its arguments and working directory. Exercise paths with spaces and Unicode, interactive input, Ctrl+C, failure output and return to the PowerShell prompt.
- Verify stale or removed commands, mismatched service/project, changed or redirected working directory, missing launcher, unusual argument tokens, shutdown and session limits. Confirm rejected operations never execute or create an orphan. Verify terminal attachment/reconnect and cleanup without replaying the command.
- Run focused discovery, gateway and terminal tests, both TypeScript checks, and one installed or relocated Windows browser/ConPTY integration scenario. Confirm the existing hosted aggregate gate. Use disposable projects and data.

Review this plan before implementation. Production publication remains blocked.
