#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { once } from "node:events"
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { retryPortStartup, runOwnedHarness, startupBindError } from "../e2e/harness.mjs"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const CONSOLE_ROOT = join(REPO_ROOT, "apps/console")
const delay = milliseconds => new Promise(resolveDelay => setTimeout(resolveDelay, milliseconds))

async function freePorts(count) {
  const servers = []
  const ports = []
  try {
    for (let index = 0; index < count; index += 1) {
      const server = createServer()
      servers.push(server)
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : null
      if (!port) throw new Error("failed to allocate a free port")
      ports.push(port)
    }
  } finally {
    await Promise.all(servers.map(server => new Promise((resolveClose, rejectClose) =>
      server.close(error => (error ? rejectClose(error) : resolveClose()))
    )))
  }
  return ports
}

function snapshotDefaultBuild() {
  const buildIdPath = join(CONSOLE_ROOT, ".next", "BUILD_ID")
  return {
    buildId: readFileSync(buildIdPath, "utf8"),
    mtimeNs: statSync(buildIdPath, { bigint: true }).mtimeNs,
  }
}

function assertDefaultBuildUnchanged(before) {
  const after = snapshotDefaultBuild()
  assert.equal(after.buildId, before.buildId, "the custom build must not replace the default BUILD_ID")
  assert.equal(after.mtimeNs, before.mtimeNs, "the custom build must not touch the default BUILD_ID mtime")
}

