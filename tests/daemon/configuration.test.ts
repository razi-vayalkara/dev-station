import assert from "node:assert/strict"
import { test } from "node:test"

import {
  DaemonConfigurationError,
  type Environment,
  validateDaemonEnvironment,
} from "../../daemon/src/config/environment.js"

const TOKEN = "a".repeat(43)

function environment(overrides: Environment = {}): Environment {
  return {
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: "7701",
    DAEMON_URL: "http://127.0.0.1:7701",
    DAEMON_AUTH_TOKEN: TOKEN,
    ...overrides,
  }
}

test("accepts valid daemon configuration", () => {
  const config = validateDaemonEnvironment(environment())
  assert.equal(config.host, "127.0.0.1")
  assert.equal(config.port, 7701)
  assert.equal(config.expectedHost, "127.0.0.1:7701")
})

test("requires an authentication token", () => {
  assert.throws(
    () => validateDaemonEnvironment(environment({ DAEMON_AUTH_TOKEN: undefined })),
    DaemonConfigurationError
  )
})

test("rejects invalid ports", () => {
  for (const port of ["0", "65536", "7701.5", "not-a-port"]) {
    assert.throws(
      () => validateDaemonEnvironment(environment({ DAEMON_PORT: port })),
      DaemonConfigurationError
    )
  }
})

test("rejects unsafe bind addresses", () => {
  assert.throws(
    () =>
      validateDaemonEnvironment(
        environment({ DAEMON_HOST: "0.0.0.0", DAEMON_URL: "http://0.0.0.0:7701" })
      ),
    DaemonConfigurationError
  )
})

test("rejects invalid and mismatched daemon URLs", () => {
  for (const url of [
    "not-a-url",
    "https://127.0.0.1:7701",
    "http://127.0.0.1:7702",
    "http://localhost:7701",
    "http://127.0.0.1:7701/path",
    "http://user:password@127.0.0.1:7701",
  ]) {
    assert.throws(
      () => validateDaemonEnvironment(environment({ DAEMON_URL: url })),
      DaemonConfigurationError
    )
  }
})
