// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { join, resolve } from "node:path"
import test from "node:test"
import {
  assertConsoleFavicon,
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

test("favicon follows the relative /icon redirect and checks its SVG response", async () => {
  const requests = []
  const request = async (url, options) => {
    const parsedUrl = new URL(url)
    requests.push({ url: parsedUrl.href, redirect: options.redirect })
    if (parsedUrl.pathname === "/favicon.ico") {
      return {
        status: 307,
        headers: new Headers({ location: "/icon" }),
        body: Buffer.alloc(0),
      }
    }
    return {
      status: 200,
      headers: new Headers({ "content-type": "image/svg+xml" }),
      body: Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
    }
  }

  await assertConsoleFavicon(request, 43210)

  assert.deepEqual(requests, [
    { url: "http://127.0.0.1:43210/favicon.ico", redirect: "manual" },
    { url: "http://127.0.0.1:43210/icon", redirect: "manual" },
  ])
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

test("a lifeline SIGTERM exit with code 143 is a confirmed Console shutdown", async () => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdin: {
      on() {},
      end() {
        queueMicrotask(() => child.emit("exit", 143, null))
      },
    },
    kill() {},
  })
  const observed = observeConsoleChild(child)

  await assert.doesNotReject(stopConsoleChild(child, observed, { lifelineMs: 20 }))
})

test("a child terminated by SIGTERM is a confirmed Console shutdown", async () => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdin: {
      on() {},
      end() {
        queueMicrotask(() => child.emit("exit", null, "SIGTERM"))
      },
    },
    kill() {},
  })
  const observed = observeConsoleChild(child)

  await assert.doesNotReject(stopConsoleChild(child, observed, { lifelineMs: 20 }))
})

test("an unexpected Console exit code remains a shutdown failure", async () => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdin: {
      on() {},
      end() {
        queueMicrotask(() => child.emit("exit", 1, null))
      },
    },
    kill() {},
  })
  const observed = observeConsoleChild(child)

  await assert.rejects(
    stopConsoleChild(child, observed, { lifelineMs: 20 }),
    /exited unexpectedly after lifeline shutdown \(code 1/
  )
})
