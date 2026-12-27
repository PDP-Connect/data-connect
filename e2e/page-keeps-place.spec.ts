// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person who reads down the list of data sources on a phone stays where they are while the page refreshes itself,
 * also in a tab whose form cookie ran out (it lives 12 hours, the sign-in much longer).
 */
import { expect, test, type Request } from "@playwright/test"
import { BASE_URL, doctor, seedConnector } from "./capture-support.ts"

const REFRESHES = 3
/** Past the slowest refresh of the page (IDLE_POLL_MS in sources/records-poll-interval.ts). */
const PAST_ONE_REFRESH_MS = 31_000

const isRefresh = (request: Request) =>
  new URL(request.url()).pathname === "/data-sources" && request.headers()["rsc"] === "1"

test("Data sources stays at the same place through its own refreshes", async ({ page, context }) => {
  // Low enough that a few sources already need scrolling.
  await page.setViewportSize({ width: 390, height: 420 })
  await doctor(page)
  for (const connector of ["spotify", "github", "reddit"]) await seedConnector(page, connector)

  await context.clearCookies({ name: "pdpp_owner_csrf" })
  await page.clock.install()
  await page.goto(`${BASE_URL}/data-sources`)
  await expect(page.getByRole("heading", { level: 1, name: "Data sources" })).toBeVisible()
  await page.waitForLoadState("networkidle")

  const content = page.locator(".rr-content")
  const place = await content.evaluate(element => {
    const heading = element.querySelector("h1")
    if (!heading) throw new Error("the page has no heading")
    // The page taken away and drawn again is a new heading, even when it stands at the same place.
    heading.setAttribute("data-first-drawn", "")
    element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) / 2)
    return element.scrollTop
  })
  expect(place, "the list is longer than the screen").toBeGreaterThan(40)

  for (let refresh = 1; refresh <= REFRESHES; refresh += 1) {
    const refreshed = page.waitForResponse(response => isRefresh(response.request()))
    await page.clock.runFor(PAST_ONE_REFRESH_MS)
    await (await refreshed).finished()
    await page.waitForLoadState("networkidle")
    await expect(page.locator("h1[data-first-drawn]"), `the page is still drawn after refresh ${refresh}`).toHaveCount(1)
    expect(await content.evaluate(element => element.scrollTop), `the place after refresh ${refresh}`).toBe(place)
  }
})

test("Data sources is at the same place after opening a source and going back, and after a reload", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 420 })
  await doctor(page)
  for (const connector of ["spotify", "github", "reddit"]) await seedConnector(page, connector)
  await page.goto(`${BASE_URL}/data-sources`, { waitUntil: "networkidle" })

  const content = page.locator(".rr-content")
  const top = () => content.evaluate(element => element.scrollTop)
  await content.evaluate(element => {
    element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) / 2)
  })
  const place = await top()
  expect(place, "the list is longer than the screen").toBeGreaterThan(40)
  // The browser reports a scroll with its next frame.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

  // Not a Playwright click: that one may scroll the list first.
  await content.locator('a[href^="/data-sources/"]:not([href="/data-sources/add"])').first().evaluate((link: HTMLElement) => link.click())
  await page.waitForURL(/\/data-sources\/.+/)
  await expect(page.getByRole("heading", { level: 1, name: "Data sources" })).toHaveCount(0)
  await page.goBack()
  await expect(page.getByRole("heading", { level: 1, name: "Data sources" })).toBeVisible()
  await expect.poll(top, { message: "the place after going back" }).toBe(place)

  await page.reload({ waitUntil: "networkidle" })
  await expect.poll(top, { message: "the place after a reload" }).toBe(place)
})
