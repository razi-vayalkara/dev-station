import assert from "node:assert/strict"
import test from "node:test"
import { Hono } from "hono"
import { registerTerminalRoutes } from "../../daemon/src/routes/terminals.ts"
import { TerminalManager } from "../../daemon/src/terminals/manager.ts"
import { NativeTerminal } from "../../daemon/src/terminals/native.ts"

test(
  "explicit deletion hides only terminals with verified native cleanup",
  { skip: process.platform !== "win32", timeout: 20_000 },
  async (context) => {
    const manager = new TerminalManager()
    const app = new Hono()
    registerTerminalRoutes(app, manager)
    try {
      const retained = await manager.create({})
      const removed = await manager.create({})
      const pending = app.request(`/terminals/${removed.id}`, {
        method: "DELETE",
      })
      assert.equal(
        manager.list().find(({ id }) => id === removed.id)?.status,
        "TERMINATING"
      )
      const deleted = await pending
      assert.equal(deleted.status, 200)
      assert.deepEqual(await deleted.json(), {
        ok: true,
        data: { id: removed.id, terminated: true },
      })
      assert.deepEqual(
        manager.list().map(({ id }) => id),
        [retained.id]
      )
      assert.equal(manager.get(removed.id).exit?.cleanupVerified, true)

      context.mock.method(
        NativeTerminal.prototype,
        "terminate",
        function (this: NativeTerminal) {
          this.force()
          return true
        }
      )
      const failed = await app.request(`/terminals/${retained.id}`, {
        method: "DELETE",
      })
      assert.equal(failed.status, 409)
      assert.equal(
        (await failed.json()).error.code,
        "TERMINAL_CLEANUP_UNVERIFIED"
      )
      const [unresolved] = manager.list()
      assert.equal(unresolved.id, retained.id)
      assert.equal(unresolved.status, "UNKNOWN")
      assert.equal(unresolved.exit?.cleanupVerified, false)
      manager.beginShutdown()
      assert.throws(() => manager.attach(retained.id), {
        code: "DAEMON_SHUTTING_DOWN",
      })
      assert.equal((await manager.shutdown()).verified, false)
    } finally {
      await manager.shutdown()
    }
  }
)
