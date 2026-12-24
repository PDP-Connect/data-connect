// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Owner-journey smoke check for a running DataConnect console.
 *
 * Exercises the exact regressions the owner found by manual clicking that CI
 * and lane self-reports missed: an empty connector catalog, connector rows
 * with no brand marks, a Settings check that never finishes, and a blocked-IPC
 * error banner leaking onto Settings. It asserts on the rendered page, not on component internals.
 *
 * Run pnpm run test:e2e to start a disposable console. See e2e/README.md.
 */
import { expect, test } from "@playwright/test"

const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:1421"
const OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? ""

// The hermetic harness (E2E_HARNESS_NONCE) runs in a private network namespace
// against an empty vault. /sources/add loads the Sigstore-verified catalog from
// ghcr.io on each request (reference-implementation/server/connector-install/
// index.ts), so it returns 500 there. Skip only the checks that need either.
const HERMETIC = Boolean(process.env.E2E_HARNESS_NONCE)
const CATALOG_REASON =
  "needs the signed connector catalog from ghcr.io, unreachable in the hermetic network namespace"
const RECORDS_REASON =
  "needs records: the hermetic vault is empty and its Explore page renders only the empty state"

const CONNECTOR_ROW_FLOOR = 20
const MIN_SVG_ROW_PROPORTION = 0.5
const LOADING_OR_SKELETON_TEXT = /\b(?:Loading(?:…|\.\.\.)|Skeleton)\b/i

const OWNER_SURFACES: readonly {
  path: string
  labels: readonly RegExp[]
  // Controls the empty-vault render lacks (no sort, no facets, no search hint
  // text), so the hermetic run, which has no records, cannot assert them.
  labelsNeedingRecords?: readonly RegExp[]
}[] = [
  {
    // A new account sees set-up; one with records sees what apps can read.
    path: "/",
    labels: [/\bSet up DataConnect\b|\bApps that can read your data\b/i],
  },
  { path: "/connect", labels: [/\bConnect an app\b/i] },
  { path: "/sources", labels: [/\bData sources\b/i] },
  { path: "/sources/add", labels: [/\bAdd a data source\b/i] },
  {
    path: "/explore",
    labels: [/\bExplore\b/i],
    labelsNeedingRecords: [/\bAny time\b/i, /\bData sources\b/i],
  },
  { path: "/apps", labels: [/\bApps\b/i] },
  { path: "/activity", labels: [/\bActivity\b/i] },
  { path: "/syncs", labels: [/\bSync history\b/i] },
  { path: "/schedules", labels: [/\bSchedules\b/i] },
  { path: "/search", labels: [/\bSearch by ID\b/i] },
  { path: "/deployment", labels: [/\bTroubleshooting\b/i] },
  { path: "/event-subscriptions", labels: [/\bWebhooks\b/i] },
]

async function loginAsOwner(
  page: import("@playwright/test").Page
): Promise<void> {
  if (!OWNER_PASSWORD) {
    throw new Error("Run pnpm run test:e2e to start a disposable console.")
  }
  await page.goto(`${BASE_URL}/owner/login?return_to=%2F`)
  await page.getByLabel("Password", { exact: true }).fill(OWNER_PASSWORD)
  const [response] = await Promise.all([
    page.waitForResponse(
      res =>
        res.url().includes("/owner/login") && res.request().method() === "POST"
    ),
    page.getByRole("button", { name: "Sign in" }).click(),
  ])
  expect(
    response.status(),
    `owner login POST returned ${response.status()}; expected a redirect (2xx/3xx) after a correct password`
  ).toBeLessThan(400)
  await page.waitForLoadState("networkidle")
}

test("Explore starts at page one when the server refuses its scroll position", async ({ page }) => {
  await loginAsOwner(page)
  await page.goto(`${BASE_URL}/explore?order=oldest&stream=messages&cursors=expired-position`)
  await expect(page).toHaveURL(url =>
    url.pathname === "/explore" &&
    url.searchParams.get("order") === "oldest" &&
    url.searchParams.get("stream") === "messages" &&
    !url.searchParams.has("cursors")
  )
  await expect(page.getByRole("heading", { name: "Explore" })).toBeVisible()
})

test("owner routes render resolved labels instead of login or skeleton shells", async ({
  page,
}) => {
  await loginAsOwner(page)

  for (const surface of OWNER_SURFACES) {
    if (HERMETIC && surface.path === "/sources/add") {
      test.info().annotations.push({
        type: "skipped surface",
        description: `${surface.path} ${CATALOG_REASON}`,
      })
      continue
    }
    await page.goto(`${BASE_URL}${surface.path}`, { waitUntil: "networkidle" })

    const url = new URL(page.url())
    expect(
      `${url.pathname}${url.search}`,
      `${surface.path} must not redirect an authenticated owner to login`
    ).not.toContain("/owner/login")

    const text = (await page.locator("main").innerText())
      .replace(/\s+/g, " ")
      .trim()
    expect(text, `${surface.path} must render visible owner content`).not.toBe(
      ""
    )
    expect(text, `${surface.path} must render resolved content`).not.toMatch(
      LOADING_OR_SKELETON_TEXT
    )

    const needsRecords = surface.labelsNeedingRecords ?? []
    if (HERMETIC && needsRecords.length) {
      test.info().annotations.push({
        type: "skipped labels",
        description: `${surface.path} ${RECORDS_REASON}`,
      })
    }
    for (const label of [
      ...surface.labels,
      ...(HERMETIC ? [] : needsRecords),
    ]) {
      expect(text, `${surface.path} must render ${label}`).toMatch(label)
    }
  }
})

