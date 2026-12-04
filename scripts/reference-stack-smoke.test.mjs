// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { join, resolve } from "node:path"
import test from "node:test"
import { observeChild, smokeEnv, stopSmokeChild, waitForHealth } from "./reference-stack-smoke.mjs"
import { resolveNodeBinary } from "./resolve-node-binary.mjs"

function child(props = {}) {
  return Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }, props)
}

test("smoke owns SQLite, loopback and the launcher lifeline", () => {
  const ambient = { PDPP_DATABASE_URL: "bogus", DATABASE_URL: "bogus", PDPP_STORAGE_BACKEND: "postgres" }
  const env = smokeEnv(ambient, "scratch", 5001, 5002)
  assert.equal(env.PDPP_STORAGE_BACKEND, "sqlite")
  assert.equal(env.PDPP_DB_PATH, join("scratch", "pdpp.sqlite"))
  assert.equal(env.PDPP_BIND_HOST, "127.0.0.1")
  assert.equal(env.PDPP_PARENT_LIFELINE, "stdin")
  assert.equal(Object.hasOwn(env, "PDPP_DATABASE_URL"), false)
  assert.equal(Object.hasOwn(env, "DATABASE_URL"), false)
  assert.equal(ambient.DATABASE_URL, "bogus")
})

test("relative sidecars resolve from the caller before the staged child cwd", () => {
  const relativeSidecar = "src-tauri/binaries/pdpp-node-test"
  const callerCwd = process.cwd()
  const stagedChildCwd = join(callerCwd, "src-tauri/target/release/reference-stack")
  const absoluteSidecar = resolveNodeBinary(relativeSidecar)

  assert.equal(absoluteSidecar, resolve(callerCwd, relativeSidecar))
  assert.notEqual(absoluteSidecar, resolve(stagedChildCwd, relativeSidecar))
})

test("already-exited and failed-spawn children never start a health request", async () => {
  const incorrect = () => assert.fail("unexpected health fetch")
  await assert.rejects(waitForHealth(1, 2, observeChild(child({ exitCode: 3 })), { fetchHealth: incorrect }), /RI exited.*3/)
  const failing = child()
  const observed = observeChild(failing)
  failing.emit("error", new Error("synthetic spawn failure"))
  await assert.rejects(waitForHealth(1, 2, observed, { fetchHealth: incorrect }), /synthetic spawn failure/)
})

test("exit during health cancels the pending requests", async () => {
  const active = child()
  const observed = observeChild(active)
  const seen = []
  const fetchHealth = (_url, { signal }) => {
    seen.push(signal)
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  }
  const waiting = waitForHealth(1, 2, observed, { fetchHealth })
  active.emit("exit", 2, null)
  await assert.rejects(waiting, /RI exited.*2/)
  assert.equal(seen.length, 2)
  assert.ok(seen.every(signal => signal.aborted))
})

test("a healthy launch requires both loopback routes and an unconfirmed stop keeps scratch", async () => {
  const active = child()
  const observed = observeChild(active)
  const urls = []
  await waitForHealth(1, 2, observed, { fetchHealth: async url => {
    urls.push(url)
    return { status: 200 }
  } })
  assert.deepEqual(urls, ["http://127.0.0.1:1/", "http://127.0.0.1:2/.well-known/oauth-protected-resource"])
  const warnings = []
  assert.equal(await stopSmokeChild(active, observed, "scratch", {
    shutdownMs: 2, remove: () => assert.fail("cannot remove live scratch"), warn: line => warnings.push(line),
  }), false)
  assert.match(warnings[0], /kept scratch at scratch/)
  const deleted = []
  const stopped = child({ exitCode: 0 })
  assert.equal(await stopSmokeChild(stopped, observeChild(stopped), "scratch", {
    remove: name => deleted.push(name),
  }), true)
  assert.deepEqual(deleted, ["scratch"])
})

test("a health request that never settles cannot overrun the readiness deadline", async () => {
  const observed = observeChild(child())
  const fetchHealth = () => new Promise(() => {})
  await assert.rejects(waitForHealth(1, 2, observed, {
    fetchHealth, readinessMs: 20, requestMs: 5, retryMs: 2,
  }), /exceeded its deadline/)
})
