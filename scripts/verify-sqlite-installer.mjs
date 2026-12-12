import assert from "node:assert/strict"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { verifyInstallerLifecycle } from "./verify-windows-installer-lifecycle.mjs"

const { positionals: [profile, runtime, upgrade], values } = parseArgs({
  allowPositionals: true,
  options: { "download-compiler": { type: "boolean" } },
})
assert.ok(["fresh", "publication", "compatible", "retention", "rollback", "consent"].includes(profile))
const needsUpgrade = ["compatible", "rollback"].includes(profile)
assert.equal(Boolean(upgrade), needsUpgrade)
await verifyInstallerLifecycle({
  runtimeRoot: resolve(runtime),
  major: profile === "publication" ? "17" : undefined,
  upgradeRuntime: upgrade && resolve(upgrade),
  freshOnly: profile !== "publication",
  maintenance: !["fresh", "publication"].includes(profile),
  verifySqliteRestore: profile === "fresh",
  offlineFixture: profile === "fresh" ? process.env.DEVSTATION_OFFLINE_INSTALLER_FIXTURE : undefined,
  compatibleOnly: profile === "compatible",
  retentionOnly: profile === "retention",
  rollbackOnly: profile === "rollback",
  verifyExpiredConsent: profile === "consent",
  consentOnly: profile === "consent",
  downloadCompiler: values["download-compiler"],
})
