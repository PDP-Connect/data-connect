// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Facts must not come from the console code they are used to judge. This walks
 * the static import graph of world/facts.ts (relative imports, followed file by
 * file) and fails if any path leads into apps/console. The walker is checked on
 * a module known to import console code (observe.ts), so a broken walker cannot
 * pass by finding nothing.
 */

import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, "../..")
const CONSOLE = join(repo, "apps/console")
const IMPORT = /(?:^|\n)\s*(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|(?:^|\n)\s*import\s*["']([^"']+)["']/g

/** Every file reachable from `entry` by relative imports; the first path into apps/console, if any. */
function walk(entry: string): { files: Set<string>; intoConsole: string[] | null } {
  const files = new Set<string>()
  const parent = new Map<string, string>()
  const queue = [entry]
  while (queue.length) {
    const file = queue.shift()!
    if (files.has(file)) continue
    files.add(file)
    if (file.startsWith(CONSOLE)) {
      const path = [file]
      for (let at = parent.get(file); at; at = parent.get(at)) path.unshift(at)
      return { files, intoConsole: path.map(item => relative(repo, item)) }
    }
    const text = readFileSync(file, "utf8")
    for (const match of text.matchAll(IMPORT)) {
      const spec = match[1] ?? match[2] ?? match[3]
      if (!spec?.startsWith(".")) continue
      const target = resolve(dirname(file), spec)
      const found = [target, `${target}.ts`, `${target}.tsx`, join(target, "index.ts")].find(candidate => existsSync(candidate) && !candidate.endsWith("/"))
      if (found && !parent.has(found) && found !== entry) parent.set(found, file)
      if (found) queue.push(found)
    }
  }
  return { files, intoConsole: null }
}

test("the walker finds a path into apps/console when there is one", () => {
  const result = walk(join(here, "observe.ts"))
  assert.ok(result.intoConsole, "observe.ts imports the console's types; the walker must see it")
})

test("facts reach no console code", () => {
  const result = walk(join(here, "world/facts.ts"))
  assert.equal(result.intoConsole, null, `facts import console code by: ${result.intoConsole?.join(" -> ")}`)
  // It does read the server's database and the world's own modules.
  assert.ok([...result.files].some(file => file.endsWith("world/registry.ts")))
  assert.ok(result.files.size >= 5)
})

test("unreadable stored data is an unknown fact, never an empty one", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs")
  const { homedir } = await import("node:os")
  const { worldFacts } = await import("./world/facts.ts")
  const dir = mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-facts-"))
  try {
    const db = new DatabaseSync(join(dir, "scene.sqlite"))
    db.exec("CREATE TABLE connector_installs (connector_id TEXT, record_json TEXT, updated_at TEXT)")
    db.exec("INSERT INTO connector_installs VALUES ('steam', '{not json', 'x')")
    db.exec("CREATE TABLE connector_instances (connector_instance_id TEXT, connector_id TEXT, display_name TEXT, status TEXT)")
    db.exec("INSERT INTO connector_instances VALUES ('cin_1', 'steam', 'Steam', 'active')")
    db.exec("CREATE TABLE grants (grant_id TEXT, client_id TEXT, status TEXT, grant_json TEXT, issued_at TEXT)")
    db.exec("INSERT INTO grants VALUES ('g1', 'c1', 'active', 'broken', 'x')")
    db.exec("CREATE TABLE oauth_clients (client_id TEXT, metadata_json TEXT)")
    db.exec("CREATE TABLE tokens (revoked INTEGER, expires_at TEXT)")
    db.exec("INSERT INTO tokens VALUES (0, 'not a time')")
    db.close()
    mkdirSync(join(dir, "world"))
    writeFileSync(join(dir, "clock.json"), JSON.stringify({ offsetMs: 0 }))
    const down = { get: async () => ({ ok: () => false, status: () => 503, text: async () => "down" }) }
    const facts = await worldFacts({ asUrl: "http://127.0.0.1:9", clockFile: join(dir, "clock.json"), codeRoot: repo, dataDir: dir, dbPath: join(dir, "scene.sqlite"), worldDir: join(dir, "world") }, down as never)
    const steam = Array.isArray(facts.connectors) ? facts.connectors.find(item => item.connector === "steam") : undefined
    assert.ok(steam && typeof steam.installed === "object" && steam.installed !== null && "unknown" in steam.installed, "a malformed install record is unknown, not 'not installed'")
    const grant = Array.isArray(facts.apps) ? facts.apps[0]?.grants[0] : undefined
    assert.ok(grant && "unknown" in (grant.sources as object), "a malformed grant's sources are unknown, not none")
    assert.ok("unknown" in (facts.tokens as object), "an unreadable expiry makes the token count unknown")
    assert.ok("unknown" in (facts.password.serverAnswer as object), "a failed owner read is unknown")
    assert.ok("unknown" in (facts.devices.collectors as object), "a missing table is unknown, not zero collectors")
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})
