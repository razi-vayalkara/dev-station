<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Working in DevStation

- Start with `git status --short --branch` and the task's entry point. Use `rg` to locate the affected implementation and existing tests. Use the [development workflow](docs/DEVELOPMENT_WORKFLOW.md) for verification commands and open the relevant phase record only when it provides needed context.
- Keep each PR scoped to one independently verifiable outcome. Preserve unrelated working-tree changes and stage files by path.
- Run the smallest existing check that exercises the changed behavior. Reuse results for the same commit, scope, and environment. Expand coverage for shared contracts and risky changes, and preserve all required CI checks.
- Keep secrets out of tool output, logs, and commits. Use guarded disposable databases and fixtures. Preserve retained user data, protected configuration, and process ownership. Stop only processes verified as owned by the task or fixture.
- Keep handoffs short. Record the changed behavior, checks and outcomes, and unresolved blockers. Mark checks that did not run as unperformed or blocked.
