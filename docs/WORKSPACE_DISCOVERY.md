# Workspace discovery

Phase 2 implements the daemon inventory step of [workspace import](WORKSPACE_IMPORT.md). Call scanWorkspace with the Phase 1 scan request and an optional AbortSignal. The result is internal. The planner must still validate manifests, resolve evidence and enforce the preview byte limit before returning data to a browser.

The scanner visits the canonical root first and queues children in sorted order. Depth defaults to six and is measured from zero. It skips generated trees, junctions and symbolic links. It checks directory identity around enumeration and aborts if the root changes. Candidate records contain relative directories and marker names only. A malformed package.json still identifies a candidate. The next phase determines whether anything can run.

The nearest Git marker wins. A selected subtree can inherit a boundary from up to 32 ancestors. Only the .git entry is inspected above the root. Nested markers override inherited boundaries. A file marker may represent a submodule or a linked worktree. Git verification and branch state belong to the later Git service. Structure is a preliminary classification based on marker counts, so the planner should refine it after excluding libraries and grouping workspace packages.

At most two scans run concurrently. Each scan enumerates one directory at a time with a cooperative ten second deadline, 50,000 entries, 4,096 directories, 256 candidates, 128 repository boundaries and 64 markers per candidate. A pending filesystem operation can outlast the deadline. Cancellation rejects the request. Inaccessible paths and budget exhaustion return partial results with the first example of each warning. Never infer removal from partial results.

Run the Windows fixtures with `node_modules/.bin/tsx.cmd --test tests/daemon/workspace-scanner.test.ts`. They require Git on PATH and permission to create a junction in the temporary directory. The linked worktree fixture uses a disposable repository with an empty template and isolated Git configuration.
