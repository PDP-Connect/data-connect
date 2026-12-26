#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isMainModule } from "./is-main-module.js"
import { resolveNodeBinary } from "./resolve-node-binary.mjs"
import { StartupPortCollision, observeStartupOutput, retryPortStartup } from "./retry-port-startup.mjs"

const PROJECT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))

function parseArgs(argv) {
  let profile = "release"
  let nodeBinary = join(PROJECT_ROOT, "src-tauri", "binaries", "pdpp-node")
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === "--profile") profile = argv[++index]
    else if (argument === "--node-binary" || argument === "--node")
      nodeBinary = argv[++index]
    else throw new Error(`unknown argument: ${argument}`)
  }
  return { nodeBinary, profile }
}

export function resolveConsoleNodeBinary(nodeBinary, projectRoot = PROJECT_ROOT) {
  const configured = nodeBinary || join(projectRoot, "src-tauri", "binaries", "pdpp-node")
  return resolveNodeBinary(configured)
}

async function freePort() {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : null
  await new Promise((resolveClose, rejectClose) =>
    server.close(error => (error ? rejectClose(error) : resolveClose()))
  )
  if (!port) throw new Error("failed to allocate a free port")
  return port
}

export function createConsoleRequester({
  fetchRequest = fetch,
  totalMs = 60_000,
  requestMs = 5_000,
  now = Date.now,
} = {}) {
  const deadline = now() + totalMs
  const remainingMs = () => Math.max(0, deadline - now())

  const request = async (url, options = {}) => {
    const remaining = remainingMs()
    if (remaining === 0) throw new Error("Console smoke exceeded its total request deadline")
    const timeoutMs = Math.min(requestMs, remaining)
    const timeoutController = new AbortController()
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutController.signal])
      : timeoutController.signal
    let timeout
    const work = (async () => {
      const response = await fetchRequest(url, { ...options, signal })
      const body = response.body
        ? Buffer.from(await response.arrayBuffer())
        : Buffer.alloc(0)
      return { status: response.status, headers: response.headers, body }
    })()
    const expired = new Promise((_, reject) => {
      timeout = setTimeout(() => {
        timeoutController.abort()
        reject(new Error(`Console smoke request timed out after ${timeoutMs}ms: ${url}`))
      }, timeoutMs)
    })

    try {
      return await Promise.race([work, expired])
    } finally {
      clearTimeout(timeout)
      timeoutController.abort()
    }
  }
  request.remainingMs = remainingMs
  return request
}

export function observeConsoleChild(child) {
  let result
  let resolveExit
  const settled = new Promise(resolvePromise => {
    resolveExit = resolvePromise
  })
  const observe = value => {
    if (result) return
    result = value
    resolveExit(value)
  }
  child.once("error", error => observe({ error }))
  child.once("exit", (code, signal) => observe({ code, signal }))
  if (child.exitCode != null || child.signalCode != null) {
    observe({ code: child.exitCode, signal: child.signalCode })
  }
  return { settled, result: () => result }
}

async function waitForExit(observed, timeoutMs) {
  if (observed.result()) return observed.result()
  let timeout
  return Promise.race([
    observed.settled,
    new Promise(resolvePromise => {
      timeout = setTimeout(() => resolvePromise(null), timeoutMs)
    }),
  ]).finally(() => clearTimeout(timeout))
}

export async function stopConsoleChild(child, observed, {
  lifelineMs = 3_000,
  terminateMs = 2_000,
  killMs = 1_000,
} = {}) {
  if (!child) return
  if (observed.result()) {
    const result = observed.result()
    if (result.code === 0) return
    throw new Error(
      `Console exited before shutdown (code ${result.code ?? "unknown"}, ` +
        `signal ${result.signal ?? "none"})`
    )
  }

  const lifelineRequested = Boolean(child.stdin)
  child.stdin?.on("error", () => {})
  child.stdin?.end()

  let result = await waitForExit(observed, lifelineMs)
  if (
    result?.code === 0 ||
    (lifelineRequested && (result?.code === 143 || result?.signal === "SIGTERM"))
  ) return
  if (result) {
    throw new Error(
      `Console exited unexpectedly after lifeline shutdown (code ${result.code ?? "unknown"}, ` +
        `signal ${result.signal ?? "none"})`
    )
  }

  child.kill("SIGTERM")
  result = await waitForExit(observed, terminateMs)
  if (result) {
    if (result.code === 0 || result.code === 143 || result.signal === "SIGTERM") return
    throw new Error(
      `Console exited unexpectedly after SIGTERM (code ${result.code ?? "unknown"}, ` +
        `signal ${result.signal ?? "none"})`
    )
  }

  child.kill("SIGKILL")
  result = await waitForExit(observed, killMs)
  if (result) {
    throw new Error(
      `Console did not stop cleanly and required SIGKILL (code ${result.code ?? "unknown"}, signal ${result.signal ?? "none"})`
    )
  }

  child.unref?.()
  throw new Error(`Console did not exit after SIGKILL within ${killMs}ms; shutdown is unconfirmed`)
}

