// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { join, resolve } from "node:path"
import test from "node:test"
import {
  createConsoleRequester,
  observeConsoleChild,
  resolveConsoleNodeBinary,
  stopConsoleChild,
} from "./console-stack-smoke.mjs"

test("relative Console sidecars resolve from the caller before the staged child cwd", () => {
  const relativeSidecar = "src-tauri/binaries/pdpp-node-test"
  const callerCwd = process.cwd()
  const stagedChildCwd = join(callerCwd, "src-tauri/target/release/reference-stack/console")

  assert.equal(resolveConsoleNodeBinary(relativeSidecar), resolve(callerCwd, relativeSidecar))
  assert.notEqual(
    resolveConsoleNodeBinary(relativeSidecar),
    resolve(stagedChildCwd, relativeSidecar)
  )
})

test("a stalled Console request is aborted within its request deadline", async () => {
  let observedSignal
  const request = createConsoleRequester({
    fetchRequest: (_url, options) => {
      observedSignal = options.signal
      return new Promise(() => {})
    },
    totalMs: 100,
    requestMs: 20,
  })
  const started = performance.now()

  await assert.rejects(request("http://127.0.0.1:1/stalled"), /timed out after 20ms/)

  assert.ok(performance.now() - started < 250, "the stalled request must not hold the smoke open")
  assert.equal(observedSignal.aborted, true)
})

test("a stalled Console response body is bounded by the same request deadline", async () => {
  const request = createConsoleRequester({
    fetchRequest: async () => ({
      status: 200,
      headers: new Headers(),
      body: {},
      arrayBuffer: () => new Promise(() => {}),
    }),
    totalMs: 100,
    requestMs: 20,
  })

  await assert.rejects(request("http://127.0.0.1:1/stalled-body"), /timed out after 20ms/)
})

test("a child that ignores shutdown signals fails with a bounded, clear result", async () => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdin: { on() {}, end() {} },
    kill() {},
    unref() {},
  })
  const observed = observeConsoleChild(child)
  const started = performance.now()
  await assert.rejects(
    stopConsoleChild(child, observed, {
      lifelineMs: 5,
      terminateMs: 5,
      killMs: 5,
    }),
    /did not exit after SIGKILL.*shutdown is unconfirmed/
  )
  assert.ok(performance.now() - started < 250, "shutdown waits must remain bounded")
})
