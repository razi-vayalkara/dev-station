import assert from "node:assert/strict"
import { test } from "node:test"
import { z } from "zod"

import {
  GATEWAY_JSON_BODY_LIMIT,
  parseBoundedJson,
} from "../../lib/daemon/request-body.js"

const schema = z.object({ value: z.string() })

test("parses valid gateway JSON within the byte budget", async () => {
  const result = await parseBoundedJson(
    new Request("http://127.0.0.1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "safe" }),
    }),
    schema
  )
  assert.equal(result?.success && result.data.value, "safe")
})

test("rejects declared and streamed oversized gateway JSON", async () => {
  const value = "x".repeat(GATEWAY_JSON_BODY_LIMIT + 1)
  const declared = await parseBoundedJson(
    new Request("http://127.0.0.1", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(GATEWAY_JSON_BODY_LIMIT + 100),
      },
      body: JSON.stringify({ value }),
    }),
    schema
  )
  const streamed = await parseBoundedJson(
    new Request("http://127.0.0.1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value }),
    }),
    schema
  )
  assert.equal(declared, null)
  assert.equal(streamed, null)
})
