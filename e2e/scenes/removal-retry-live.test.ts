// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"
import { test } from "node:test"
import { expect } from "@playwright/test"
import { chromium, type Locator, type Page } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { scenes } from "./scenes/index.ts"
import { seedScene, signIn } from "./seed.ts"
import { findChromium } from "./shoot.ts"
import { consoleBuildId, releasePorts, repoRoot, startStack } from "./stack.ts"

const captureDir = process.env.REMOVAL_RETRY_PICTURES
const desktop = process.env.REMOVAL_RETRY_PROFILE === "desktop-light"

async function capture(page: Page, focus: Locator, name: string) {
  if (!captureDir) return
  await focus.scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(captureDir, `${name}.png`) })
  await page.screenshot({ path: join(captureDir, `${name}-full.png`), fullPage: true })
}

function observeRemoval(proxy: Awaited<ReturnType<typeof startStack>>["proxies"][number]) {
  const [forward] = proxy.server.listeners("request")
  if (!forward) throw new Error("Removal test needs a forwarding proxy")
  proxy.server.removeListener("request", forward)
  const reads: string[] = []
  const writes: string[] = []
  let timeOut = true
  function observe(req: IncomingMessage, res: ServerResponse) {
    const path = new URL(req.url ?? "/", "http://localhost")
    const connection = path.searchParams.get("connection")
    const summary = req.method === "GET" && path.pathname === "/_ref/connectors" && path.searchParams.get("sources_visibility") === "1" && connection
    if (summary) reads.push(connection)
    proxy.delayMs = summary && timeOut ? 8_000 : 0
    if ((req.method === "POST" || req.method === "DELETE") && path.pathname.startsWith("/_ref/connections/")) {
      writes.push(`${req.method} ${path.pathname}`)
    }
    forward(req, res)
  }
  proxy.server.on("request", observe)
  return { reads, writes, recover() { timeOut = false; proxy.delayMs = 0 } }
}

for (const mode of ["keep", "erase"] as const) {
  test(`${mode} retries the same source removal after its summary times out`, {
    skip: !consoleBuildId(repoRoot) && "no console build",
    timeout: 90_000,
  }, async () => {
    const scene = scenes.find(({ id }) => id === "source-remove-confirm")
    assert.ok(scene)
    const browser = await chromium.launch({ executablePath: findChromium() })
    try {
      const exitCode = await runOwnedHarness(async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
        const stack = await startStack({ launch, root, signal })
        const owner = await browser.newContext(desktop
          ? { viewport: { width: 1440, height: 900 }, colorScheme: "light" }
          : { viewport: { width: 390, height: 844 }, colorScheme: "dark", deviceScaleFactor: 2 })
        try {
          await signIn(owner, stack)
          await seedScene(scene, stack, owner)
          const page = await owner.newPage()
          await page.goto(`${stack.baseUrl}/data-sources`, { waitUntil: "networkidle" })
          const nameInput = page.getByRole("textbox", { name: "Type the data source name to confirm deletion" })
          const confirmation = page.getByRole("radio", { name: mode === "keep" ? /Keep its saved records/ : /Also delete its saved records/ })
          const submit = page.getByRole("button", { name: mode === "keep" ? "Remove and keep records" : "Remove and delete records", exact: true })
          // The list's "Remove…" opens the removal section of the source's own page, where both choices are.
          if (mode === "keep") {
            await page.getByRole("button", { name: /^More actions for Steam/ }).first().click()
            await page.getByRole("menuitem", { name: "Remove…" }).click()
          } else {
            await page.getByRole("link", { name: /^Steam(?: |$)/ }).first().click()
          }
          await page.getByRole("button", { name: /^Remove Steam/ }).first().click()
          await confirmation.check()
          if (mode === "erase") {
            await nameInput.fill("Not Steam")
            await expect(submit).toBeDisabled()
            await nameInput.fill("Steam")
          }
          const start = new URL(page.url()).pathname
          const trace = observeRemoval(stack.proxies[0]!)
          await submit.click()
          const error = page.getByRole("alert").filter({ hasText: /Steam was not removed\. Nothing changed\. Try again\./ })
          await expect(error).toBeVisible({ timeout: 12_000 })
          assert.equal(new URL(page.url()).pathname, start)
          assert.ok(trace.reads.length >= 1)
          assert.deepEqual(trace.writes, [])
          await capture(page, error, `${mode}-timeout`)

          const stayedChecked = await confirmation.isChecked()
          if (mode === "erase") await expect(nameInput).toHaveValue("Steam")
          trace.recover()
          await submit.click()
          const outcome = page.getByText(/Steam is disconnected\.|Steam is removed\.|This could not be done\. Try again\./).first()
          await expect(outcome).toBeVisible({ timeout: 12_000 })
          await capture(page, outcome, `${mode}-retry`)

          assert.equal(stayedChecked, true, "the confirmation should stay selected after a timeout")
          await expect(outcome).toContainText(mode === "keep" ? "Steam is disconnected." : "Steam is removed.")
          const connection = encodeURIComponent(trace.reads[0]!)
          assert.deepEqual(trace.writes, [mode === "keep" ? `POST /_ref/connections/${connection}/revoke` : `DELETE /_ref/connections/${connection}`])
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
}
