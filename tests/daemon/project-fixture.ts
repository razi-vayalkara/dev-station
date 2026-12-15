import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { inspectDirectory } from "../../daemon/src/services/filesystem.ts"

export async function createTemporaryProjectDirectory(
  prefix: string,
  parent = tmpdir()
) {
  // Windows TEMP may name an ancestor by its 8.3 alias. Mock and persisted
  // project records must use the same root representation as registration.
  const { displayPath } = await inspectDirectory(parent)
  return mkdtemp(join(displayPath, prefix))
}
