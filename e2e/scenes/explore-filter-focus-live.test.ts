// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"
import { expect } from "@playwright/test"
import { chromium } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { defineScene } from "./scene-types.ts"
import { steam, steamRun } from "./scenes/kit.ts"
import { seedScene, signIn } from "./seed.ts"
import { findChromium } from "./shoot.ts"
import { consoleBuildId, releasePorts, repoRoot, startStack } from "./stack.ts"

test("Explore keeps keyboard focus in the phone filter dialog and returns it on close", {
  skip: !consoleBuildId(repoRoot) && "no console build",
  timeout: 300_000,
}, async () => {
  const scene = defineScene({
    id: "explore-filter-focus",
    title: "Explore data source filters",
    steps: [steam("a", steamRun(2))],
    pages: [],
  })
  const browser = await chromium.launch({ executablePath: findChromium() })
  try {
    const exitCode = await runOwnedHarness(
      async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
        const stack = await startStack({ launch, root, signal })
        const owner = await browser.newContext({ viewport: { width: 390, height: 844 } })
        try {
          await signIn(owner, stack)
          await seedScene(scene, stack, owner)
          const page = await owner.newPage()
          await page.goto(`${stack.baseUrl}/explore`, { waitUntil: "networkidle" })
          const trigger = page.getByRole("button", { name: "Data sources", exact: true })
          await trigger.focus()
          await trigger.press("Enter")
          const dialog = page.getByRole("dialog", { name: "Data sources" })
          await expect(dialog).toBeVisible()
          await expect(dialog).toHaveAttribute("aria-modal", "true")
          await expect.poll(() => dialog.evaluate(element => element.contains(document.activeElement))).toBe(true)
          const firstFilter = dialog.getByRole("button", { name: /^Steam/ }).first()
          const close = dialog.getByRole("button", { name: /Close filters/ })
          await close.focus()
          await page.keyboard.press("Tab")
          await expect(firstFilter).toBeFocused()
          await page.keyboard.press("Shift+Tab")
          await expect(close).toBeFocused()
          await page.keyboard.press("Escape")
          await expect(dialog).toBeHidden()
          await expect(trigger).toBeFocused()

          await trigger.press("Enter")
          await close.click()
          await expect(dialog).toBeHidden()
          await expect(trigger).toBeFocused()

          await page.setViewportSize({ width: 1280, height: 900 })
          await expect(page.getByRole("button", { name: /^Steam/ }).first()).toBeVisible()
          // The list is on the page at this width, so nothing has to open it.
          await expect(trigger).toBeHidden()
          await expect(dialog).toBeHidden()
        } finally {
          await owner.close()
          for (const proxy of stack.proxies) {
            await new Promise<void>(resolve => proxy.server.close(() => resolve()))
          }
          releasePorts(stack.ports)
        }
        return 0
      },
      { timeoutMs: 240_000 }
    )
    assert.equal(exitCode, 0)
  } finally {
    await browser.close()
  }
})
