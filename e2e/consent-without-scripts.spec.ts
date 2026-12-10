// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: on a slow link the permission page's scripts do not load, and the person cannot approve anything.
 * Failure: Allow stays greyed in the HTML and a tick changes nothing, so the page is stuck on
 * "Tick at least one data source." with no way forward.
 * Oracle: with scripts off, or with the page's script files blocked, ticking a source and pressing Allow reaches the
 * app's callback with a code; pressing Allow with nothing ticked comes back to this page with the reason and no code.
 * Existing unit tests render the page in one process; they cannot show what a browser does when the scripts never arrive.
 * Runs against the E2E harness's disposable SQLite instance and loopback services. It runs before the household spec
 * (which names the first person and turns the password-only sign-in into a named one).
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test"
import { createHash, randomBytes } from "node:crypto"
import { join } from "node:path"

const BASE = process.env.E2E_BASE_URL!
const AS = process.env.E2E_AS_URL!
const PASSWORD = process.env.E2E_OWNER_PASSWORD!
const CALLBACK = "https://client.example.test/cb"
const CONNECTION = "cin_consent_without_scripts"

type Json = Record<string, unknown>

async function api(path: string, init: RequestInit = {}) {
  const response = await fetch(`${AS}${path}`, { redirect: "manual", ...init })
  const text = await response.text()
  let body: unknown = text
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    /* keep text */
  }
  return { response, body: body as Json }
}

async function ownerSession(): Promise<string> {
  const login = await api("/owner/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  })
  expect(login.response.status).toBeLessThan(400)
  const session = login.response.headers.getSetCookie().find(item => item.startsWith("pdpp_owner_session="))
  expect(session, "owner session cookie").toBeTruthy()
  return session!.split(";")[0]
}

/** One Strava source with one kind of data, as in the report this spec answers. */
async function seedSource() {
  process.env.PDPP_DATA_DIR = process.env.E2E_DATA_DIR!
  process.env.PDPP_DB_PATH = join(process.env.E2E_DATA_DIR!, "e2e.sqlite")
  const [{ initDb }, { createRequestConnectorInstanceStore }, { canonicalConnectorKey }, { readShippedManifests }, { registerConnector }] =
    await Promise.all([
      import("../reference-implementation/server/db.ts"),
      import("../reference-implementation/server/request-store-factories.ts"),
      import("../reference-implementation/server/connector-key.ts"),
      import("../reference-implementation/test/helpers/shipped-manifests.ts"),
      import("../reference-implementation/server/auth.ts"),
    ])
  initDb(process.env.PDPP_DB_PATH)
  const manifest = readShippedManifests().find(entry => entry.file === "strava.json")!.manifest as { source: { id: string } } & Record<string, unknown>
  await registerConnector(manifest)
  const now = new Date().toISOString()
  await createRequestConnectorInstanceStore().upsert({
    connectorId: canonicalConnectorKey("strava") ?? "strava",
    connectorInstanceId: CONNECTION,
    createdAt: now,
    displayName: "Strava",
    ownerSubjectId: "owner_local",
    sourceBinding: { kind: "test_account", label: "runner@example.invalid" },
    sourceBindingKey: "runner@example.invalid",
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  })
}

/** A request from an app, parked at the permission page. Returns the page's path and the state the app will get back. */
async function pendingRequest(session: string, appName: string) {
  const registration = await api("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      application_type: "web",
      client_name: appName,
      grant_types: ["authorization_code"],
      redirect_uris: [CALLBACK],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  })
  expect(registration.response.status, `register ${appName}`).toBe(201)
  const state = randomBytes(16).toString("base64url")
  const query = new URLSearchParams({
    client_id: String(registration.body.client_id),
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"),
    code_challenge_method: "S256",
    redirect_uri: CALLBACK,
    response_type: "code",
    scope: "mcp",
    state,
  })
  const authorize = await api(`/oauth/authorize?${query}`, { headers: { Accept: "application/json", Cookie: session } })
  expect(authorize.response.status, `open ${appName} request`).toBe(302)
  const challenge = new URL(authorize.response.headers.get("location") ?? "", AS).searchParams.get("challenge")
  expect(challenge, `challenge for ${appName}`).toBeTruthy()
  return { path: `/consent?challenge=${encodeURIComponent(challenge!)}`, state }
}

async function signIn(page: Page) {
  await page.goto(`${BASE}/owner/login?return_to=%2F`)
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD)
  const [response] = await Promise.all([
    page.waitForResponse(res => res.url().includes("/owner/login") && res.request().method() === "POST"),
    page.getByRole("button", { name: "Sign in" }).click(),
  ])
  expect(response.status()).toBeLessThan(400)
  await page.waitForLoadState("networkidle")
}