function isOwnerLoginRedirect(location) {
  if (!location) return false
  try {
    return new URL(location, "http://127.0.0.1").pathname === "/owner/login"
  } catch {
    return false
  }
}

function assertConsoleRootResponse(response) {
  const location = response.headers.get("location") || ""
  if (response.status >= 300 && response.status < 400) {
    if (!isOwnerLoginRedirect(location)) {
      throw new Error(
        `console root redirected outside the owner console: ${response.status} ${location}`
      )
    }
    return { location, status: response.status }
  }
  if (response.status !== 200) return null

  const contentType = response.headers.get("content-type") || ""
  const body = response.body.toString("utf8")
  if (
    !contentType.toLowerCase().includes("text/html") ||
    !/<(?:!doctype\s+html|html\b)/i.test(body)
  ) {
    throw new Error(
      `console root must be HTML, not JSON or another API response: ${response.status} ${contentType}`
    )
  }
  return { location, status: response.status }
}

export async function waitForConsole(port, observed, request) {
  const url = `http://127.0.0.1:${port}/`
  let lastError = new Error("console did not answer")
  while (request.remainingMs() > 0) {
    const exit = observed.result()
    if (exit) {
      throw exit.error ?? new Error(`Console exited before readiness (${exit.code ?? exit.signal})`)
    }
    let response
    try {
      response = await request(url, {
        headers: { accept: "text/html" },
        redirect: "manual",
      })
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }

    const ended = observed.result()
    if (ended) throw ended.error ?? new Error(`Console exited before readiness (${ended.code ?? ended.signal})`)
    if (response) {
      const root = assertConsoleRootResponse(response)
      const location = response.headers.get("location") || ""
      if (root) return root
      lastError = new Error(`unexpected console response: ${response.status} ${location}`)
    }
    const pauseMs = Math.min(250, request.remainingMs())
    if (pauseMs > 0) await new Promise(resolveDelay => setTimeout(resolveDelay, pauseMs))
  }
  throw new Error("Console readiness exceeded its total deadline", { cause: lastError })
}

async function fetchConsole(request, port, pathname) {
  return request(`http://127.0.0.1:${port}${pathname}`, { redirect: "manual" })
}

export async function assertConsoleFavicon(request, port) {
  const origin = `http://127.0.0.1:${port}`
  const favicon = await request(`${origin}/favicon.ico`, { redirect: "manual" })
  const location = favicon.headers.get("location") || ""
  let iconUrl
  try {
    iconUrl = new URL(location, origin)
  } catch {
    throw new Error(`favicon redirect has an invalid location: ${favicon.status} ${location}`)
  }
  if (
    favicon.status !== 307 ||
    iconUrl.origin !== origin ||
    iconUrl.pathname !== "/icon"
  ) {
    throw new Error(
      `favicon redirect must resolve to same-origin /icon: ${favicon.status} ${location}`
    )
  }

  const icon = await request(iconUrl, { redirect: "manual" })
  const contentType = icon.headers.get("content-type") || ""
  if (
    icon.status !== 200 ||
    !contentType.toLowerCase().startsWith("image/svg+xml") ||
    !/<svg\b/i.test(icon.body.toString("utf8"))
  ) {
    throw new Error(`Console icon route must return SVG: ${icon.status} ${contentType}`)
  }
}

async function assertAgentRoutes(request, port) {
  const catalogResponse = await fetchConsole(request, port, "/.well-known/skills/index.json")
  if (catalogResponse.status !== 200) {
    throw new Error(`agent skill catalog failed: ${catalogResponse.status}`)
  }
  const catalog = JSON.parse(catalogResponse.body.toString("utf8"))
  const files = catalog.skills?.flatMap(skill => skill.files || []) || []
  if (files.length === 0) throw new Error("agent skill catalog is empty")

  for (const file of files) {
    const pathname = new URL(file.url).pathname
    const response = await fetchConsole(request, port, pathname)
    if (response.status !== 200) {
      throw new Error(`traced agent skill file failed: ${pathname} (${response.status})`)
    }
    const body = response.body
    const digest = createHash("sha256").update(body).digest("hex")
    if (body.byteLength !== file.bytes || digest !== file.sha256) {
      throw new Error(`traced agent skill file does not match its catalog marker: ${pathname}`)
    }
  }

  const fullTextResponse = await fetchConsole(request, port, "/llms-full.txt")
  if (fullTextResponse.status !== 200) {
    throw new Error(`full agent skill index failed: ${fullTextResponse.status}`)
  }
  const fullText = fullTextResponse.body.toString("utf8")
  for (const file of files) {
    if (!fullText.includes(`## ${file.repo_path}`)) {
      throw new Error(`full agent skill index is missing ${file.repo_path}`)
    }
  }
}

export async function smokeConsoleStack(options = {}) {
  return retryPortStartup(() => startConsoleSmoke(options))
}

