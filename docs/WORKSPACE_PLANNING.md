# Workspace service planning

The daemon entry point `planWorkspace(input, signal)` combines [workspace discovery](WORKSPACE_DISCOVERY.md) with the [review contract](WORKSPACE_IMPORT.md). The daemon caches the preview in memory and rechecks the selection before committing a reviewed import.

## Reading the preview

Each candidate includes local technologies, command purpose and mode, manager evidence and a list of suggested service configurations. Count only candidates classified as applications when summarizing runnable apps. Commands reference their source and carry structured arguments where available. Suggestions reference commands by ID. Installation stays a separate task. No script bodies, source text or environment contents are returned. No project code runs during planning.

- Node scripts inherit a manager only through declared workspace membership inside the nearest repository. Conflicts, including contradictory lockfiles, need review. An assumed npm choice is marked as assumed. Development commands outrank production alternatives. Worker and queue roles can each contribute another suggestion.
- The shared detector registry supplies Flutter, Cargo and ecosystem metadata. Additional static checks look for concrete entry points such as Django management imports, a Go main function, Rails application declarations or an ASP.NET Web SDK project. Manager names for non-JavaScript ecosystems appear on commands and in technology evidence. Python manager conflicts suppress automatic suggestions.
- Android builds, Make targets and Compose services remain reviewable commands. Generic Python main guards establish a runnable task but cannot establish a server lifetime. Custom wrappers or ambiguous entry points may require manual configuration. Static checks cannot prove how long a process will run.

## Limits and integration

At most two plans run concurrently. After enumeration, detection gets a cooperative 20 second budget. Files use the manifest reader's bounded checks. Partial results include warnings and obey the discovery response byte limit. Retain scan-local IDs only for the current review. The revision covers the inventory and inspected evidence, excluding random preview IDs. Revalidate selected paths, repository associations and evidence at import time. Branch status and runtime availability require separate live checks.

Use `node_modules/.bin/tsx.cmd --test tests/daemon/workspace-planner.test.ts` for disposable planning fixtures. Run the discovery and workspace contract and scanner suites when modifying shared detection rules.
