# Import a workspace

## Review the folder

1. Choose **Add Existing Project** and select the parent folder. For example, select Gold Store once if it contains admin, backend, mobile and documentation directories. Check the absolute path and project name before saving.
2. In **Workspace preview**, check the repositories, applications and proposed services. An application can have several services. A README or shared package alone doesn't establish a runnable application.
3. Clear unwanted selections. Expand a proposed service to review its executable, arguments, working directory and port. Use **Configure a script manually** or **Add manual service** for a custom command. Keep one-time tasks such as builds and migrations out of long-running services.
4. Select **Import project** to save your choices together. For a folder without usable suggestions, **Register manually** lets you create the project and configure services later.

Scanning and saving do not install dependencies or run project scripts. Review scripts and configuration before executing anything from an unfamiliar repository. Store secrets in encrypted service environment settings. Command arguments and profile overrides are saved as ordinary configuration.

### If the preview looks wrong

- **Missing application** — Check for malformed manifests, conflicting lockfiles and a partial scan warning. The default depth is six levels. Generated directories, junctions and symbolic links are skipped. Try a smaller root. See [scan limits](WORKSPACE_DISCOVERY.md) and [how suggestions are chosen](WORKSPACE_PLANNING.md).
- **Missing runtime** — Check the daemon's PATH. Availability does not guarantee version compatibility. The preview can report a version only when it has evidence for it. Dependency folders are hints and can be stale.
- **Port conflict** — Compare configured, example and framework defaults under **Environment & dependencies**. Two predicted ports can overlap even if neither process is running. Check live listeners before changing ports.
- **Stale preview** — Select **Rescan** after changing files or restarting the daemon. Previews expire after ten minutes and the daemon retains at most sixteen. Retrying the same completed import with the same request ID and payload returns the existing project. A separate registration of the same folder is rejected.

## Update an existing project

Choose **Rescan Project** to compare current evidence with the last accepted review. A manually registered project starts without a baseline. Select any new services you want, then choose **Apply review**. Applying with zero new services records the comparison for next time.

Existing service settings, including manual edits, stay intact. A changed command or missing folder is a prompt to inspect the service yourself. Rescan does not rewrite commands, move services or delete missing ones. If the scan is incomplete, resolve the warnings and choose **Scan again** before applying. If another edit wins a race, review the refreshed project.

**Install dependencies** is a separate, confirmed action where supported. Package installation can run project and dependency scripts. Check the directory and command first.

## Work with branches

Open **Source Control** to check each working tree, its services and its current branch. Remote-tracking names reflect local Git data and can be stale. Fetch separately if needed. A detached HEAD has no current branch name.

Choose an existing local branch and confirm **Switch branch**. Stop affected services, resolve any in-progress Git operation and handle uncommitted files yourself. A dirty tree, incomplete inventory, stale selection or an ignored file that would be overwritten can prevent switching. If Git is unavailable, check the daemon's access to Git and refresh. Branch switching does not stash edits or fetch branches.

## Start a saved combination

Choose **New run profile** in Services. Enable the services, order prerequisites before dependents, select each environment and optionally set command overrides, readiness checks and one local branch per working tree. Save the profile, select it and choose **Run profile**. **Start All** remains independent.

Review branch changes before starting. Switches happen before service startup. A TCP readiness check waits for a listener owned by the service on its monitored port. Each startup has a 30-second readiness window within the overall 115-second launch budget. On failure, inspect the reported steps, Git status and service logs. Earlier switches and starts can remain in effect. Stop services as needed before retrying.

For upgrades and recovery, see [application database operations](DATABASE.md). For API details, see the [workspace contracts](../lib/contracts/workspace-import.ts).

## Verify on Windows

Use the [development workflow](DEVELOPMENT_WORKFLOW.md) to install dependencies, generate the SQLite client and build the daemon and supervisors. From PowerShell, run these checks against disposable fixtures.

```powershell
node_modules/.bin/tsx.cmd --test tests/daemon/workspace-qa.test.ts
$env:DEVSTATION_NEXT_MODE = 'dev'
node scripts/verify-project-ui.mjs --workspace
```

The first check reports scan and full preview times separately. It asserts that 512 source directories and their files are counted while 512 dependency manifests stay excluded. Compare timings on the same machine under similar load. The second check imports a Unicode path in Edge, adds a script, accepts the review and verifies the next scan shows no changes.

Run `npm.cmd run test:daemon`, `npm.cmd run test:persistence`, `npm.cmd run test:persistence:integration` and `npm.cmd run test:package` for broader coverage. Check the Windows verification, disposable SQLite upgrade and installer jobs on the PR before merging.