async function startConsoleSmoke({
  nodeBinary,
  profile = "release",
  projectRoot = PROJECT_ROOT,
  requestOptions,
  shutdownOptions,
} = {}) {
  const resolvedNodeBinary = resolveConsoleNodeBinary(nodeBinary, projectRoot)
  if (!existsSync(resolvedNodeBinary)) {
    throw new Error(`Node sidecar is missing: ${resolvedNodeBinary}`)
  }

  const stageDirectory = join(
    projectRoot,
    "src-tauri",
    "target",
    profile,
    "reference-stack",
    "console"
  )
  if (!existsSync(join(stageDirectory, "launch.mjs")))
    throw new Error(
      `staged console launcher is missing: ${join(stageDirectory, "launch.mjs")}`
    )
  // The Console server writes Next's route cache into the tree it runs from.
  // Run it from a copy, so smoke leaves the staged tree, which is the one that
  // ships, byte for byte as staged and as its manifest records it.
  const runDirectory = mkdtempSync(join(tmpdir(), "pdpp-console-smoke-"))
  const launcher = join(runDirectory, "launch.mjs")
  try {
    cpSync(stageDirectory, runDirectory, { recursive: true })
  } catch (error) {
    rmSync(runDirectory, { force: true, maxRetries: 5, recursive: true, retryDelay: 200 })
    throw error
  }

  const referenceStub = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })
  let child
  let observed
  let classifyStartup
  let ready = false
  let smokeResult
  let smokeError
  let shutdownError
  try {
    referenceStub.listen(0, "127.0.0.1")
    await once(referenceStub, "listening")
    const referenceAddress = referenceStub.address()
    const referencePort =
      typeof referenceAddress === "object" && referenceAddress
        ? referenceAddress.port
        : null
    if (!referencePort) throw new Error("failed to allocate the reference stub port")

    const consolePort = await freePort()
    const referenceUrl = `http://127.0.0.1:${referencePort}`
    child = spawn(resolvedNodeBinary, [launcher], {
      cwd: runDirectory,
      env: {
        ...process.env,
        HOSTNAME: "127.0.0.1",
        NODE_ENV: "production",
        PDPP_AS_URL: referenceUrl,
        PDPP_PARENT_LIFELINE: "stdin",
        PDPP_REFERENCE_ORIGIN: `http://127.0.0.1:${consolePort}`,
        PDPP_RS_URL: referenceUrl,
        PORT: String(consolePort),
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    observed = observeConsoleChild(child)
    classifyStartup = observeStartupOutput(child)
    const request = createConsoleRequester(requestOptions)

    const response = await waitForConsole(consolePort, observed, request)
    ready = true
    await assertConsoleFavicon(request, consolePort)
    for (const pathname of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource/example",
      "/.well-known/llms.txt",
    ]) {
      const rewrite = await fetchConsole(request, consolePort, pathname)
      if (rewrite.status !== 200)
        throw new Error(`rewrite failed for ${pathname}: ${rewrite.status}`)
    }
    await assertAgentRoutes(request, consolePort)
    smokeResult = { response, stageDirectory }
  } catch (error) {
    smokeError = !ready && classifyStartup ? await classifyStartup(error, observed) : error
  } finally {
    // The collision marker requires an observed nonzero exit and drained pipes.
    if (child && observed && !(smokeError instanceof StartupPortCollision)) {
      try {
        await stopConsoleChild(child, observed, shutdownOptions)
      } catch (error) {
        shutdownError = error
      }
    }
    try {
      await closeReferenceStub(referenceStub)
    } catch (error) {
      shutdownError ??= error
    }
    try {
      rmSync(runDirectory, { force: true, maxRetries: 5, recursive: true, retryDelay: 200 })
    } catch (error) {
      console.warn(`[console-stack-smoke] could not remove ${runDirectory}: ${error.message}`)
      if (smokeError instanceof StartupPortCollision) shutdownError ??= error
    }
  }

  if (smokeError && shutdownError) {
    const smokeMessage = smokeError instanceof Error ? smokeError.message : String(smokeError)
    const shutdownMessage = shutdownError instanceof Error ? shutdownError.message : String(shutdownError)
    throw new AggregateError(
      [smokeError, shutdownError],
      `Console smoke failed: ${smokeMessage}; cleanup also failed: ${shutdownMessage}`
    )
  }
  if (smokeError) throw smokeError
  if (shutdownError) throw shutdownError
  return smokeResult
}

async function closeReferenceStub(server) {
  if (!server.listening) return
  await new Promise((resolveClose, rejectClose) => {
    server.close(error => (error ? rejectClose(error) : resolveClose()))
    server.closeAllConnections?.()
  })
}

if (isMainModule(import.meta.url, process.argv[1])) {
  smokeConsoleStack(parseArgs(process.argv.slice(2)))
    .then(({ response, stageDirectory }) => {
      console.log(
        `[console-stack-smoke] ${response.status} ${response.location || "/"}`
      )
      console.log(`[console-stack-smoke] verified ${stageDirectory}`)
    })
    .catch(error => {
      console.error(`[console-stack-smoke] ${error.message}`)
      process.exitCode = 1
    })
}
