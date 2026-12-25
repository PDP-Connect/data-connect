// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: every visit to the permission page sends the request's whole technical text (a pretty-printed copy of the
 * page's model, about 16 KB) inside the page itself, and the page's first bytes are the ones that cross a slow link first.
 * Failure: the text is in the HTML whether or not anyone opens "Technical details", so the page is that much slower to draw.
 * Oracle: the page's HTML does not carry the request's technical text; "Technical details" reads it in place when
 * opened, and its own page (the link without scripts) still shows it with a way back. The page's size is printed so
 * a change that grows it again shows in the log.
 * Existing unit tests render the page in one process; they cannot show what the served page weighs.
 * Runs against the E2E harness's disposable SQLite instance and loopback services. It runs before the household spec
 * (which names the first person and turns the password-only sign-in into a named one).
 */
import { expect, test, type Page } from "@playwright/test"
import { createHash, randomBytes } from "node:crypto"
import { join } from "node:path"
import { gzipSync } from "node:zlib"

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


const ALLOW = { name: "Allow", exact: true } as const

let session: string
test.beforeAll(async () => {
  await seedSource()
  session = await ownerSession()
})

test("the permission page's HTML does not carry the request's technical text; Technical details opens it in place", async ({ page }) => {
  await signIn(page)
  const request = await pendingChallenge(session, "app with technical details")
  const response = await page.request.get(`${BASE}${request.path}`)
  expect(response.status()).toBe(200)
  const html = await response.text()
  console.log(`permission page HTML: ${Buffer.byteLength(html)} bytes, ${gzipSync(html).length} gzipped`)
  // The request as sent was a pretty-printed copy of the page's model in the HTML; its mark is a key on its own line.
  expect(html).not.toContain("&quot;reviewDigest&quot;: &quot;")

  await page.goto(`${BASE}${request.path}`)
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible()
  await expect(page.locator("pre")).toHaveCount(0)
  await page.getByRole("button", { name: "Technical details", exact: true }).click()
  await expect(page.locator("pre")).toContainText('"reviewDigest"')
  expect(new URL(page.url()).searchParams.has("technical"), "the person did not leave the page").toBe(false)
  // Without scripts the same words are a link to their own page, with a way back to the request.
  await page.goto(`${BASE}${request.path}&technical=1`)
  await expect(page.getByRole("heading", { name: "Technical details" })).toBeVisible()
  await expect(page.locator("pre")).toContainText('"reviewDigest"')
  await page.getByRole("link", { name: "Permission request" }).click()
  await expect(page.getByRole("button", ALLOW)).toBeVisible()
})
