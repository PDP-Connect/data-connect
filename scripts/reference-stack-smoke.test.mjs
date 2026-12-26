// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"
import {
  checkModelLibrary,
  checkSignInBrowser,
  createSmokeDataDirectory,
  observeChild,
  smokeEnv,
  smokeReferenceHealth,
  stopSmokeChild,
  waitForHealth,
} from "./reference-stack-smoke.mjs"
import { resolveNodeBinary } from "./resolve-node-binary.mjs"

function child(props = {}) {
  return Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }, props)
}

test("smoke owns SQLite, loopback and the launcher lifeline", () => {
  const ambient = {
    DATABASE_URL: "bogus",
    PDPP_DATABASE_URL: "bogus",
    PDPP_STORAGE_BACKEND: "postgres",
    PDPP_REFERENCE_OPERATIONAL_DEFAULTS: "1",
    PDPP_SEMANTIC_EMBEDDING_BACKEND: "local",
    PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT: "1",
  }
  const env = smokeEnv(ambient, "scratch", 5001, 5002)
  assert.equal(env.PDPP_STORAGE_BACKEND, "sqlite")
  assert.equal(env.PDPP_DB_PATH, join("scratch", "pdpp.sqlite"))
  assert.equal(env.PDPP_BIND_HOST, "127.0.0.1")
  assert.equal(env.PDPP_PARENT_LIFELINE, "stdin")
  assert.equal(Object.hasOwn(env, "PDPP_DATABASE_URL"), false)
  assert.equal(Object.hasOwn(env, "DATABASE_URL"), false)
  assert.equal(Object.hasOwn(env, "PDPP_REFERENCE_OPERATIONAL_DEFAULTS"), false)
  assert.equal(Object.hasOwn(env, "PDPP_SEMANTIC_EMBEDDING_BACKEND"), false)
  assert.equal(Object.hasOwn(env, "PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT"), false)
  assert.equal(ambient.DATABASE_URL, "bogus")
})

test("production launcher fixture keeps the semantic backend on its desktop default", () => {
  const launcherSource = readFileSync(new URL("./ensure-reference-stack.js", import.meta.url), "utf8")
  assert.match(launcherSource, /const serverEnv = \{\s*\.\.\.process\.env,[\s\S]*?NODE_ENV: "production"/)

  const smokeEnvironment = smokeEnv({
    NODE_ENV: "development",
    PDPP_REFERENCE_OPERATIONAL_DEFAULTS: "1",
    PDPP_SEMANTIC_EMBEDDING_BACKEND: "local",
    PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT: "1",
  }, "scratch", 5001, 5002)
  const fixture = `
    const serverEnv = { ...process.env, NODE_ENV: "production" };
    const keys = [
      "PDPP_REFERENCE_OPERATIONAL_DEFAULTS",
      "PDPP_SEMANTIC_EMBEDDING_BACKEND",
      "PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT",
    ];
    process.stdout.write(JSON.stringify({
      nodeEnv: serverEnv.NODE_ENV,
      semanticOverrides: keys.filter(key => Object.hasOwn(serverEnv, key)),
    }));
  `
  const launched = spawnSync(process.execPath, ["-e", fixture], {
    encoding: "utf8",
    env: smokeEnvironment,
  })
  assert.equal(launched.status, 0, launched.stderr)
  assert.deepEqual(JSON.parse(launched.stdout), { nodeEnv: "production", semanticOverrides: [] })
})

test("relative sidecars resolve from the caller before the staged child cwd", () => {
  const relativeSidecar = "src-tauri/binaries/pdpp-node-test"
  const callerCwd = process.cwd()
  const stagedChildCwd = join(callerCwd, "src-tauri/target/release/reference-stack")
  const absoluteSidecar = resolveNodeBinary(relativeSidecar)

  assert.equal(absoluteSidecar, resolve(callerCwd, relativeSidecar))
  assert.notEqual(absoluteSidecar, resolve(stagedChildCwd, relativeSidecar))
})

test("temporary smoke data resolves a symbolic-link parent", t => {
  const fixtureRoot = mkdtempSync(
    join(realpathSync(tmpdir()), "pdpp-smoke-symlink-parent-")
  )
  const realTempRoot = join(fixtureRoot, "real")
  const linkedTempRoot = join(fixtureRoot, "linked")
  mkdirSync(realTempRoot)
  try {
    symlinkSync(realTempRoot, linkedTempRoot, "dir")
  } catch (error) {
    rmSync(fixtureRoot, { force: true, recursive: true })
    if (["EACCES", "EPERM", "ENOTSUP"].includes(error.code)) {
      t.skip(`directory symlinks are unavailable: ${error.code}`)
      return
    }
    throw error
  }

  try {
    const dataDirectory = createSmokeDataDirectory(linkedTempRoot)
    assert.notEqual(realpathSync(linkedTempRoot), linkedTempRoot)
    assert.equal(dirname(dataDirectory), realTempRoot)
    assert.equal(realpathSync(dataDirectory), dataDirectory)
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true })
  }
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

function fakeLauncher() {
  const child = new EventEmitter()
  child.stdin = new EventEmitter()
  child.stdin.end = () => {}
  child.stdin.destroy = () => {}
  return child
}

test("accepts a clean exit after the old six-second deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const child = fakeLauncher()
  const removed = []
  const stopped = stopSmokeChild(child, observeChild(child), "scratch", {
    remove: path => removed.push(path),
    warn: () => {},
  })
  t.mock.timers.tick(6_001)
  await Promise.resolve()
  child.emit("exit", 0, null)
  assert.equal(await stopped, true)
  assert.deepEqual(removed, ["scratch"])
})

