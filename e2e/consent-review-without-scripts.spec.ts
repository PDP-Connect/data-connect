// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: on a slow link the page's scripts do not load, and the person cannot approve a request opened from a link.
 * Failure: the review's Allow stays greyed in the HTML until a script runs, so ticking "This is what I want to
 * share." and pressing Allow does nothing; the permission page also sends its whole technical text with every visit.
 * Oracle: with scripts off, or with the page's script files blocked, ticking the confirmation and pressing Allow on
 * the review reaches the app's callback with a code; pressing Allow without the tick comes back to the review with
 * the reason and no code. The permission page's HTML does not carry the request's technical text, and the
 * "Technical details" link opens it.
 * Existing unit tests render the page in one process; they cannot show what a browser does when the scripts never arrive.
 * Runs against the E2E harness's disposable SQLite instance and loopback services. It runs before the household spec
 * (which names the first person and turns the password-only sign-in into a named one).
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test"
import { createHash, randomBytes } from "node:crypto"
import { join } from "node:path"
import { gzipSync } from "node:zlib"

const BASE = process.env.E2E_BASE_URL!
const AS = process.env.E2E_AS_URL!
const PASSWORD = process.env.E2E_OWNER_PASSWORD!
const CALLBACK = "https://client.example.test/cb"
// The same account the permission-page spec seeds, so both specs see one source named Strava.
const CONNECTION = "cin_consent_without_scripts"
const STRAVA_SOURCE = "https://registry.pdpp.dev/sources/strava"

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

/**
 * A request from an app that is waiting to be reviewed from a link: the page is /apps/approvals/<id>, and the
 * request's own form posts the decision. Returns the page's path and the state the app will get back.
 */
