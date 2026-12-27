// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reading facts must not change the world: two reads in a row, with nothing done in
 * between, give the same facts. Starts one real world (server and console build), so it
 * is skipped when the console is not built.
 */

import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { chromium } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { scenes } from "./scenes/index.ts"
import { seedScene, signIn } from "./seed.ts"
import { findChromium } from "./shoot.ts"
import { consoleBuildId, releasePorts, repoRoot, startStack } from "./stack.ts"
import { worldFacts } from "./world/facts.ts"

process.env.TEST_TMPDIR ??= join(homedir(), ".tmp/dc-scenes-scratch")
mkdirSync(process.env.TEST_TMPDIR, { recursive: true })

test("two reads of facts in a row are identical", { skip: !consoleBuildId(repoRoot) && "no console build", timeout: 300_000 }, async () => {
  const scene = scenes.find(item => item.id === "updates-ready-same-name")!
  const browser = await chromium.launch({ executablePath: findChromium() })
  try {
    await runOwnedHarness(
      async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
        const stack = await startStack({ launch, root, signal })
        try {
          const owner = await browser.newContext()
          await signIn(owner, stack)
          const seeded = await seedScene(scene, stack, owner)
          // The search index prepares and finishes by itself after the data came in, and the facts say so: it has settled when
          // two reads in a row say the same about it and nothing is being built.
          const read = () => worldFacts(stack, owner.request, seeded.connections)
          const settled = (a: typeof first, b: typeof first) =>
            JSON.stringify(a.storage) === JSON.stringify(b.storage) && !JSON.stringify(b.storage).includes("building")
          let first = await read()
          let second = await read()
          for (const end = Date.now() + 30_000; !settled(first, second) && Date.now() < end; ) {
            await new Promise(done => setTimeout(done, 250))
            first = second
            second = await read()
          }
          type ComparableFacts = Omit<typeof first, "sceneTime"> & { sceneTime?: typeof first.sceneTime }
          const one: ComparableFacts = { ...first }
          const two: ComparableFacts = { ...second }
          delete one.sceneTime
          delete two.sceneTime
          assert.deepEqual(two, one)
          // The facts read what the steps made: two Steam sources, Steam installed at 1.0.0.
          assert.ok(Array.isArray(one.sources) && one.sources.length === 2)
          const steam = Array.isArray(one.connectors) ? one.connectors.find(item => item.connector === "steam") : undefined
          assert.deepEqual((steam?.installed as { version: string }).version, "1.0.0")
          assert.deepEqual(steam?.connectionRowsByStatus, { active: 2 })
          await owner.close()
        } finally {
          for (const proxy of stack.proxies) await new Promise(done => (proxy as { server: { close: (cb: () => void) => void } }).server.close(() => done(null)))
          releasePorts(stack.ports)
        }
        return 0
      },
      { timeoutMs: 240_000 }
    )
  } finally {
    await browser.close()
  }
})
