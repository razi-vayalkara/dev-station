import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import {
  repositorySchema,
  type Repository,
  type SourceRequest,
  type sourceErrors,
} from "../../../lib/contracts/source-control.ts"
import { digest, inside } from "../discovery/manifest-reader.ts"
import { resolveExecutable } from "../process/executable.ts"
import { inspectRegisteredProjectRoot } from "./filesystem.ts"

const execute = promisify(execFile)
export class GitFailure extends Error {
  constructor(readonly code: keyof typeof sourceErrors) {
    super(code)
  }
}

export async function gitExecutable(signal: AbortSignal) {
  const search = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((p) => /^[a-z]:[\\/]/i.test(p))
  try {
    const tool = await resolveExecutable(
      "git.exe",
      { NODE_ENV: process.env.NODE_ENV, PATH: search.join(path.delimiter) },
      signal
    )
    if (tool.kind === "native") return tool.spawnPath
  } catch {
    signal.throwIfAborted()
  }
  return null
}

// Use only local Git plumbing. Never return stderr, filenames, remote URLs or config values.
function commands(executable: string, cwd: string, signal: AbortSignal) {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV,
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    PATH: path.dirname(executable),
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "NUL",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_REPLACE_OBJECTS: "1",
  }
  return async (...args: string[]) => {
    signal.throwIfAborted()
    const mutation = args[0] === "switch"
    try {
      const { stdout } = await execute(
        executable,
        [
          "--no-pager",
          "-c",
          "core.hooksPath=NUL",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.untrackedCache=false",
          "-c",
          "submodule.recurse=false",
          "-c",
          "maintenance.auto=false",
          "-c",
          "gc.auto=0",
          "-c",
          "credential.helper=",
          ...args,
        ],
        {
          cwd,
          env,
          windowsHide: true,
          encoding: "utf8",
          maxBuffer: 512 * 1024,
          ...(mutation ? {} : { timeout: 6000, signal }),
        }
      )
      return stdout
    } catch {
      signal.throwIfAborted()
      throw new GitFailure("GIT_FAILED")
    }
  }
}

export function owner<T extends { root: string }>(
  repos: T[],
  directory: string
) {
  return repos
    .filter((r) => inside(r.root, directory))
    .sort((a, b) => b.root.length - a.root.length)[0]
}

export async function readRepository(
  executable: string,
  root: string,
  signal: AbortSignal
): Promise<Repository> {
  await inspectRegisteredProjectRoot(root)
  const marker = await lstat(path.join(root, ".git"))
  if (
    marker.isSymbolicLink() ||
    !(marker.isDirectory() || (marker.isFile() && marker.nlink === 1))
  )
    throw new GitFailure("GIT_FAILED")
  const git = commands(executable, root, signal)
  const [top, gitDir, common, superproject] = (
    await git(
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--absolute-git-dir",
      "--git-common-dir",
      "--show-superproject-working-tree"
    )
  )
    .trimEnd()
    .split(/\r?\n/)
  if (
    !top ||
    !gitDir ||
    !common ||
    path.relative(root, top) ||
    !path.isAbsolute(gitDir) ||
    !path.isAbsolute(common)
  )
    throw new GitFailure("GIT_FAILED")
  await inspectRegisteredProjectRoot(gitDir)
  await inspectRegisteredProjectRoot(common)
  // External clean/smudge filters can execute arbitrary programs even during status.
  const keys = await git("config", "--name-only", "--list")
  if (/^filter\.|^core\.(?:sshcommand|gitproxy)$/im.test(keys))
    throw new GitFailure("GIT_FAILED")
  const kind = superproject
    ? "submodule"
    : path.relative(common, gitDir)
      ? "worktree"
      : "standard"
  const status = await git(
    "status",
    "--porcelain=v2",
    "--branch",
    "--ahead-behind",
    "--untracked-files=normal",
    "--ignore-submodules=dirty",
    "-z"
  )
  const records = status.split("\0")
  const field = (name: string) =>
    records
      .find((r) => r.startsWith("# branch." + name + " "))
      ?.slice(name.length + 10)
  const branch = field("head"),
    oid = field("oid")
  if (!branch || !oid) throw new GitFailure("GIT_FAILED")
  const ab = /^\+(\d+) -(\d+)$/.exec(field("ab") ?? "")
  const local: Repository["local"] = [],
    remote: string[] = []
  const refs = await git(
    "for-each-ref",
    "--count=1025",
    "--format=%(refname)%09%(objectname)%09%(symref)",
    "refs/heads",
    "refs/remotes"
  )
  const lines = refs.trimEnd().split(/\r?\n/)
  if (lines.length > 1024) throw new GitFailure("GIT_FAILED")
  for (const line of lines) {
    if (!line) continue
    const [ref, commit, symref] = line.split("\t")
    if (symref) continue
    if (ref.startsWith("refs/heads/"))
      local.push({ name: ref.slice(11), commit })
    else if (ref.startsWith("refs/remotes/")) remote.push(ref.slice(13))
  }
  const remotes = (await git("remote")).split(/\r?\n/).filter(Boolean)
  let busy = false
  for (const name of [
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_START",
    "rebase-apply",
    "rebase-merge",
    "sequencer",
    "index.lock",
  ]) {
    try {
      await lstat(path.join(gitDir, name))
      busy = true
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  const data = {
    id: digest(path.normalize(root).toLowerCase()),
    root,
    kind,
    branch: branch === "(detached)" ? null : branch,
    head: oid === "(initial)" ? null : oid,
    upstream: field("upstream") ?? null,
    ahead: Number(ab?.[1] ?? 0),
    behind: Number(ab?.[2] ?? 0),
    dirty: records.some((r) => /^[12u] /.test(r)),
    untracked: records.some((r) => r.startsWith("? ")),
    busy,
    local,
    remote,
    remotes,
  }
  const identity = await lstat(root, { bigint: true })
  return repositorySchema.parse({
    ...data,
    applications: [],
    services: [],
    revision: digest(JSON.stringify([data, gitDir, identity.ino.toString()])),
  })
}

export async function switchBranch(
  executable: string,
  root: string,
  input: Extract<SourceRequest, { action: "switch" }>,
  signal: AbortSignal
) {
  const before = await readRepository(executable, root, signal)
  if (before.busy) throw new GitFailure("GIT_BUSY")
  if (before.dirty || before.untracked) throw new GitFailure("GIT_DIRTY")
  const target = before.local.find((b) => b.name === input.target)
  if (
    !before.head ||
    before.id !== input.repository ||
    before.revision !== input.revision ||
    !target ||
    before.branch === input.target ||
    input.target.startsWith("-")
  )
    throw new GitFailure("GIT_STALE")
  await commands(executable, root, signal)(
    "switch",
    "--no-guess",
    "--no-recurse-submodules",
    "--no-overwrite-ignore",
    "--",
    target.name
  )
  const after = await readRepository(executable, root, signal)
  if (
    after.branch !== target.name ||
    after.head !== target.commit ||
    after.dirty ||
    after.untracked ||
    after.busy
  )
    throw new GitFailure("GIT_FAILED")
  return after
}

export async function checkRunning(root: string, directories: string[]) {
  for (const directory of directories) {
    const canonical = await realpath(directory).catch(() => null)
    if (!canonical || inside(root, canonical) || inside(canonical, root))
      throw new GitFailure("GIT_ACTIVE")
  }
}