async function pendingReview(session: string, appName: string) {
  const clientId = await registerApp(appName)
  const state = randomBytes(16).toString("base64url")
  const query = authorizeQuery(clientId, state)
  query.set(
    "authorization_details",
    JSON.stringify([
      {
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
        purpose_description: "Read activities.",
        source: { id: STRAVA_SOURCE, kind: "connector" },
        streams: [{ name: "activities" }],
        type: "https://pdpp.dev/data-access",
      },
    ]),
  )
  const authorize = await api(`/oauth/authorize?${query}`, { headers: { Accept: "application/json", Cookie: session } })
  expect(authorize.response.status, `open ${appName} request`).toBe(302)
  const requestUri = new URL(authorize.response.headers.get("location") ?? "", AS).searchParams.get("request_uri")
  expect(requestUri, `request for ${appName}`).toBeTruthy()
  const list = await api("/_ref/approvals", { headers: { Accept: "application/json", Cookie: session } })
  expect(list.response.status, "pending approvals").toBe(200)
  const rows = (list.body.data as Array<{ approval_id: string; client?: { display_name?: string } }>).filter(
    row => row.client?.display_name === appName,
  )
  expect(rows, `one pending approval for ${appName}`).toHaveLength(1)
  return { id: rows[0]!.approval_id, path: `/apps/approvals/${encodeURIComponent(rows[0]!.approval_id)}`, state }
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
  test.describe(`review of a request opened from a link, ${mode}`, () => {
    test.use({ javaScriptEnabled: mode !== "scripts off" })

    test.beforeEach(async ({ context, page }) => {
      if (mode === "script files blocked") await context.route("**/_next/static/**", route => route.abort())
      await signIn(page)
    })

    test("ticking the confirmation and pressing Allow reaches the app with a code", async ({ context, page }) => {
      const request = await pendingReview(session, `app review with ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await expect(page.getByRole("button", ALLOW)).toBeEnabled()
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect.poll(() => reached.length, { message: "the app's callback was reached" }).toBe(1)
      const callback = new URL(reached[0]!)
      expect(callback.searchParams.get("state")).toBe(request.state)
      expect(Boolean(callback.searchParams.get("code")), "a code was issued").toBe(true)
      expect(callback.searchParams.has("error")).toBe(false)
    })

    test("pressing Allow without the confirmation tick comes back to the review with the reason", async ({ context, page }) => {
      const request = await pendingReview(session, `app review unticked, ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await page.getByRole("button", ALLOW).click()
      await expect(page.getByRole("alert")).toContainText("Confirm that this is what you want to share")
      expect(new URL(page.url()).pathname).toBe(request.path)
      expect(reached, "no code was issued").toEqual([])

      // The same request is still open: the person can go on from here.
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect.poll(() => reached.length).toBe(1)
      expect(Boolean(new URL(reached[0]!).searchParams.get("code")), "a code was issued").toBe(true)
    })
  })
}

// Allow is enabled before the scripts run, so a person on a slow link may press it twice. The browser sends both posts
// and drops the first answer's redirect, so the app gets its code only if the second post gets the same answer. These
// tests send the review form's own fields again, as the browser does, and read the answers themselves.
test.describe("pressing Allow twice on the review, scripts off", () => {
  test.use({ javaScriptEnabled: false })

  async function readyToPost(context: BrowserContext, page: Page, appName: string) {
    const request = await pendingReview(session, appName)
    await signIn(page)
    await page.goto(`${BASE}${request.path}`)
    await page.getByRole("checkbox", SHARE).check()
    const fields = await page.evaluate(() => {
      const form = document.getElementById("console-approval-review") as HTMLFormElement
      return [...new FormData(form).entries()].map(([name, value]) => [name, String(value)] as const)
    })
    const post = () => {
      const body = new FormData()
      for (const [name, value] of fields) body.append(name, value)
      return context.request.post(`${BASE}${request.path}`, { headers: { origin: BASE }, maxRedirects: 0, multipart: body })
    }
    return { post, request }
  }

  test("a second press after the first was answered gets the same redirect, with the same code", async ({ context, page }) => {
    const { post, request } = await readyToPost(context, page, "review pressed twice in a row")
    const first = await post()
    expect(first.status(), "the first press is answered with a redirect").toBe(303)
    const location = new URL(first.headers().location!)
    expect(location.searchParams.get("state")).toBe(request.state)
    expect(Boolean(location.searchParams.get("code")), "a code was issued").toBe(true)
    const second = await post()
    expect(second.status()).toBe(303)
    expect(second.headers().location, "the second press gets the first press's redirect").toBe(first.headers().location)
  })

  test("two presses that arrive together get one code", async ({ context, page }) => {
    const { post, request } = await readyToPost(context, page, "review pressed twice at once")
    const [a, b] = await Promise.all([post(), post()])
    expect([a.status(), b.status()]).toEqual([303, 303])
    expect(a.headers().location, "both presses get the same redirect").toBe(b.headers().location)
    const location = new URL(a.headers().location!)
    expect(location.searchParams.get("state")).toBe(request.state)
    expect(Boolean(location.searchParams.get("code")), "a code was issued").toBe(true)
  })
})

test("a confirmation ticked on the review before the scripts arrive is still there once they do", async ({ context, page }) => {
  await signIn(page)
  const request = await pendingReview(session, "app review with late scripts")
  const reached = await watchCallback(context)
  // Hold the page's script files until the person has ticked, as a slow link does.
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await context.route("**/_next/static/**/*.js", async route => {
    await held
    await route.continue()
  })
  await page.goto(`${BASE}${request.path}`, { waitUntil: "domcontentloaded" })
  await page.getByRole("checkbox", SHARE).check()
  release()
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible()
  // A review's choices cannot change, so the tick is for the choice still on screen.
  await expect(page.getByRole("checkbox", SHARE)).toBeChecked()
  await expect(page.getByRole("button", ALLOW)).toBeEnabled()
  await page.getByRole("button", ALLOW).click()
  await expect.poll(() => reached.length).toBe(1)
  expect(Boolean(new URL(reached[0]!).searchParams.get("code")), "a code was issued").toBe(true)
})

test("the permission page's HTML does not carry the request's technical text; the Technical details link opens it", async ({ page }) => {
  await signIn(page)
  const request = await pendingChallenge(session, "app with technical details")
  const response = await page.request.get(`${BASE}${request.path}`)
  expect(response.status()).toBe(200)
  const html = await response.text()
  console.log(`permission page HTML: ${Buffer.byteLength(html)} bytes, ${gzipSync(html).length} gzipped`)
  // The request as sent was a pretty-printed copy of the page's model in the HTML; its mark is a key on its own line.
  expect(html).not.toContain("&quot;reviewDigest&quot;: &quot;")

  await page.goto(`${BASE}${request.path}`)
  const link = page.getByRole("link", { name: "Technical details", exact: true })
  await expect(link).toBeVisible()
  await link.click()
  await expect(page.getByRole("heading", { name: "Technical details" })).toBeVisible()
  expect(new URL(page.url()).searchParams.get("technical")).toBe("1")
  await expect(page.locator("pre")).toContainText('"reviewDigest"')
  // The way back to the request.
  await page.getByRole("link", { name: "Permission request" }).click()
  await expect(page.getByRole("button", ALLOW)).toBeVisible()
})
