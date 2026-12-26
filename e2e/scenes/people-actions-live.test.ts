// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"
import { expect } from "@playwright/test"
import { chromium } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { scenes } from "./scenes/index.ts"
import { seedScene, signIn } from "./seed.ts"
import { findChromium } from "./shoot.ts"
import { consoleBuildId, releasePorts, repoRoot, startStack } from "./stack.ts"

// Risk: after a dialog that names one person, a different person is shown changed (sweep row 7), and on a phone the
// dated sentence of a person being removed is squeezed into a narrow column beside Bring back (row 12).
// Oracle: the real People page on a real server, at a phone's width, pressing the same buttons a person presses.
test("the person a dialog names is the one paused and then removed, and Bring back sits under the dated sentence on a phone", {
  skip: !consoleBuildId(repoRoot) && "no console build",
  timeout: 120_000,
}, async () => {
  const scene = scenes.find(({ id }) => id === "remove-person")
  assert.ok(scene)
  const browser = await chromium.launch({ executablePath: findChromium() })
  try {
    const exitCode = await runOwnedHarness(async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
      const stack = await startStack({ launch, root, signal })
      const owner = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })
      try {
        await signIn(owner, stack)
        const seeded = await seedScene(scene, stack, owner)
        await signIn(owner, stack, seeded.adminSignInName)
        const page = await owner.newPage()
        await page.goto(`${stack.baseUrl}/settings/people`, { waitUntil: "networkidle" })
        const row = (name: string) => page.locator("li", { hasText: name })

        // Pause: the question names Maya; the one paused is Maya, and Jo is untouched.
        await page.getByRole("button", { name: "More actions for Maya Rivera" }).click()
        await page.getByRole("menuitem", { name: "Pause", exact: true }).click()
        await expect(page.getByRole("dialog")).toContainText("Pause Maya Rivera?")
        await page.getByRole("button", { name: "Pause Maya Rivera", exact: true }).click()
        await expect(row("Maya Rivera")).toContainText("Paused")
        await expect(row("Jo Park")).not.toContainText("Paused")

        // Remove: the question names Maya; the one being removed is Maya, and Jo is untouched.
        await page.getByRole("button", { name: "More actions for Maya Rivera" }).click()
        await page.getByRole("menuitem", { name: "Remove", exact: true }).click()
        await expect(page.getByRole("dialog")).toContainText("Remove Maya Rivera?")
        await page.getByRole("button", { name: "Remove Maya Rivera", exact: true }).click()
        await expect(row("Maya Rivera")).toContainText("Being removed")
        await expect(row("Jo Park")).not.toContainText("Being removed")
        await expect(row("Jo Park")).not.toContainText("Paused")

        // On a phone Bring back goes under the sentence that gives the date, not beside it.
        const sentence = await row("Maya Rivera").getByText(/Their data here is deleted on/).boundingBox()
        const button = await row("Maya Rivera").getByRole("button", { name: "Bring back", exact: true }).boundingBox()
        assert.ok(sentence && button, "the sentence and Bring back are both on the page")
        assert.ok(button.y >= sentence.y + sentence.height - 1, `Bring back (top ${button.y}) is under the sentence (bottom ${sentence.y + sentence.height})`)
        assert.ok(sentence.width > 390 / 2, `the sentence has the width of the row, not a narrow column (${sentence.width}px)`)
      } finally {
        await owner.close()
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
