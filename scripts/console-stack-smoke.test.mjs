// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import {
  assertConsoleFavicon,
  createConsoleRequester,
  observeConsoleChild,
  resolveConsoleNodeBinary,
  smokeConsoleStack,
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

test("smoke runs the Console from a copy and leaves the staged tree untouched", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "pdpp-console-smoke-test-"))
  const stage = join(projectRoot, "src-tauri/target/release/reference-stack/console")
  mkdirSync(stage, { recursive: true })
  // A launcher that, like the Next server, writes into its working directory,
  // then exits so the smoke fails fast.
  writeFileSync(
    join(stage, "launch.mjs"),
    'import { writeFileSync } from "node:fs"\nwriteFileSync("route-cache.txt", "x")\nprocess.exit(1)\n'
  )
  const before = readdirSync(stage).sort()
  const copiesBefore = readdirSync(tmpdir()).filter(name => name.startsWith("pdpp-console-smoke-") && !name.includes("test"))
  try {
    await assert.rejects(
      smokeConsoleStack({ nodeBinary: process.execPath, projectRoot, requestOptions: { timeoutMs: 500 } })
    )
    assert.deepEqual(readdirSync(stage).sort(), before)
    assert.equal(existsSync(join(stage, "route-cache.txt")), false)
    const copiesAfter = readdirSync(tmpdir()).filter(name => name.startsWith("pdpp-console-smoke-") && !name.includes("test"))
    assert.deepEqual(copiesAfter.sort(), copiesBefore.sort())
  } finally {
    rmSync(projectRoot, { force: true, recursive: true })
  }
})

for (const collision of [true, false]) {
  test(`Console only retries a startup listener collision (collision=${collision})`, async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "pdpp-console-smoke-test-"))
    const stage = join(projectRoot, "src-tauri/target/release/reference-stack/console")
    const attempts = join(projectRoot, "attempts")
    mkdirSync(stage, { recursive: true })
    writeFileSync(join(stage, "launch.mjs"), `
import { appendFileSync, existsSync } from "node:fs"
import { createServer } from "node:http"
import { createHash } from "node:crypto"
const file = ${JSON.stringify(attempts)}
const hadAttempt = existsSync(file)
appendFileSync(file, process.env.PORT + "\\n")
if (!hadAttempt) {
  console.error(${JSON.stringify(collision ? "Error: listen EADDRINUSE: address already in use 127.0.0.1:PORT" : "Error: broken configuration")})
  process.exit(1)
}
const server = createServer((req, res) => {
  const body = "fixture"
  if (req.url === "/") { res.setHeader("content-type", "text/html"); return res.end("<html>test</html>") }
  if (req.url === "/favicon.ico") { res.writeHead(307, {location: "/icon"}); return res.end() }
  if (req.url === "/icon") {res.setHeader("content-type", "image/svg+xml"); return res.end("<svg></svg>")}
  if (req.url === "/.well-known/skills/index.json") {
    return res.end(JSON.stringify({skills:[{files:[{url:"http://127.0.0.1/file",repo_path:"file",bytes:body.length,sha256:createHash("sha256").update(body).digest("hex")}]}]}))
  }
  if (req.url === "/file") return res.end(body)
  if (req.url === "/llms-full.txt") return res.end("## file")
  res.end("{}")
})
server.listen(Number(process.env.PORT), "127.0.0.1")
process.stdin.resume()
process.stdin.on("end", () => server.close(() => process.exit(0)))
`)
    try {
      const start = () => smokeConsoleStack({ nodeBinary: process.execPath, projectRoot, requestOptions: { totalMs: 3000 } })
      if (collision) await start()
      else await assert.rejects(start(), /Console exited/)
      const ports = readFileSync(attempts, "utf8").trim().split("\n")
      assert.equal(ports.length, collision ? 2 : 1)
      assert.equal(new Set(ports).size, ports.length)
    } finally {
      rmSync(projectRoot, { force: true, recursive: true })
    }
  })
}