test("a child that never exits still fails and retains scratch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const child = fakeLauncher()
  const warnings = []
  const stopped = stopSmokeChild(child, observeChild(child), "scratch", {
    remove: () => assert.fail("unconfirmed shutdown must preserve scratch"),
    warn: message => warnings.push(message),
  })
  t.mock.timers.tick(6_001)
  assert.deepEqual(warnings, [])
  t.mock.timers.tick(13_999)
  assert.equal(await stopped, false)
  assert.equal(warnings.length, 1)
})

/** A staged folder with stand-ins for transformers and for onnxruntime, whose code is `library`. */
function stagedLibrary(t, library) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pdpp-smoke-library-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const write = (name, main, source) => {
    const folder = join(root, "node_modules", name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name, main }))
    writeFileSync(join(folder, main), source)
  }
  write("@huggingface/transformers", "index.cjs", `require("onnxruntime-node")`)
  write("onnxruntime-node", "index.cjs", library)
  return root
}

const answering = values => `
exports.Tensor = class { constructor(type, data) { this.data = data } }
exports.InferenceSession = { create: async () => ({ run: async () => ({ y: { data: ${values} } }), release: async () => {} }) }`
const missing = path => `require(${JSON.stringify(path)})`
const linux = { platform: "linux", arch: "x64" }
const intelMac = { platform: "darwin", arch: "x64" }

test("search by meaning passes only when the staged library computes the right answer", t => {
  assert.equal(checkModelLibrary(stagedLibrary(t, answering("[3, 8]")), process.execPath, linux), true)
  assert.throws(() => checkModelLibrary(stagedLibrary(t, answering("[0, 0]")), process.execPath, linux), /did not run a model/)
})

test("a missing library file is accepted only on a Mac with an Intel processor, and only that file", t => {
  const intelFile = stagedLibrary(t, missing("../bin/napi-v6/darwin/x64/onnxruntime_binding.node"))
  assert.equal(checkModelLibrary(intelFile, process.execPath, intelMac), false)
  assert.throws(() => checkModelLibrary(intelFile, process.execPath, linux), /did not run a model/)
  const armFile = stagedLibrary(t, missing("../bin/napi-v6/darwin/arm64/onnxruntime_binding.node"))
  assert.throws(
    () => checkModelLibrary(armFile, process.execPath, { platform: "darwin", arch: "arm64" }),
    /did not run a model/
  )
  const other = stagedLibrary(t, missing("onnxruntime-web"))
  assert.throws(() => checkModelLibrary(other, process.execPath, intelMac), /did not run a model/)
})

test("a staged folder that cannot attach to the browser fails the check", t => {
  const root = stagedLibrary(t, "")
  assert.throws(() => checkSignInBrowser(root, process.execPath, process.execPath), /did not open a sign-in page/)
})

for (const collision of [true, false]) {
  test(`reference health only retries a startup listener collision (collision=${collision})`, async () => {
    const root = mkdtempSync(join(tmpdir(), "pdpp-reference-fixture-"))
    const attempts = join(root, "attempts")
    const previousTmp = process.env.TMPDIR
    process.env.TMPDIR = root
    writeFileSync(join(root, "launch.mjs"), `
import { appendFileSync, existsSync } from "node:fs"
import { createServer } from "node:http"
const file = ${JSON.stringify(attempts)}
const hadAttempt = existsSync(file)
appendFileSync(file, process.env.AS_PORT + "/" + process.env.RS_PORT + "\\n")
if (!hadAttempt) {
  console.error(${JSON.stringify(collision ? "Error: listen EADDRINUSE: address already in use 127.0.0.1:PORT" : "Error: broken configuration")})
  process.exit(1)
}
const servers = [process.env.AS_PORT, process.env.RS_PORT].map(port => {
  const server = createServer((req, res) => res.end("{}"))
  server.listen(Number(port), "127.0.0.1")
  return server
})
process.stdin.resume()
process.stdin.on("end", () => {
  let remaining = servers.length
  for (const server of servers) server.close(() => { if (--remaining === 0) process.exit(0) })
})
`)
    try {
      const start = () => smokeReferenceHealth(root, process.execPath)
      if (collision) await start()
      else await assert.rejects(start(), /RI exited/)
      const ports = readFileSync(attempts, "utf8").trim().split("\n")
      assert.equal(ports.length, collision ? 2 : 1)
      assert.equal(new Set(ports).size, ports.length)
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
      rmSync(root, { recursive: true, force: true })
    }
  })
}
