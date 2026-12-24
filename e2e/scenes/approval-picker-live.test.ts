// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"
import { expect } from "@playwright/test"
import { chromium, type Page } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { pageChecks } from "./checks.ts"
import { importantViewScenes } from "./scenes/important-views.ts"
import { seedScene, signIn } from "./seed.ts"
import { fillPath, findChromium, SIZES } from "./shoot.ts"
import { consoleBuildId, releasePorts, repoRoot, startStack } from "./stack.ts"

const durationChoices = ["24 hours", "90 days", "1 year", "Until I remove it", "Pick a date"]

async function checkPicker(page: Page) {
  await expect(page.locator("[data-approval-duration-choice]").first()).toBeVisible()
  const { controlBorders, findings } = await page.evaluate(pageChecks, {
    phone: true,
    inspectControlBorders: "[data-approval-duration-choice]",
  })
  assert.ok(controlBorders)
  const { buttons, minimumContrast } = controlBorders
  assert.deepEqual(buttons.map(button => button.name), durationChoices)
  for (const { name, width, alpha, contrast } of buttons) {
    assert.ok(width > 0, `"${name}" must draw a border (width ${width}px)`)
    assert.ok(alpha > 0, `"${name}" must have a non-transparent border`)
    assert.ok(contrast >= minimumContrast, `"${name}" border contrast ${contrast.toFixed(2)}:1, needs ${minimumContrast}:1`)
  }
  assert.deepEqual(findings.filter(finding => finding.rule === "cut-off" && finding.detail.includes("34 data sources")), [])
}

async function checkHostedControls(page: Page) {
  await checkPicker(page)
  const find = page.locator("[data-approval-search]")
  const allow = page.locator('[data-approval-action="allow"]')
  await expect(find).toBeVisible()
  await expect(allow).toBeDisabled()
  const { controlBorders } = await page.evaluate(pageChecks, {
    phone: true,
    inspectControlBorders: '[data-approval-search], [data-approval-action="allow"]',
  })
  assert.ok(controlBorders)
  const [search, disabled] = controlBorders.buttons
  assert.ok(search && disabled)
  assert.ok(search.contrast >= 3, `search border has ${search.contrast.toFixed(2)}:1 contrast`)
  assert.ok(disabled.contrast >= 3, `disabled Allow border has ${disabled.contrast.toFixed(2)}:1 contrast`)
  assert.ok(disabled.textContrast >= 3, `disabled Allow text has ${disabled.textContrast.toFixed(2)}:1 contrast`)
  await page.locator("input[data-hosted-mcp-source-checkbox]:enabled").first().check()
  await page.getByRole("checkbox", { name: "This is what I want to share." }).check()
  await expect(allow).toBeEnabled()
  const active = await page.evaluate(pageChecks, {
    phone: true,
    inspectControlBorders: '[data-approval-action="allow"]',
  })
  const enabled = active.controlBorders?.buttons[0]
  assert.ok(enabled)
  assert.ok(disabled.fillLuminance < enabled.fillLuminance, "disabled Allow has a dimmer fill")
}

test("the large-account picker shows the whole title and visible duration borders on a phone", {
  skip: !consoleBuildId(repoRoot) && "no console build",
  timeout: 180_000,
}, async () => {
  const scene = importantViewScenes.find(({ id }) => id === "approval-picker-large")
  assert.ok(scene)
  const browser = await chromium.launch({ executablePath: findChromium() })
  try {
    const exitCode = await runOwnedHarness(async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
      const stack = await startStack({ launch, root, signal })
      const owner = await browser.newContext({ viewport: SIZES.phone, colorScheme: "dark", hasTouch: true, locale: "en-US" })
      try {
        await owner.addInitScript("globalThis.__name = globalThis.__name || ((f) => f)")
        await signIn(owner, stack)
        const seeded = await seedScene(scene, stack, owner)
        const page = await owner.newPage()
        await page.goto(stack.baseUrl + fillPath(scene.pages[0]!.path, seeded), { waitUntil: "networkidle" })
        await expect(page.getByRole("heading", { name: /34 data sources/ })).toBeVisible()
        await checkPicker(page)

        const shortest = page.getByRole("button", { name: "24 hours", exact: true })
        await shortest.click()
        await expect(shortest).toHaveAttribute("aria-pressed", "true")
        const duration = page.getByRole("region", { name: "For how long" })
        const cutoff = duration.getByText(/^If you allow now, access ends /)
        await expect(cutoff).toBeVisible()
        await expect(cutoff).toHaveText(/^If you allow now, access ends [A-Z][a-z]{2}\u00a0\d{1,2},\u00a0\d{1,2}:\d{2}\u00a0(?:AM|PM)\.$/u)
        await checkPicker(page)

        // Use the same saved scene's authorize handoff, then ask the reference server to draw it.
        const authorize = await owner.request.get(stack.baseUrl + fillPath(scene.pages[0]!.path, seeded), { maxRedirects: 0 })
        const challenge = new URL(authorize.headers().location ?? "", stack.baseUrl).searchParams.get("challenge")
        assert.ok(challenge)
        await page.goto(`${stack.baseUrl}/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}`)
        await expect(page.locator("[data-hosted-mcp-picker-enhanced]")).toBeAttached()
        await checkHostedControls(page)
      } finally {
        await owner.close()
        for (const proxy of stack.proxies) {
          await new Promise<void>(resolve => proxy.server.close(() => resolve()))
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
