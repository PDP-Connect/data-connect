// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { writeFile } from "node:fs/promises"
import { expect, test } from "@playwright/test"
import { BASE_URL, doctor } from "./capture-support.ts"

const path = "/connect-an-app"
const accountPath = "/owner/sessions?view=account"
const pendingText = "Checking your session…"
const recoveryText = "This page didn’t finish loading."
const bundlePath = /\/connect-an-app\/page-[^/]+\.js$/

for (const [name, viewport] of [
  ["phone", { width: 390, height: 844 }],
  ["laptop", { width: 1366, height: 768 }],
] as const) {
  test(`Connect recovers when its production bundles arrive late (${name})`, async ({ page, context }, testInfo) => {
    test.skip(process.env.E2E_CONSOLE_MODE === "dev", "This test holds production Next.js bundles.")
    expect(process.env.E2E_CONSOLE_MODE).toBe("production")
    await page.setViewportSize(viewport)
    await page.emulateMedia({ colorScheme: "light" })
    await doctor(page)

    // Keep the real signed-in session. Without its CSRF cookie the server can
    // identify the account scope, but leaves confirmation to the browser.
    await context.clearCookies({ name: "pdpp_owner_csrf" })
    const cookieNames = (await context.cookies(BASE_URL)).map(cookie => cookie.name)
    expect(cookieNames).toContain("pdpp_owner_session")
    expect(cookieNames).not.toContain("pdpp_owner_csrf")

    await page.addInitScript(() => {
      new MutationObserver((changes, observer) => {
        const loading = document.querySelector("main [data-loading-deadline]")
        if (!loading) return
        if (!performance.getEntriesByName("connect-pending").length) performance.mark("connect-pending")
        if (loading.hasAttribute("data-loading-expired")) {
          performance.mark("connect-recovery")
          observer.disconnect()
        }
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-loading-expired"] })
    })

    const heldScripts = new Set<string>()
    const scriptResponses = new Map<string, number>()
    const documents: string[] = []
    let accountReads = 0
    const scripts = `${BASE_URL}/_next/static/**/*.js*`
    let release = () => {}
    const hold = new Promise<void>(resolve => { release = resolve })
    page.on("request", request => {
      if (request.resourceType() === "document" && request.frame() === page.mainFrame()) documents.push(request.url())
      if (request.url() === `${BASE_URL}${accountPath}`) accountReads++
    })
    page.on("response", response => {
      if (heldScripts.has(response.url())) scriptResponses.set(response.url(), response.status())
    })
    await page.route(scripts, async route => {
      if (route.request().resourceType() !== "script") return route.continue()
      heldScripts.add(route.request().url())
      await hold
      await route.continue()
    })

    const main = page.getByRole("main")
    const pending = main.getByText(pendingText, { exact: true })
    const recovery = main.getByText(recoveryText, { exact: true })
    const reload = page.getByRole("link", { name: "Reload", exact: true })
    const heading = main.getByRole("heading", { name: "Connect an app", exact: true })
    try {
      const url = `${BASE_URL}${path}`
      const documentResponse = await page.goto(url, { waitUntil: "commit" })
      expect(documentResponse?.status()).toBe(200)
      await expect(page).toHaveURL(url)
      await expect(pending).toBeVisible()
      await expect(recovery).toBeHidden()
      await expect(reload).toHaveCount(0)
      await expect(heading).toBeHidden()
      const region = pending.locator("xpath=ancestor::*[@data-loading-deadline][1]")
      const deadline = Number(await region.getAttribute("data-loading-deadline"))
      expect(deadline).toBe(15_000)
      const connectBundle = [...heldScripts].find(url => bundlePath.test(new URL(url).pathname))
      expect(connectBundle, "the real Connect page chunk must be held").toBeDefined()

      const timeOrigin = await page.evaluate(() => performance.timeOrigin)
      const pendingVisible = await page.locator("body").innerText()
      await page.screenshot({ path: testInfo.outputPath(`${name}-before.png`) })

      await expect(recovery).toBeVisible({ timeout: deadline + 3_000 })
      await expect(pending).toBeHidden()
      await expect(reload).toHaveCount(1)
      await expect(heading).toBeHidden()
      const recoveryVisible = await page.locator("body").innerText()
      await page.screenshot({ path: testInfo.outputPath(`${name}-after.png`) })
      const heldBeforeRelease = heldScripts.size
      expect(scriptResponses.size).toBe(0)
      expect(accountReads).toBe(0)
      const marks = await page.evaluate(() => ({
        pendingMs: performance.getEntriesByName("connect-pending")[0]?.startTime,
        recoveryMs: performance.getEntriesByName("connect-recovery")[0]?.startTime,
        beforeReleaseMs: performance.now(),
      }))
      expect(marks.recoveryMs - marks.pendingMs).toBeGreaterThanOrEqual(deadline - 100)

      const account = page.waitForResponse(response => response.url() === `${BASE_URL}${accountPath}`)
      const bundle = page.waitForResponse(response => response.url() === connectBundle)
      release()
      const [accountResponse, bundleResponse] = await Promise.all([account, bundle])
      expect(accountResponse.status()).toBe(200)
      expect(bundleResponse.status()).toBe(200)
      await expect(heading).toBeVisible()
      await expect(main.getByText("Choose the assistant you use. It reads only what you allow.", { exact: true })).toBeVisible()
      await expect(pending).toHaveCount(0)
      await expect(recovery).toHaveCount(0)
      await expect(reload).toHaveCount(0)
      await expect(page).toHaveURL(url)
      expect(documents).toEqual([url])
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)

      const readyVisible = await page.locator("body").innerText()
      await writeFile(testInfo.outputPath("visible-text.txt"),
        `Pending, bundles held\n${pendingVisible}\n\nRecovery, bundles held\n${recoveryVisible}\n\nConnect, bundles released\n${readyVisible}\n`)
      await writeFile(testInfo.outputPath("clock.json"), JSON.stringify({
        path,
        viewport,
        deadline,
        ...marks,
        readyMs: await page.evaluate(() => performance.now()),
        connectBundle: new URL(bundleResponse.url()).pathname,
        heldBeforeRelease,
        connectBundleStatus: bundleResponse.status(),
        accountResponseStatus: accountResponse.status(),
        documents: documents.map(url => new URL(url).pathname),
        sameDocument: true,
      }, null, 2) + "\n")
    } finally {
      release()
      await page.unrouteAll({ behavior: "wait" })
    }
  })
}
