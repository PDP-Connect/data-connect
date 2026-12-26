// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { expect } from "@playwright/test"
import { chromium } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { scenes } from "./scenes/index.ts"
import { publicOriginHeaders, simulatePublicPostOrigin } from "./public-origin.ts"
import { seedScene, signIn } from "./seed.ts"
import { findChromium } from "./shoot.ts"
import { consoleBuildId, releasePorts, repoRoot, startStack } from "./stack.ts"

test("an approved request renders its outcome with no server error", {
  skip: !consoleBuildId(repoRoot) && "no console build",
  timeout: 90_000,
}, async () => {
  const scene = scenes.find(({ id }) => id === "assistant-outcome-approved")
  assert.ok(scene)
  const browser = await chromium.launch({ executablePath: findChromium() })
  try {
    const exitCode = await runOwnedHarness(async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
      const stack = await startStack({ launch, root, signal })
      // Seed over the stack's own plain HTTP, as the scene shooter does; only the rendered page
      // carries the simulated public proxy's headers, so its HTTPS-only cookies never meet plain HTTP.
      const seeder = await browser.newContext()
      let owner: Awaited<ReturnType<typeof browser.newContext>> | undefined
      try {
        await signIn(seeder, stack)
        const seeded = await seedScene(scene, stack, seeder)
        owner = await browser.newContext({ extraHTTPHeaders: publicOriginHeaders(scene.publicOrigin), storageState: await seeder.storageState() })
        await simulatePublicPostOrigin(owner, stack.baseUrl, scene.publicOrigin)
        const page = await owner.newPage()
        const failed: string[] = []
        page.on("response", response => {
          if (response.status() >= 500) failed.push(`${response.request().method()} ${new URL(response.url()).pathname}: ${response.status()}`)
        })
        const path = `/connect-an-app?app=chatgpt&request=${seeded.approvals.r}`
        await page.goto(stack.baseUrl + path, { waitUntil: "networkidle" })
        await expect(page.getByRole("link", { name: "See what it wants to read" })).toBeVisible()
        await seeded.approveRequest("r")
        await expect(page.getByRole("heading", { name: "This app can read your data now" })).toBeVisible()
        assert.deepEqual(failed, [])
      } finally {
        await owner?.unrouteAll({ behavior: "wait" })
        await owner?.close()
        await seeder.close()
        for (const proxy of stack.proxies) {
          // An open connection would keep `close` waiting for ever.
          await new Promise<void>(resolve => {
            proxy.server.close(() => resolve())
            proxy.server.closeAllConnections()
          })
        }
        releasePorts(stack.ports)
      }
      return 0
    })
    assert.equal(exitCode, 0)
  } finally {
    await browser.close()
  }
})
