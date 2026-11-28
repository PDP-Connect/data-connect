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
  assert.ok([...result.files].some(file => file.endsWith("world/owner-api.ts")))
  assert.ok(result.files.size >= 5)
})
