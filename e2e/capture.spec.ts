// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { test, type Page } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  doctor,
  seedConnector,
  resolveBaselineRoutes,
  BASE_URL,
} from "./capture-support.ts"

const harnessRoot = process.env.E2E_HARNESS_ROOT
if (!harnessRoot)
  throw new Error("E2E_HARNESS_ROOT is missing; use e2e/harness.mjs")
const evidenceRoot = join(dirname(dirname(harnessRoot)), "evidence")
const desktop = { width: 1440, height: 1000 }
const phone = { width: 390, height: 844 }

async function captureBaseline(page: Page): Promise<void> {
  const routes = JSON.parse(
    await readFile(
      fileURLToPath(new URL("./baseline-routes.json", import.meta.url)),
      "utf8"
    )
  ) as {
    id: string
    path: string
    title: string
    readyText?: string
    skipReason?: string
  }[]
  routes.push({
    id: "owner-login",
    path: "/owner/login",
    title: "Server-rendered owner sign-in",
  })
  const now = new Date()
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
  const target = join(evidenceRoot, `baseline-${date}`)
  await mkdir(target, { recursive: true, mode: 0o700 })
  const transcripts = [
    `DataConnect route baseline · ${date}`,
    "Screenshots and visible body text are captured after navigation. Routes without seeded identifiers are listed as skipped; no identifier is invented.",
  ]
  const results: {
    id: string
    path: string
    title: string
    finalUrl: string | null
    status: number | null
    opened?: boolean
    heading?: string
    error?: string
    skipReason?: string
  }[] = []

  // Capture the server-rendered owner sign-in before authenticating the console.
  const login = routes.find(route => route.path === "/owner/login")
  if (login)
    await captureBaselineRoute(page, login, target, transcripts, results)
  await doctor(page)
  for (const connector of ["spotify", "github", "reddit"])
    await seedConnector(page, connector)

  const resolvedRoutes = await resolveBaselineRoutes(page, routes)

  for (const route of resolvedRoutes) {
    if (route.path === "/owner/login") continue
    if (route.skipReason) {
      results.push({
        id: route.id,
        path: route.path,
        title: route.title,
        finalUrl: null,
        status: null,
        opened: false,
        skipReason: route.skipReason,
      })
      transcripts.push(`## ${route.path} · skipped\n\n${route.skipReason}`)
      console.log(`[baseline] skipped ${route.path}: ${route.skipReason}`)
      continue
    }
    await captureBaselineRoute(page, route, target, transcripts, results)
  }
  await writeFile(
    join(target, "visible-text.txt"),
    `${transcripts.join("\n\n---\n\n")}\n`,
    { mode: 0o600 }
  )
  await writeFile(
    join(target, "capture.json"),
    `${JSON.stringify({ date, consoleRouteCount: 44, additionalServerPageCount: 1, routes: results }, null, 2)}\n`,
    { mode: 0o600 }
  )
  const skippedCount = results.filter(route => route.skipReason).length
  console.log(
    `[baseline] listed ${results.length} routes; navigated ${results.length - skippedCount}; skipped ${skippedCount}; evidence: ${target}`
  )
}

async function captureBaselineRoute(
  page: Page,
  route: { id: string; path: string; title: string; readyText?: string },
  target: string,
  transcripts: string[],
  results: {
    id: string
    path: string
    title: string
    finalUrl: string | null
    status: number | null
    opened?: boolean
    heading?: string
    error?: string
    skipReason?: string
  }[]
): Promise<void> {
  let status: number | null = null
  let error: string | undefined
  try {
    const response = await page.goto(`${BASE_URL}${route.path}`, {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    })
    status = response?.status() ?? null
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  if (route.readyText) {
    await page
      .getByText(route.readyText, { exact: false })
      .first()
      .waitFor({ state: "visible", timeout: 15_000 })
      .catch(() => {})
  }
  const finalUrl = page.url()
  const heading = await page
    .locator("h1")
    .first()
    .innerText({ timeout: 500 })
    .catch(() => "")
  await page.setViewportSize(desktop)
  const desktopBody = await page
    .locator("body")
    .innerText({ timeout: 5_000 })
    .catch(() => "")
  const opened = Boolean(
    status &&
    status >= 200 &&
    status < 400 &&
    !/^404$/i.test(heading.trim()) &&
    !/not found|reference server unreachable|service unavailable|internal server error|Loading Sources…/i.test(
      `${heading}\n${desktopBody}`
    )
  )
  results.push({
    id: route.id,
    path: route.path,
    title: route.title,
    finalUrl,
    status,
    opened,
    ...(heading ? { heading } : {}),
    ...(error ? { error } : {}),
  })
  console.log(
    `[baseline] ${status ?? "error"} ${route.path} → ${finalUrl}${error ? ` (${error})` : ""}`
  )
  for (const [label, size] of [
    ["desktop", desktop],
    ["phone", phone],
  ] as const) {
    await page.setViewportSize(size)
    const body = await page
      .locator("body")
      .innerText({ timeout: 5_000 })
      .catch(() => "")
    const filename = `${route.id}--${label}.png`
    await page
      .screenshot({
        path: join(target, filename),
        fullPage: true,
        timeout: 20_000,
      })
      .catch(() => {})
    transcripts.push(
      `## ${route.path} · ${label} · HTTP ${status ?? "unknown"}\nURL: ${finalUrl}\n\n${body.trim()}${error ? `\nNavigation error: ${error}` : ""}`
    )
    await writeFile(
      join(target, "visible-text.txt"),
      `${transcripts.join("\n\n---\n\n")}\n`,
      { mode: 0o600 }
    )
  }
}

test("baseline: all console routes", async ({ page }) => {
  test.setTimeout(8 * 60 * 1000)
  await captureBaseline(page)
})
