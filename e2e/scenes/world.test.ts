// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The world's parts on their own: dials, connector kinds, and the registry stand-in
 * driven by the server's real install service (the same seam the scene server uses),
 * so the stand-in's failures are classified by the product's own code, not by this test.
 */

import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { bootEnvironment, DEFAULT_DIALS, DialError, parseDial, readDials, withDials, writeDials } from "./world/dials.ts"
import { readCalls } from "./world/call-log.ts"
import { connectorKind, kindId, kindsOf } from "./world/kinds.ts"
import { artifactDigest, createWorldRegistry, publish, readShippedManifests } from "./world/registry.ts"
import { applyAutostartCommands, startDesktopService } from "./world/desktop-service.ts"
import { olderVersion, oneOfEachKind } from "./world/worlds.ts"

const repo = resolve(import.meta.dirname, "../..")
const scratch = () => mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-world-"))

test("dials: typed values, unknown names and values refused, file round trip", () => {
  assert.deepEqual(parseDial("catalogue=down"), ["catalogue", "down"])
  assert.throws(() => parseDial("catalogue=sideways"), DialError)
  assert.throws(() => parseDial("weather=ok"), DialError)
  assert.throws(() => parseDial("catalogue"), DialError)
  const dials = withDials(DEFAULT_DIALS, ["catalogue=down", "search=off"])
  assert.equal(dials.catalogue, "down")
  assert.equal(dials.provider, "ok")
  const dir = scratch()
  try {
    assert.deepEqual(readDials(dir), DEFAULT_DIALS)
    writeDials(dir, dials)
    assert.deepEqual(readDials(dir), dials)
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("dials: boot dials become the server's own environment", () => {
  assert.equal(bootEnvironment(DEFAULT_DIALS, "/w").PDPP_SEMANTIC_EMBEDDING_BACKEND, "stub")
  const missing = bootEnvironment(withDials(DEFAULT_DIALS, ["search=model-missing"]), "/w")
  assert.equal(missing.PDPP_SEMANTIC_EMBEDDING_BACKEND, "local")
  assert.equal(missing.PDPP_EMBEDDING_DOWNLOAD_ALLOWED, "0")
  assert.equal(bootEnvironment(withDials(DEFAULT_DIALS, ["password=desktop"]), "/w").PDPP_OWNER_PASSWORD_SOURCE, "desktop_generated")
})

test("desktop service stand-in: reports launch at login off, then answers a change command", () => {
  assert.equal(DEFAULT_DIALS.desktopService, "absent")
  assert.deepEqual(parseDial("desktopService=present"), ["desktopService", "present"])
  const dir = scratch()
  try {
    const dataDir = join(dir, "data")
    const worldDir = join(dataDir, "world")
    const stop = startDesktopService(dataDir, worldDir)
    try {
      const state = JSON.parse(readFileSync(join(dataDir, "autostart-state.json"), "utf8"))
      assert.equal(state.enabled, false)
      assert.equal(state.error, null)
      // The command the server writes when the owner turns launch at login on.
      const command = { commandId: "ast_practicecommand00001", kind: "set_autostart_enabled", desiredEnabled: true, createdAt: "2026-01-01T00:00:00.000Z" }
      writeFileSync(join(dataDir, "autostart-commands", `${command.commandId}.json`), JSON.stringify(command))
      assert.equal(applyAutostartCommands(dataDir, worldDir), 1)
      assert.equal(JSON.parse(readFileSync(join(dataDir, "autostart-state.json"), "utf8")).enabled, true)
      const result = JSON.parse(readFileSync(join(dataDir, "autostart-results", `${command.commandId}.json`), "utf8"))
      assert.equal(result.status, "succeeded")
      assert.equal(result.enabled, true)
      // Answered once: a second pass changes nothing.
      assert.equal(applyAutostartCommands(dataDir, worldDir), 0)
    } finally {
      stop()
    }
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("kinds come from manifest fields, not names; every shipped connector has exactly one", () => {
  const manifests = readShippedManifests(repo)
  assert.ok(manifests.size >= 60)
  const kinds = kindsOf(manifests)
  const listed = kinds.flatMap(kind => kind.connectors)
  assert.equal(listed.length, manifests.size)
  assert.equal(new Set(listed).size, manifests.size)
  // Renaming a connector does not change its kind.
  const steam = manifests.get("steam")!
  assert.equal(kindId(connectorKind({ ...steam, connector_id: "x", connector_key: "x", display_name: "X" })), kindId(connectorKind(steam)))
  // A shared sign-in app is read from the manifest.
  assert.equal(connectorKind({ ...steam, capabilities: { ...steam.capabilities, auth: { provider_identity_group: "g" } } }).signInApp, "shared")
})

test("one-of-each-kind has one source per kind, each a version behind", () => {
  const manifests = readShippedManifests(repo)
  const scene = oneOfEachKind(repo)
  const kinds = kindsOf(manifests)
  const connects = scene.steps.filter(step => "connect" in step)
  assert.equal(connects.length, kinds.length + 1)
  const catalog = scene.steps.find(step => "catalog" in step) as { catalog: { connector: string; installed: string; available: string }[] }
  const behind = catalog.catalog.filter(entry => entry.installed !== entry.available)
  assert.equal(behind.length, kinds.length)
  assert.equal(olderVersion("0.2.28"), "0.2.27")
  assert.equal(olderVersion("1.0.0"), "0.99.99")
})

/** The server's install service with only its registry calls answered by the world. */
async function installService(worldDir: string, dataDir: string) {
  const install = await import(join(repo, "reference-implementation/server/connector-install/index.ts"))
  const registered: string[] = []
  const registry = createWorldRegistry(worldDir, repo, key => `// ${key}\n`)
  const service = install.createConnectorInstallService({
    catalogTtlMs: 0,
    catalogFallbackWaitMs: 50,
    catalogRetryQuietMs: 0,
    dataDir,
    registerManifest: async (manifest: Record<string, unknown>) => void registered.push(`${manifest.connector_key}@${manifest.version}`),
    store: install.createFileConnectorInstallStore(dataDir),
    ...registry,
  })
  return { isRegistryUnreachable: install.isRegistryUnreachable as (error: unknown) => boolean, registered, service }
}

test("registry stand-in: the real install service installs, updates, and fails per dial", async () => {
  const dir = scratch()
  const worldDir = join(dir, "world")
  try {
    publish(worldDir, { steam: { versions: ["0.1.25", "0.1.26"] } })
    const { isRegistryUnreachable, registered, service } = await installService(worldDir, join(dir, "data"))
    const older = await service.install("steam", artifactDigest("steam", "0.1.25"))
    assert.equal(older.version, "0.1.25")
    assert.ok(existsSync(join(older.root, "profile/collection-profile.json")))
    assert.equal(JSON.parse(readFileSync(join(older.root, "profile/collection-profile.json"), "utf8")).version, "0.1.25")
    assert.deepEqual((await service.status()).map((record: { version: string }) => record.version), ["0.1.25"])

    const updated = await service.update("steam")
    assert.equal(updated.version, "0.1.26")
    assert.deepEqual(registered, ["steam@0.1.25", "steam@0.1.26"])

    // Registry down: the kept catalogue is still served, but a package change is refused as unreachable.
    writeDials(worldDir, withDials(DEFAULT_DIALS, ["catalogue=down"]))
    const view = await service.catalogView()
    assert.equal(view.fresh, false)
    await assert.rejects(service.update("steam"), (error: unknown) => isRegistryUnreachable(error))

    // A refused (tampered) catalogue is not "unreachable": it is a verification failure.
    writeDials(worldDir, withDials(DEFAULT_DIALS, ["catalogue=refuses"]))
    await assert.rejects(service.catalogView(), (error: unknown) => !isRegistryUnreachable(error) && /invalid digest/.test(String(error)))

    // The catalogue answers but the download does not.
    writeDials(worldDir, withDials(DEFAULT_DIALS, ["catalogue=install-fails"]))
    publish(worldDir, { steam: { versions: ["0.1.25", "0.1.26", "0.1.27"] } })
    await assert.rejects(service.update("steam"), (error: unknown) => isRegistryUnreachable(error))
    assert.equal((await service.status())[0].version, "0.1.26")

    const calls = readCalls(worldDir)
    assert.ok(calls.some(call => call.dial === "down" && call.operation === "catalog" && /OciRegistryError/.test(call.answer)))
    assert.ok(calls.some(call => call.dial === "install-fails" && call.operation === "download-artifact"))
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("browser=down ends a connection that is already open (a browser lost mid sign-in)", async () => {
  const { startFakeCdp } = await import("./fake-cdp.ts")
  const { WebSocket } = await import("ws")
  const { takePorts, releasePorts } = await import("./stack.ts")
  const dir = scratch()
  const [port] = await takePorts(1)
  const fake = await startFakeCdp(port!, dir)
  try {
    const socket = new WebSocket(fake.wsUrl)
    await new Promise((done, fail) => {
      socket.once("open", done)
      socket.once("error", fail)
    })
    const closed = new Promise(done => socket.once("close", done))
    writeDials(dir, withDials(DEFAULT_DIALS, ["browser=down"]))
    const result = await Promise.race([closed.then(() => "closed"), new Promise(done => setTimeout(() => done("still open"), 3000))])
    assert.equal(result, "closed")
    assert.ok(readCalls(dir).some(call => call.dependency === "browser" && call.operation === "drop-open"))
  } finally {
    await new Promise(done => fake.server.close(() => done(null)))
    releasePorts([port!])
    rmSync(dir, { force: true, recursive: true })
  }
})

test("the fault gate refuses an empty table, a table made from fewer pages, and a lone variant", async () => {
  const { faultGate, FAULTS_FILE } = await import("./gates.ts")
  const { mkdirSync } = await import("node:fs")
  const root = scratch()
  try {
    const scenes = [{ id: "s", pages: [{ expect: "x", path: "/a" }, { expect: "x", path: "/b" }], steps: [], title: "s" }]
    mkdirSync(join(root, FAULTS_FILE, ".."), { recursive: true })
    const write = (table: unknown) => writeFileSync(join(root, FAULTS_FILE), JSON.stringify(table))
    write({ generatedAt: "t", inventory: [{ pages: ["/a", "/b"], scene: "s" }], variants: [] })
    assert.ok(faultGate(root, scenes).problems.some(problem => /no variants/.test(problem)))
    write({ generatedAt: "t", inventory: [{ pages: ["/a"], scene: "s" }], variants: [{ dependency: "catalogue", dial: "down", id: "v", page: "/a", scene: "s" }] })
    const problems = faultGate(root, scenes).problems
    assert.ok(problems.some(problem => /not in the table's inventory/.test(problem)), problems.join("; "))
    assert.ok(problems.some(problem => /no catalogue=slow pair/.test(problem)), problems.join("; "))
    write({ generatedAt: "t", inventory: [{ pages: ["/a", "/b"], scene: "s" }], variants: [{ dependency: "catalogue", dial: "down", id: "v1", page: "/a", scene: "s" }, { dependency: "catalogue", dial: "slow", id: "v2", page: "/a", scene: "s" }] })
    assert.deepEqual(faultGate(root, scenes).problems, [])
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})
