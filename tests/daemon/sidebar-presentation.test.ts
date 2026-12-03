import assert from "node:assert/strict"
import test from "node:test"

import {
  aggregateProjectRuntime,
  moduleFromPathname,
  projectIdFromPathname,
  serviceIdFromPathname,
} from "../../lib/app-shell/sidebar-presentation.js"

const summary = {
  total: 2,
  stopped: 0,
  preparing: 0,
  starting: 0,
  running: 2,
  stopping: 0,
  failed: 0,
  unknown: 0,
}

test("derives application module and project selection from the pathname", () => {
  assert.equal(moduleFromPathname("/"), "projects")
  assert.equal(moduleFromPathname("/projects/new"), "projects")
  assert.equal(moduleFromPathname("/projects/project-id"), "projects")
  assert.equal(moduleFromPathname("/ports"), "ports")
  assert.equal(moduleFromPathname("/settings"), "settings")
  assert.equal(moduleFromPathname("/terminal"), "other")
  assert.equal(projectIdFromPathname("/projects/project-id"), "project-id")
  assert.equal(
    projectIdFromPathname("/projects/project-id/services/service-id"),
    "project-id"
  )
  assert.equal(
    serviceIdFromPathname("/projects/project-id/services/service-id"),
    "service-id"
  )
  assert.equal(projectIdFromPathname("/projects/new"), undefined)
  assert.equal(
    projectIdFromPathname("/projects/project-id/services"),
    undefined
  )
})

test("aggregates reliable project runtime with unknown-first precedence", () => {
  const base = {
    serviceCount: 2,
    summary,
    daemonState: "connected" as const,
    dataUpdatedAt: 10_000,
    now: 10_100,
  }
  assert.equal(aggregateProjectRuntime(base).state, "running")
  assert.equal(
    aggregateProjectRuntime({ ...base, daemonState: "disconnected" }).state,
    "unavailable"
  )
  assert.equal(
    aggregateProjectRuntime({
      ...base,
      summary: { ...summary, failed: 1, running: 1 },
    }).state,
    "failed"
  )
  assert.equal(
    aggregateProjectRuntime({
      ...base,
      summary: { ...summary, unknown: 1, running: 1 },
    }).state,
    "unavailable"
  )
  assert.equal(
    aggregateProjectRuntime({
      ...base,
      summary: { ...summary, starting: 1, running: 1 },
    }).state,
    "transitioning"
  )
  assert.equal(
    aggregateProjectRuntime({
      ...base,
      summary: { ...summary, running: 1, stopped: 1 },
    }).state,
    "partial"
  )
  assert.equal(
    aggregateProjectRuntime({
      ...base,
      summary: { ...summary, running: 0, stopped: 2 },
    }).state,
    "stopped"
  )
  assert.equal(
    aggregateProjectRuntime({ ...base, serviceCount: 3 }).state,
    "unavailable"
  )
  assert.equal(
    aggregateProjectRuntime({ ...base, dataUpdatedAt: 1, now: 20_000 }).state,
    "unavailable"
  )
})

test("represents a confirmed empty project separately", () => {
  assert.equal(
    aggregateProjectRuntime({
      serviceCount: 0,
      summary: { ...summary, total: 0, running: 0 },
      daemonState: "connected",
      dataUpdatedAt: 10,
      now: 10,
    }).state,
    "none"
  )
})