/**
 * Where the app's callback was reached. A form post answers with a redirect to it, which the browser follows without
 * letting a route see it, so the redirect's own address counts; the scripted page navigates, which a route sees.
 */
async function watchCallback(context: BrowserContext) {
  const reached: string[] = []
  const isCallback = (address: string) => address.startsWith(`${CALLBACK}?`)
  context.on("response", async response => {
    const location = response.status() >= 300 && response.status() < 400 ? response.headers().location : undefined
    if (location && isCallback(location) && !reached.includes(location)) reached.push(location)
  })
  await context.route(url => `${url.origin}${url.pathname}` === CALLBACK, route => {
    if (!reached.includes(route.request().url())) reached.push(route.request().url())
    return route.fulfill({ contentType: "text/plain", body: "Test app callback" })
  })
  return reached
}

const ALLOW = { name: "Allow", exact: true } as const
const SHARE = { name: "This is what I want to share.", exact: true } as const

let session: string
test.beforeAll(async () => {
  await seedSource()
  session = await ownerSession()
})

// The two ways a page's scripts do not arrive: a browser with scripts off, and a slow link whose script files never load.
for (const mode of ["scripts off", "script files blocked"] as const) {
  test.describe(`permission page, ${mode}`, () => {
    test.use({ javaScriptEnabled: mode !== "scripts off" })

    test.beforeEach(async ({ context, page }) => {
      if (mode === "script files blocked") await context.route("**/_next/static/**", route => route.abort())
      await signIn(page)
    })

    test("ticking a source and pressing Allow reaches the app with a code", async ({ context, page }) => {
      const request = await pendingRequest(session, `app with ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await expect(page.getByRole("button", ALLOW)).toBeEnabled()
      await page.getByRole("checkbox", { name: "Strava", exact: true }).check()
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect.poll(() => reached.length, { message: "the app's callback was reached" }).toBe(1)
      const callback = new URL(reached[0]!)
      expect(callback.searchParams.get("state")).toBe(request.state)
      expect(Boolean(callback.searchParams.get("code")), "a code was issued").toBe(true)
      expect(callback.searchParams.has("error")).toBe(false)
    })

    test("pressing Allow with nothing ticked comes back to the page with the reason", async ({ context, page }) => {
      const request = await pendingRequest(session, `app with nothing ticked, ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect(page.getByRole("alert")).toContainText("Tick at least one data source.")
      expect(new URL(page.url()).pathname).toBe("/consent")
      expect(reached, "no code was issued").toEqual([])

      // The same request is still open: the person can go on from here.
      await page.getByRole("checkbox", { name: "Strava", exact: true }).check()
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect.poll(() => reached.length).toBe(1)
    })

    test("pressing Allow without the confirmation tick comes back with the reason", async ({ context, page }) => {
      const request = await pendingRequest(session, `app without confirmation, ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await page.getByRole("checkbox", { name: "Strava", exact: true }).check()
      await page.getByRole("button", ALLOW).click()
      await expect(page.getByRole("alert")).toContainText("This is what I want to share.")
      expect(reached, "no code was issued").toEqual([])
    })
  })
}

test("ticks made before the scripts arrive are still there once they do", async ({ context, page }) => {
  await signIn(page)
  const request = await pendingRequest(session, "app with late scripts")
  const reached = await watchCallback(context)
  // Hold the page's script files until the person has ticked, as a slow link does.
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await context.route("**/_next/static/**/*.js", async route => {
    await held
    await route.continue()
  })
  await page.goto(`${BASE}${request.path}`, { waitUntil: "domcontentloaded" })
  await page.getByRole("checkbox", { name: "Strava", exact: true }).check()
  release()
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible()
  await expect(page.getByRole("checkbox", { name: "Strava", exact: true })).toBeChecked()
  // The confirmation is for the choice as it stands once the page is live, so it is asked for again.
  await expect(page.getByRole("checkbox", SHARE)).not.toBeChecked()
  await expect(page.getByRole("button", ALLOW)).toBeDisabled()
  await page.getByRole("checkbox", SHARE).check()
  await expect(page.getByRole("button", ALLOW)).toBeEnabled()
  await page.getByRole("button", ALLOW).click()
  await expect.poll(() => reached.length).toBe(1)
  expect(Boolean(new URL(reached[0]!).searchParams.get("code")), "a code was issued").toBe(true)
})
