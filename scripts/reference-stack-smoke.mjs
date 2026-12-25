#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn, spawnSync } from "node:child_process"
import { parseArgs as parseVerifyArgs } from "./verify-reference-stack.mjs"
import { verifyReferenceStackRoot } from "./ensure-reference-stack.js"
import { resolveNodeBinary } from "./resolve-node-binary.mjs"

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : null
      server.close(error => {
        if (error) reject(error)
        else if (port) resolvePort(port)
        else reject(new Error("failed to allocate a free port"))
      })
    })
  })
}

export function smokeEnv(env, dataDir, asPort, rsPort) {
  const {
    DATABASE_URL: _databaseUrl,
    PDPP_DATABASE_URL: _pdppDatabaseUrl,
    PDPP_REFERENCE_OPERATIONAL_DEFAULTS: _referenceOperationalDefaults,
    PDPP_SEMANTIC_EMBEDDING_BACKEND: _semanticEmbeddingBackend,
    PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT: _restartContract,
    ...clean
  } = env
  return {
    ...clean,
    AS_PORT: String(asPort),
    RS_PORT: String(rsPort),
    PDPP_DATA_DIR: dataDir,
    PDPP_DB_PATH: join(dataDir, "pdpp.sqlite"),
    PDPP_STORAGE_BACKEND: "sqlite",
    PDPP_BIND_HOST: "127.0.0.1",
    PDPP_PARENT_LIFELINE: "stdin",
    PDPP_EMBEDDING_DOWNLOAD_ALLOWED: "0",
    PATCHRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
  }
}

export function createSmokeDataDirectory(tempRoot = tmpdir()) {
  return mkdtempSync(join(realpathSync(tempRoot), "pdpp-reference-smoke-"))
}

export function observeChild(child) {
  let result
  let resolveExit
  const settled = new Promise(resolve => { resolveExit = resolve })
  const observe = value => {
    if (result) return
    result = value
    resolveExit(value)
  }
  child.on("error", error => observe({ error, notSpawned: !child.pid }))
  child.once("exit", (code, signal) => observe({ code, signal }))
  if (child.exitCode != null || child.signalCode != null) {
    observe({ code: child.exitCode, signal: child.signalCode })
  }
  return { settled, result: () => result }
}

function earlyExit(result) {
  if (result.error) return result.error
  return new Error(`RI exited before health check (${result.code ?? result.signal})`)
}

export async function waitForHealth(
  asPort, rsPort, observed,
  { fetchHealth = fetch, readinessMs = 30_000, requestMs = 1_000, retryMs = 250 } = {},
) {
  const stop = new AbortController()
  const exit = observed.settled.then(result => {
    stop.abort()
    return { exit: result }
  })
  const deadline = Date.now() + readinessMs
  let lastError
  try {
    while (Date.now() < deadline) {
      const gone = observed.result()
      if (gone) throw earlyExit(gone)
      const perRequest = Math.min(requestMs, Math.max(1, deadline - Date.now()))
      const request = new AbortController()
      const signal = AbortSignal.any([stop.signal, request.signal])
      async function readStatus(url) {
        const response = await fetchHealth(url, { signal })
        if (response.body) void response.body.cancel().catch(() => {})
        return response.status
      }
      const batch = Promise.all([
        readStatus(`http://127.0.0.1:${asPort}/`),
        readStatus(`http://127.0.0.1:${rsPort}/.well-known/oauth-protected-resource`),
      ]).then(statuses => ({ statuses }), error => ({ error }))
      let timeoutId
      const expired = new Promise(resolve => {
        timeoutId = setTimeout(() => resolve({ error: new Error("RI health request timed out") }), perRequest)
      })
      const result = await Promise.race([exit, batch, expired]).finally(() => {
        clearTimeout(timeoutId)
        request.abort()
      })
      const stopped = observed.result()
      if (stopped) throw earlyExit(stopped)
      if (result.statuses?.every(status => status === 200)) return
      lastError = result.error ?? new Error(`health routes returned HTTP ${result.statuses.join("/")}`)
      const pause = new Promise(resolve => {
        const timer = setTimeout(resolve, Math.min(retryMs, Math.max(0, deadline - Date.now())))
        exit.then(() => { clearTimeout(timer); resolve() })
      })
      if ((await Promise.race([exit, pause]))?.exit) throw earlyExit(observed.result())
    }
    throw new Error("RI health check exceeded its deadline", { cause: lastError })
  } finally {
    stop.abort()
  }
}

// Wait for the launcher's clean exit. On a signal the server spends up to about 4 s in its
// parallel drains (route release 3 s + 1 s, HTTP and backfill 2 s), then stops its workers and
// closes storage; 6 s left no room for a slow macOS runner. The ceiling still fails a hung server.
const REFERENCE_SMOKE_SHUTDOWN_MS = 20_000

