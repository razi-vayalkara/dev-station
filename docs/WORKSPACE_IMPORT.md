# Workspace import contracts

Phase 1 defines [wire schemas](../lib/contracts/workspace-import.ts) and invariants. Endpoints, storage changes and execution follow in separate phases.

## Review boundary

The browser posts a local absolute root and optional depth to /api/workspace-scans through the authenticated daemon gateway. Apply the same origin, CSRF, bounded JSON and no-store rules as project registration. Depth zero includes the root only. Cancel abandoned requests and discard late responses after folder changes.

The daemon canonicalizes the root, walks candidates within one shared budget and collects static evidence using the existing manifest reader and detectors. Skip links, junctions, generated trees and Git internals. A Git file is a boundary hint only. Resolve enclosing working trees through trusted Git separately, without expanding the manifest read scope. Deduplicate by canonical working tree, including across projects for runtime locks. Never use a shared Git object directory as a branch identity.

Return a short-lived scan ID, revision, structure, candidate directories, repositories and warnings. Count only runnable applications in the UI. Display partial results with reasons whenever traversal or the response byte budget was exhausted. Never infer removal from an incomplete scan. Command IDs refer to the containing candidate. Only runnable, unambiguous commands can back suggestions. Keep one-time tasks available for separate review. No installation, code evaluation, Git mutation or service launch occurs during scan or import.

POST /api/workspace-imports accepts reviewed selections and explicit manual services. Resolve the scan ID in daemon memory. Verify the canonical root and file identities, selected application and suggestion ownership, current manifest fingerprints and directory containment again. Reject expired or changed previews with 409 and offer a fresh scan. Validate edited configurations with the service creation schema. Return project details after commit. A retry with the same request ID and payload returns the original result. Reject reuse with different input.

## Reconciliation

Use durable UUIDs for applications and working trees. Scope unique normalized application paths and canonical working tree paths by project. Scan UUIDs are temporary references. For generated services use a unique application plus stable detector role and script key, independent of command text and display name. Persist the reviewed baseline separately from effective configuration. Preserve manual services with no provenance. Store no raw environment contents, remote credentials or script bodies in evidence.

On rescan compare the baseline, fresh detection and saved fields. Propose updates only where the saved value still matches the baseline. Show conflicts and probable moves for explicit resolution. Keep missing records and offer relinking while preserving IDs. Root moves require a dedicated reviewed operation because ordinary project updates reject changes with configured services. Recheck saved revisions inside the write transaction. Serialize service edits with runtime admission.

## SQLite rollout

Keep the foundation migration immutable. Add application and working tree tables, optional service links, provenance and a unique import receipt in a versioned migration. Existing rows keep their IDs, absolute directories, ordered pre-commands and encrypted environments. Insert the receipt and all selected records atomically. Defer profile tables until profile execution. Store branch choices per profile and working tree. Live status stays in memory.

Extend both [development initialization](../lib/persistence/sqlite-development.mjs) and [maintenance migration](../lib/persistence/sqlite-cutover.mjs). Under the maintenance fence validate the prior version, authenticated state and schema digest. Apply DDL, verify foreign keys and expected schema, update user_version and authenticated state together, then verify before commit. Update Setup compatibility, fresh and legacy activation, backup and restore checks in the same delivery. Reject unsupported binaries. Recover through a verified compatible backup under the [database workflow](DATABASE.md).

Require disposable tests for fresh creation, version 1 upgrade, interrupted migration, repeated requests, stale previews, duplicate paths, manual overrides and retained reinstall. Exercise Gold Store with three independent applications and a documentation folder, plus shared worktrees, missing Git and partial scans.