function runCustomBuild(distDir) {
  const result = spawnSync("pnpm", ["--dir", "apps/console", "run", "build"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PDPP_TEST_NEXT_DIST_DIR: distDir,
      NEXT_TELEMETRY_DISABLED: "1",
    },
    stdio: "inherit",
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Console custom distDir build exited ${result.status ?? result.signal}`)
}

function assertCustomBuildExists(customRoot) {
  for (const path of [
    join(customRoot, "BUILD_ID"),
    join(customRoot, "prerender-manifest.json"),
    join(customRoot, "standalone/apps/console/server.js"),
  ]) {
    assert.ok(existsSync(path), `custom Console build output is missing ${path}`)
    assert.ok(statSync(path).size > 0, `custom Console build output is empty: ${path}`)
  }
}

function observeChild(child) {
  let result
  child.once("error", error => { result = { error } })
  child.once("exit", (code, signal) => { result = { code, signal } })
  return () => result
}

async function waitForResponse(url, child, observed, signal, validate) {
  const deadline = Date.now() + 30_000
  let lastError = "server did not answer"
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    const exit = observed()
    if (exit) {
      await child.completion.catch(() => {})
      throw startupBindError(exit.error ?? new Error(`server exited before ${url} (${exit.code ?? exit.signal})`), child.diagnostic())
    }
    try {
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
      })
      const body = await response.text()
      if (validate(response, body)) return
      lastError = `GET ${url} returned ${response.status}`
    } catch (error) {
      if (signal.aborted) signal.throwIfAborted()
      lastError = error instanceof Error ? error.message : String(error)
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      await child.completion.catch(() => {})
      throw startupBindError(new Error(`server exited before ${url}: ${lastError}`), child.diagnostic())
    }
    await delay(250)
  }
  throw new Error(`timed out waiting for ${url}: ${lastError}`)
}

function copyFailureEvidence(customRoot, evidenceRoot) {
  if (!existsSync(customRoot)) return
  try {
    rmSync(evidenceRoot, { force: true, recursive: true })
    mkdirSync(dirname(evidenceRoot), { recursive: true })
    cpSync(customRoot, evidenceRoot, { recursive: true })
    console.error(`Saved custom Console build failure evidence at ${evidenceRoot}`)
  } catch (error) {
    console.error(`Could not preserve custom Console build evidence: ${error instanceof Error ? error.message : error}`)
  }
}

async function proveCustomDistDir() {
  const distDir = process.env.PDPP_TEST_NEXT_DIST_DIR
  assert.match(distDir ?? "", /^\.next-test-ci-[A-Za-z0-9-]+$/, "workflow must provide a unique custom distDir")
  const customRoot = join(CONSOLE_ROOT, distDir)
  const runId = distDir.slice(".next-test-ci-".length)
  const evidenceRoot = join(process.env.RUNNER_TEMP || tmpdir(), `reference-console-custom-distdir-${runId}`)
  assert.equal(existsSync(customRoot), false, `refusing to reuse an existing custom build: ${customRoot}`)
  const defaultBuild = snapshotDefaultBuild()

  try {
    runCustomBuild(distDir)
    assertCustomBuildExists(customRoot)
  } catch (error) {
    copyFailureEvidence(customRoot, evidenceRoot)
    rmSync(customRoot, { force: true, recursive: true })
    assertDefaultBuildUnchanged(defaultBuild)
    throw error
  }

  try {
    const harnessExitCode = await runOwnedHarness(async ({ root, launch, ownCleanup, signal }) => {
      const dataDir = join(root, "data")
      mkdirSync(dataDir, { mode: 0o700 })
      const [asPort, rsPort, consolePort] = await freePorts(3)
      const asUrl = `http://127.0.0.1:${asPort}`
      const rsUrl = `http://127.0.0.1:${rsPort}`
      const consoleUrl = `http://127.0.0.1:${consolePort}`
      const shared = {
        PDPP_DATA_DIR: dataDir,
        PDPP_MANAGED_DESKTOP_HOST: "1",
        PDPP_DB_PATH: join(dataDir, "e2e.sqlite"),
        PDPP_OWNER_PASSWORD: "console-distdir-proof",
        PDPP_REFERENCE_MODE: "composed",
        PDPP_REFERENCE_ORIGIN: consoleUrl,
        PDPP_AS_URL: asUrl,
        PDPP_RS_URL: rsUrl,
        PDPP_BIND_HOST: "127.0.0.1",
        PDPP_EMBEDDING_DOWNLOAD_ALLOWED: "0",
        PDPP_SEMANTIC_EMBEDDING_BACKEND: "stub",
        AS_PORT: String(asPort),
        RS_PORT: String(rsPort),
      }

      ownCleanup(() => {
        assertDefaultBuildUnchanged(defaultBuild)
        rmSync(customRoot, { force: true, recursive: true })
        assert.equal(existsSync(customRoot), false, "custom Console output must be removed after server exit")
        assertDefaultBuildUnchanged(defaultBuild)
      }, { path: customRoot, receiptPath: customRoot })

      try {
        const reference = launch(["--import", "tsx", "server/index.ts"], {
          cwd: join(REPO_ROOT, "reference-implementation"),
          extraEnv: shared,
          output: true,
        })
        const referenceExit = observeChild(reference)
        await waitForResponse(
          `${asUrl}/.well-known/oauth-authorization-server`,
          reference,
          referenceExit,
          signal,
          response => response.status === 200,
        )

        const serverPath = join(customRoot, "standalone/apps/console/server.js")
        const consoleServer = launch([serverPath], {
          cwd: dirname(serverPath),
          extraEnv: {
            ...shared,
            HOSTNAME: "127.0.0.1",
            PORT: String(consolePort),
            PDPP_TEST_NEXT_DIST_DIR: distDir,
            NEXT_TELEMETRY_DISABLED: "1",
          },
          output: true,
        })
        const consoleExit = observeChild(consoleServer)
        await waitForResponse(
          `${consoleUrl}/owner/login`,
          consoleServer,
          consoleExit,
          signal,
          (response, body) => {
            assert.equal(response.status, 200)
            assert.match(response.headers.get("content-type") ?? "", /text\/html/i)
            assert.match(body, /<(?:!doctype\s+html|html\b)/i)
            return body.length > 0
          },
        )
        console.log("Custom Console distDir served /owner/login as HTML")
        return 0
      } catch (error) {
        copyFailureEvidence(customRoot, evidenceRoot)
        throw error
      }
    }, { timeoutMs: 300_000 })
    assert.equal(harnessExitCode, 0, "Console process cleanup must complete successfully")
  } catch (error) {
    copyFailureEvidence(customRoot, evidenceRoot)
    throw error
  }

  assert.equal(existsSync(customRoot), false, "custom Console output must be removed after server exit")
  assertDefaultBuildUnchanged(defaultBuild)
  console.log("Custom Console output was removed; the default build ID and mtime are unchanged")
}

retryPortStartup(proveCustomDistDir).catch(error => {
  console.error(error instanceof Error ? error.stack : error)
  process.exitCode = 1
})