test("sources/add renders many connectors, not the empty-catalog regression", async ({
  page,
}) => {
  test.skip(HERMETIC, CATALOG_REASON)
  await loginAsOwner(page)
  await page.goto(`${BASE_URL}/sources/add`, { waitUntil: "networkidle" })

  const bodyText = await page.locator("body").innerText()
  expect(
    bodyText,
    'expected the connector catalog to render rows, but found the empty-state text "No connector matched"'
  ).not.toContain("No connector matched")

  const rows = page.locator("main li")
  const rowCount = await rows.count()
  expect(
    rowCount,
    `expected >= ${CONNECTOR_ROW_FLOOR} distinct connector rows on /sources/add, found ${rowCount}. ` +
      "This is the exact empty-catalog regression the owner hit twice."
  ).toBeGreaterThanOrEqual(CONNECTOR_ROW_FLOOR)

  let rowsWithSvg = 0
  for (let i = 0; i < rowCount; i++) {
    const svgCount = await rows.nth(i).locator("svg").count()
    if (svgCount > 0) {
      rowsWithSvg += 1
    }
  }
  const svgProportion = rowsWithSvg / rowCount
  expect(
    svgProportion,
    `expected at least ${Math.round(MIN_SVG_ROW_PROPORTION * 100)}% of connector rows to render a brand-mark <svg>, ` +
      `found ${rowsWithSvg}/${rowCount} (${Math.round(svgProportion * 100)}%). ` +
      "This will start passing once lane logos-0918's resolver fix lands; until then it documents the monogram-only regression."
  ).toBeGreaterThanOrEqual(MIN_SVG_ROW_PROPORTION)
})

test("settings renders the About section", async ({ page }) => {
  await loginAsOwner(page)
  await page.goto(`${BASE_URL}/settings`, { waitUntil: "networkidle" })

  const aboutHeading = page.getByRole("heading", { name: "About", level: 2 })
  await expect(
    aboutHeading,
    "expected an 'About' section heading on Settings"
  ).toBeVisible()
})

test("settings shows no blocked-IPC error banner text", async ({ page }) => {
  await loginAsOwner(page)
  await page.goto(`${BASE_URL}/settings`, { waitUntil: "networkidle" })

  const bodyText = await page.locator("body").innerText()
  expect(
    bodyText.toLowerCase(),
    'expected Settings to render without a "not allowed" error banner (Tauri IPC command blocked)'
  ).not.toContain("not allowed")
  expect(
    bodyText,
    'expected Settings to render without a "Plugin not found" error banner (Tauri IPC plugin missing)'
  ).not.toContain("Plugin not found")
})

test("settings does not hang on the remote access check, with no console errors or 404'd chunks", async ({
  page,
}) => {
  // Confirmed live, 2026-09-19: a stale next-server process (running from a
  // staged build directory a live rebuild had already replaced under it,
  // fixed in scripts/ensure-console-stack.js) served Settings stuck forever on
  // its remote access check because its own JS chunk 404'd -- a failure that
  // checks of server-rendered headings do not catch. The check must finish.
  // This harness has no desktop app behind it, so the finished answer is
  // "can't check", and the server says so with a 409 on /api/reachability.
  const consoleErrors: string[] = []
  const failed404s: string[] = []
  page.on("console", msg => {
    const noDesktopApp =
      msg.location().url.includes("/api/reachability/") &&
      msg.text().includes("409")
    if (msg.type() === "error" && !noDesktopApp) consoleErrors.push(msg.text())
  })
  page.on("response", res => {
    if (res.status() === 404) failed404s.push(res.url())
  })

  await loginAsOwner(page)
  for (const path of ["/settings", "/settings/remote-access"]) {
    await page.goto(`${BASE_URL}${path}`, { waitUntil: "networkidle" })
    await expect(
      page.getByText("DataConnect can’t check remote access right now."),
      `${path} must finish its remote access check, not wait forever`
    ).toBeVisible({ timeout: 10_000 })
  }

  expect(
    failed404s,
    `expected no 404'd requests while loading Settings, found: ${JSON.stringify(failed404s)}`
  ).toEqual([])
  expect(
    consoleErrors,
    `expected no browser console errors while loading Settings, found: ${JSON.stringify(consoleErrors)}`
  ).toEqual([])
})
