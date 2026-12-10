// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: on a slow link the permission page is slow to appear, and a person waits on a page that is already served.
 * Failure: the page's three font files (about 2 MB) are requested the moment its first bytes arrive and share the link
 * with the page and its stylesheets, so a 4 KB/s link spends minutes on fonts the page can draw without.
 * Oracle: over a link throttled to 4 KB/s, with no scripts, no font is requested before the page first paints, and the
 * page paints within the time its own 70 KB (the page and its six stylesheets, gzipped) take at that speed.
 * Existing unit tests render the page in one process; they cannot show what a slow link delays.
 * Runs against the E2E harness's disposable SQLite instance and loopback services. It runs before the household spec
 * (which names the first person and turns the password-only sign-in into a named one).
 */
import { expect, test, type Page } from "@playwright/test"
import { createHash, randomBytes } from "node:crypto"
import { join } from "node:path"

const BASE = process.env.E2E_BASE_URL!
const AS = process.env.E2E_AS_URL!
const PASSWORD = process.env.E2E_OWNER_PASSWORD!
const CALLBACK = "https://client.example.test/cb"
// The same account the permission-page spec seeds, so both specs see one source named Strava.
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

/** One Strava source with one kind of data. */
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

async function registerApp(appName: string): Promise<string> {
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
  return String(registration.body.client_id)
}

function authorizeQuery(clientId: string, state: string): URLSearchParams {
  return new URLSearchParams({
    client_id: clientId,
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"),
    code_challenge_method: "S256",
    redirect_uri: CALLBACK,
    response_type: "code",
    state,
  })
}

/** A request from an app, parked at the permission page's challenge. Returns the page's path. */
async function pendingChallenge(session: string, appName: string) {
  const clientId = await registerApp(appName)
  const query = authorizeQuery(clientId, randomBytes(16).toString("base64url"))
  query.set("scope", "mcp")
  const authorize = await api(`/oauth/authorize?${query}`, { headers: { Accept: "application/json", Cookie: session } })
  expect(authorize.response.status, `open ${appName} request`).toBe(302)
  const challenge = new URL(authorize.response.headers.get("location") ?? "", AS).searchParams.get("challenge")
  expect(challenge, `challenge for ${appName}`).toBeTruthy()
  return { path: `/consent?challenge=${encodeURIComponent(challenge!)}` }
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



let session: string
test.beforeAll(async () => {
  await seedSource()
  session = await ownerSession()
})

/** What the permission page does over a link of about 4 KB/s, as the relay Tim's walk used is. */
test("over a 4 KB/s link the permission page draws without waiting on a font", async ({ browser }) => {
  test.setTimeout(180_000)
  const context = await browser.newContext({ javaScriptEnabled: false })
  const page = await context.newPage()
  await signIn(page)
  const request = await pendingChallenge(session, "app on a slow link")
  const cdp = await context.newCDPSession(page)
  await cdp.send("Network.enable")
  await cdp.send("Network.clearBrowserCache")
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: 4096, uploadThroughput: 4096 })
  await cdp.send("Page.enable")
  await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true })
  const start = Date.now()
  const seconds = () => (Date.now() - start) / 1000
  let firstPaint = 0
  const painted = new Promise<void>(resolve => {
    cdp.on("Page.lifecycleEvent", event => {
      if (event.name === "firstContentfulPaint" && !firstPaint) {
        firstPaint = seconds()
        resolve()
      }
    })
  })
  const fontStarts: number[] = []
  page.on("request", req => {
    if (req.resourceType() === "font") fontStarts.push(seconds())
  })
  await page.goto(`${BASE}${request.path}`, { waitUntil: "commit" })
  await Promise.race([painted, page.waitForTimeout(150_000)])
  console.log(`permission page first paint over 4 KB/s, no scripts: ${firstPaint.toFixed(1)} s; font requests started at: ${fontStarts.map(at => at.toFixed(1)).join(", ") || "none"}`)
  expect(firstPaint, "the page painted").toBeGreaterThan(0)
  // A font is asked for when the page is first laid out, which is the paint; one asked for earlier was preloaded.
  expect(fontStarts.filter(at => at < firstPaint - 2), "no font was requested ahead of the first paint").toEqual([])
  // 70 KB at 4 KB/s is about 18 s; with the fonts sharing the link it was 48 s.
  expect(firstPaint).toBeLessThan(32)
  await context.close()
})
