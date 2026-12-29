// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  CONSOLE_PORT_FILE,
  OWNER_SET_MARKER,
  UNIFIED_DB,
  checkOnce,
  readConsolePort,
  waitForAcceptance,
} from "./clean-install-acceptance.mjs"

function fakeConsole(overrides = {}) {
  const routes = {
    "/": res => {
      res.writeHead(307, { location: "/owner/login?return_to=%2F" })
      res.end()
    },
    "/.well-known/oauth-authorization-server": res => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          issuer: "http://127.0.0.1:1",
          token_endpoint: "http://127.0.0.1:1/token",
        })
      )
    },
    "/.well-known/oauth-protected-resource": res => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ resource: "http://127.0.0.1:2" }))
    },
    ...overrides,
  }
  const server = createServer((req, res) => {
    const route = routes[req.url]
    if (route) return route(res)
    res.writeHead(404)
    res.end()
  })
  return new Promise(resolve =>
    server.listen(0, "127.0.0.1", () => resolve(server))
  )
}

describe("clean-install acceptance", () => {
  let dir
  let server
  let logFile

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "clean-install-"))
    mkdirSync(path.join(dir, "unified"))
    logFile = path.join(dir, "DataConnect.log")
    writeFileSync(
      logFile,
      "[INFO] Owner credential: load_or_create exit duration_ms=12 ok=true\n"
    )
    writeFileSync(path.join(dir, UNIFIED_DB), "x")
  })

  afterEach(() => {
    server?.close()
    server = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  async function startConsole(overrides) {
    server = await fakeConsole(overrides)
    writeFileSync(
      path.join(dir, "unified", "console-port.json"),
      JSON.stringify({ port: server.address().port })
    )
  }

  it("accepts a first-run install whose sidecars answer", async () => {
    await startConsole()
    const { failures, evidence } = await checkOnce(dir, { logFile })
    expect(failures).toEqual([])
    expect(evidence.consoleRoot.status).toBe(307)
  })

  it("rejects an install where the owner password is already set", async () => {
    await startConsole()
    writeFileSync(path.join(dir, OWNER_SET_MARKER), "{}")
    const { failures } = await checkOnce(dir, { logFile })
    expect(failures.join()).toContain(OWNER_SET_MARKER)
  })

  it("rejects a console that serves the dashboard without owner login", async () => {
    await startConsole({
      "/": res => {
        res.writeHead(200)
        res.end("dashboard")
      },
    })
    const { failures } = await checkOnce(dir, { logFile })
    expect(failures.join()).toContain("expected 307 to /owner/login")
  })

  it("rejects a console whose reference-implementation proxy fails", async () => {
    await startConsole({
      "/.well-known/oauth-authorization-server": res => {
        res.writeHead(502)
        res.end()
      },
    })
    const { failures } = await checkOnce(dir, { logFile })
    expect(failures.join()).toContain("AS metadata via console")
  })

  it.each([
    ["/", "console", false],
    ["/.well-known/oauth-authorization-server", "AS metadata via console", true],
  ])("stops at the deadline when %s stops answering", async (route, expected, sendHeaders) => {
    let finished = false
    let resourceRequested = false
    await startConsole({
      [route]: res => {
        if (sendHeaders) {
          res.writeHead(200, { "content-type": "application/json" })
          res.write('{"issuer":')
        }
        const guard = setTimeout(() => {
          finished = true
          res.destroy()
        }, 50)
        res.on("close", () => clearTimeout(guard))
      },
      "/.well-known/oauth-protected-resource": res => {
        resourceRequested = true
        res.end("{}")
      },
    })
    const { failures } = await waitForAcceptance(dir, {
      logFile,
      timeoutMs: 25,
      intervalMs: 10,
      log: () => {},
    })
    expect(failures.join()).toContain(expected)
    expect(finished).toBe(false)
    expect(resourceRequested).toBe(false)
  })

  it("rejects an install whose owner credential failed to load", async () => {
    await startConsole()
    writeFileSync(
      logFile,
      "[INFO] Owner credential: load_or_create exit duration_ms=12 ok=false\n"
    )
    const { failures } = await checkOnce(dir, { logFile })
    expect(failures.join()).toContain("owner credential as ready")
  })

  it("keeps polling when the console port file is missing or incomplete", () => {
    const portFile = path.join(dir, CONSOLE_PORT_FILE)
    const validPort = 43210
    rmSync(portFile, { force: true })
    expect(readConsolePort(dir)).toBeNull()
    for (const content of ["{\"port\":", "null", "{}", "{\"port\":0}"]) {
      writeFileSync(portFile, content)
      expect(readConsolePort(dir)).toBeNull()
    }
    writeFileSync(portFile, JSON.stringify({ port: validPort }))
    expect(readConsolePort(dir)).toBe(validPort)
  })

  it("keeps unrelated port metadata I/O errors", () => {
    const portFile = path.join(dir, CONSOLE_PORT_FILE)
    rmSync(portFile, { force: true })
    mkdirSync(portFile)
    expect(() => readConsolePort(dir)).toThrow(/EISDIR/)
  })

  it("reads the port and marker from the desktop's real unified/ layout", async () => {
    // Literal paths from src-tauri (unified.rs:1043-1047, owner_credential.rs:293-299),
    // not the module's constants, so a wrong constant fails here.
    await startConsole()
    writeFileSync(
      path.join(dir, "unified", "owner-password-owner-set.json"),
      "{}"
    )
    const { failures, evidence } = await checkOnce(dir, { logFile })
    expect(evidence.consolePort).toBe(server.address().port)
    expect(failures.join()).toContain("owner-password-owner-set.json exists")
  })

  it("ignores a console port file at the app-data root", async () => {
    server = await fakeConsole()
    writeFileSync(
      path.join(dir, "console-port.json"),
      JSON.stringify({ port: server.address().port })
    )
    const { failures } = await checkOnce(dir, { logFile })
    expect(failures.join()).toContain("console-port.json missing or invalid")
  })

  it("rejects an install whose console never wrote its port", async () => {
    const { failures } = await checkOnce(dir, { logFile })
    expect(failures.join()).toContain(CONSOLE_PORT_FILE)
  })
})