export async function stopSmokeChild(child, observed, dataDir, {
  shutdownMs = REFERENCE_SMOKE_SHUTDOWN_MS, remove = rmSync, warn = console.warn,
} = {}) {
  // The launcher inherits this pipe into its server subprocess. EOF asks the
  // server itself to shut down, unlike killing the forwarding PID on Windows.
  child.stdin?.on("error", () => {})
  child.stdin?.end()
  let timer
  const result = await Promise.race([
    observed.settled,
    new Promise(resolve => { timer = setTimeout(resolve, shutdownMs) }),
  ]).finally(() => clearTimeout(timer))
  child.stdin?.destroy()
  // A zero exit is a clean acknowledgement from the server/launcher. A signal
  // or abnormal launcher exit doesn't prove a forwarding subprocess is gone.
  if (result?.code === 0 || result?.notSpawned) {
    remove(dataDir, { force: true, recursive: true })
    return true
  }
  child.unref?.()
  warn(`Reference stack shutdown could not be confirmed; kept scratch at ${dataDir}`)
  return false
}

function parseRoot(argv) {
  return parseVerifyArgs(argv).root
}

// The smallest model that makes the library compute: one node that adds its input x to itself.
// ONNX stores a model as a protobuf message; each part is a field number with its content.
const varintField = (number, value) => Buffer.from([number << 3, value])
const field = (number, ...content) => {
  const body = Buffer.concat(content.map(part => Buffer.from(part)))
  return Buffer.concat([Buffer.from([(number << 3) | 2, body.length]), body])
}
function doublingModel() {
  const FLOAT = 1
  const twoFloats = name => [
    field(1, name),
    field(2, field(1, varintField(1, FLOAT), field(2, field(1, varintField(1, 2))))),
  ]
  const graph = field(7,
    field(1, field(1, "x"), field(1, "x"), field(2, "y"), field(4, "Add")),
    field(2, "double"),
    field(11, ...twoFloats("x")),
    field(12, ...twoFloats("y")),
  )
  return Buffer.concat([varintField(1, 8), graph, field(8, varintField(2, 13))])
}

// Runs in the staged folder. It takes the library the way the server does, through transformers.
const RUN_MODEL = `
import { createRequire } from "node:module";
await import("@huggingface/transformers");
const { InferenceSession, Tensor } = createRequire(import.meta.resolve("@huggingface/transformers"))("onnxruntime-node");
const model = Buffer.from("${doublingModel().toString("base64")}", "base64");
const session = await InferenceSession.create(model, { executionProviders: ["cpu"] });
const { y } = await session.run({ x: new Tensor("float32", [1.5, 4], [2]) });
await session.release();
console.log("model answered " + Array.from(y.data).join(" "));
`

/**
 * Search by meaning needs onnxruntime, whose files for other systems are left out of the staged folder. Starting the
 * server does not load it, so this runs a model with it. Returns false on a Mac with an Intel processor when the
 * library has no file for it: there search by meaning is not available, with or without the files left out.
 */
export function checkModelLibrary(root, nodeBinary, { platform = process.platform, arch = process.arch } = {}) {
  const run = spawnSync(nodeBinary, ["--input-type=module", "-e", RUN_MODEL], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
  })
  if (run.status === 0 && run.stdout.includes("model answered 3 8")) return true
  if (
    platform === "darwin" && arch === "x64" &&
    /Cannot find module '[^']*\/darwin\/x64\/onnxruntime_binding\.node'/.test(run.stderr)
  ) return false
  const cause = run.error?.message ?? `exit ${run.status ?? run.signal}`
  throw new Error(`The staged onnxruntime did not run a model (${cause}): ${run.stdout}${run.stderr}`)
}

async function runSmoke(root) {
  verifyReferenceStackRoot(root)
  const nodeBinary = resolveNodeBinary(process.env.PDPP_NODE_BINARY || process.execPath)
  console.log(checkModelLibrary(root, nodeBinary)
    ? "Search by meaning: the staged onnxruntime ran a model"
    : "Search by meaning: not available here, onnxruntime has no file for a Mac with an Intel processor")
  const asPort = await freePort()
  const rsPort = await freePort()
  // If shutdown fails, keep this directory outside the verified desktop artifact.
  const dataDir = createSmokeDataDirectory()
  let child
  try {
    child = spawn(nodeBinary, ["launch.mjs"], {
      cwd: root,
      env: smokeEnv(process.env, dataDir, asPort, rsPort),
      stdio: ["pipe", "inherit", "inherit"],
    })
  } catch (error) {
    rmSync(dataDir, { force: true, recursive: true })
    throw error
  }
  const observed = observeChild(child)
  let checked
  try {
    await waitForHealth(asPort, rsPort, observed)
  } finally {
    checked = await stopSmokeChild(child, observed, dataDir)
  }
  if (!checked) throw new Error("Reference stack was healthy, but shutdown was not confirmed")
  console.log(`Reference stack health routes returned 200 on ${asPort}/${rsPort}`)
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runSmoke(parseRoot(process.argv.slice(2))).catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
