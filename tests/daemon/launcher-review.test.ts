import assert from "node:assert/strict"
import test from "node:test"
import type { IncomingMessage, ServerResponse } from "node:http"

import {
  disconnectDatabaseClient,
  getDatabaseClient,
} from "../../lib/persistence/client.ts"
import { runtimeControlHttp } from "../../lib/launcher/web-control-http.ts"

test("separate web module instances disconnect the same shared Prisma client", async (context) => {
  const env = process.env.DATABASE_URL
  process.env.DATABASE_URL = "postgresql://fixture@127.0.0.1:1/devstation"
  try {
    const runtimeUrl = new URL(
      "../../lib/persistence/client.ts",
      import.meta.url
    )
    runtimeUrl.search = "?web-runtime"
    const web = (await import(
      runtimeUrl.href
    )) as typeof import("../../lib/persistence/client.ts")
    const client = getDatabaseClient()
    assert.equal(web.getDatabaseClient(), client)
    await web.disconnectDatabaseClient()
    assert.notEqual(getDatabaseClient(), client)
    await disconnectDatabaseClient()

    const disconnect = context.mock.fn(async () => {})
    Object.assign(globalThis, { devstationPrisma: { $disconnect: disconnect } })
    await web.disconnectDatabaseClient()
    await disconnectDatabaseClient()
    assert.equal(disconnect.mock.callCount(), 1)
  } finally {
    await disconnectDatabaseClient()
    if (env === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = env
  }
})

test("shutdown HTTP rejects remote sockets and cross-origin requests before IPC", () => {
  const port = 7700
  const host = "127.0.0.1:" + port
  const handle = runtimeControlHttp(
    { request: () => assert.fail("Unauthorized request reached IPC") },
    host,
    port
  )
  for (const [origin, remoteAddress] of [
    ["http://127.0.0.1:7702", "127.0.0.1"],
    ["http://" + host, "192.0.2.1"],
  ]) {
    const request = {
      url: "/api/runtime-control/confirm",
      method: "POST",
      headers: {
        host,
        origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      socket: {
        localAddress: "127.0.0.1",
        remoteAddress,
        localPort: port,
        remotePort: 49100,
      },
    }
    let ended = false
    const response = {
      writeHead(status: number) {
        assert.equal(status, 403)
        return this
      },
      end(body: string) {
        assert.deepEqual(JSON.parse(body), { status: "denied" })
        ended = true
      },
    }
    assert(
      handle(request as IncomingMessage, response as unknown as ServerResponse)
    )
    assert(ended)
  }
})
