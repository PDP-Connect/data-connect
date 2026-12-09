// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: a shared browser can retain A's private source or approval after B signs in.
 * Failure: a rendered page or stale approval contains/acts on A's data as B.
 * Oracle: each B view shows B's seeded marker, omits A's marker, and the stale A
 * approval POST is refused while B's own approval succeeds.
 * Existing API tests cannot prove browser history/cache or a real form submission.
 * Runs against the E2E harness's disposable SQLite instance and loopback services.
 */
import { expect, test, type Page } from "@playwright/test"
import { createHash, randomBytes } from "node:crypto"
import { join } from "node:path"

const BASE = process.env.E2E_BASE_URL!
const AS = process.env.E2E_AS_URL!
const RS = process.env.E2E_RS_URL!
const PASSWORD_A = process.env.E2E_OWNER_PASSWORD!
const PASSWORD_B = "synthetic-household-password-2026"
const CONSENT_CALLBACK = "https://client.example.test/cb"
const BFCACHE_RESTORE_SIGNAL = "pdpp.household.pageshow.persisted"
const A_MARKERS = [
  "private to a",
  "a mailbox",
  "cin_people_a",
  "msg_a_1",
  "pending request of a",
  "approved app of a",
]
let seedDbReady = false
let seedConnectorReady = false

type JsonObject = Record<string, unknown>
type Reply = { response: Response; body: unknown }

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH,
    // Playwright disables BFCache by default; this journey verifies a real persisted restore.
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  },
})

function jsonObject(value: unknown, description: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${description} was not an object`)
  }
  return value as JsonObject
}

function requiredString(value: unknown, description: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${description} was not a non-empty string`)
  }
  return value
}

function jsonArray(value: unknown, description: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${description} was not an array`)
  return value
}

async function api(
  url: string,
  path: string,
  init: RequestInit = {}
): Promise<Reply> {
  const response = await fetch(`${url}${path}`, { redirect: "manual", ...init })
  const text = await response.text()
  let body: unknown = text
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    /* keep text */
  }
  return { response, body }
}

function cookie(response: Response, name: string): string {
  const value = response.headers
    .getSetCookie()
    .find(item => item.startsWith(`${name}=`))
  expect(value, `${name} cookie was issued`).toBeTruthy()
  return value!.split(";")[0]
}

async function csrf(url: string, path: string, cookieHeader = "") {
  const page = await fetch(`${url}${path}`, {
    headers: {
      Accept: "text/html",
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
  })
  const html = await page.text()
  const token =
    html.match(/name="_csrf" value="([^"]+)"/)?.[1] ??
    html.match(/name="csrfToken" value="([^"]+)"/)?.[1] ??
    html.match(/name="csrf_token" value="([^"]+)"/)?.[1]
  expect(token, `CSRF form token exists at ${path}`).toBeTruthy()
  const csrfCookie =
    page.headers
      .getSetCookie()
      .find(item => /(?:^|;\s*)(?:__Host-)?pdpp_owner_csrf=/.test(item)) ??
    page.headers.getSetCookie().find(item => /owner.*csrf/i.test(item))
  return {
    token: token!,
    cookie: [cookieHeader, csrfCookie?.split(";")[0]]
      .filter(Boolean)
      .join("; "),
  }
}

async function postJson(
  url: string,
  path: string,
  body: unknown,
  cookieHeader: string,
  csrfToken: string
) {
  return api(url, path, {
    method: "POST",
    headers: {
      Cookie: cookieHeader,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      ...(body as Record<string, unknown>),
      _csrf: csrfToken,
    }),
  })
}

async function signInApi(
  signInName: string,
  password: string
): Promise<string> {
  const result = await api(AS, "/owner/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ signInName, password }),
  })
  expect(result.response.status).toBeLessThan(400)
  return cookie(result.response, "pdpp_owner_session")
}

async function seedMailbox(label: "a" | "b", ownerBearer: string) {
  process.env.PDPP_DATA_DIR = process.env.E2E_DATA_DIR!
  process.env.PDPP_DB_PATH = join(process.env.E2E_DATA_DIR!, "e2e.sqlite")
  const [
    { initDb },
    { createRequestConnectorInstanceStore },
    { canonicalConnectorKey },
    { readShippedManifests },
    { registerConnector },
    { createPeopleStore },
  ] = await Promise.all([
    import("../reference-implementation/server/db.ts"),
    import("../reference-implementation/server/request-store-factories.ts"),
    import("../reference-implementation/server/connector-key.ts"),
    import("../reference-implementation/test/helpers/shipped-manifests.ts"),
    import("../reference-implementation/server/auth.ts"),
    import("../reference-implementation/server/stores/people-store.ts"),
  ])
  if (!seedDbReady) {
    initDb(process.env.PDPP_DB_PATH)
    seedDbReady = true
  }
  const manifest = readShippedManifests().find(
    entry => entry.file === "gmail.json"
  )!.manifest as { source: { id: string } } & Record<string, unknown>
  if (!seedConnectorReady) {
    await registerConnector(manifest)
    seedConnectorReady = true
  }
  const person = await createPeopleStore().findBySignInName(
    label === "a" ? "ada" : "bea"
  )
  expect(person, `seeded ${label} person exists`).toBeTruthy()
  await createRequestConnectorInstanceStore().upsert({
    connectorId: canonicalConnectorKey("gmail") ?? "gmail",
    connectorInstanceId: `cin_people_${label}`,
    createdAt: new Date().toISOString(),
    displayName: `${label} mailbox`,
    ownerSubjectId: person!.subjectId,
    sourceBinding: { kind: "test_account", label: `${label}@example.invalid` },
    sourceBindingKey: `${label}@example.invalid`,
    sourceKind: "account",
    status: "active",
    updatedAt: new Date().toISOString(),
  })
  const result = await api(
    RS,
    `/v1/ingest/messages?connector_id=gmail&connector_instance_id=cin_people_${label}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerBearer}`,
        "Content-Type": "application/x-ndjson",
      },
      body: `${JSON.stringify({ data: { id: `msg_${label}_1`, received_at: "2026-04-01T00:00:00Z", subject: `private to ${label}`, thread_id: `thread_${label}` }, emitted_at: "2026-04-01T00:00:00Z", key: `msg_${label}_1` })}\n`,
    }
  )
  expect(result.response.status, `seed ${label} mailbox`).toBeLessThan(300)
}

async function ownerBearer(sessionCookie: string): Promise<string> {
  const result = await api(AS, "/oauth/owner_bearer", {
    method: "POST",
    headers: {
      Cookie: sessionCookie,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ client_id: "dataconnect-console" }),
  })
  expect(result.response.status).toBe(200)
  const body = jsonObject(result.body, "owner bearer response")
  return requiredString(body.access_token ?? body.accessToken, "owner bearer token")
}

async function pendingConsent(asUrl: string, session: string, appName: string, ownConnection: string, otherConnection: string) {
  const registration = await api(asUrl, "/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      application_type: "web",
      client_name: appName,
      grant_types: ["authorization_code"],
      redirect_uris: [CONSENT_CALLBACK],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  })
  expect(registration.response.status, `register ${appName}`).toBe(201)
  const state = randomBytes(16).toString("base64url")
  const registrationBody = jsonObject(registration.body, `${appName} registration response`)
  const query = new URLSearchParams({
    client_id: requiredString(registrationBody.client_id, `${appName} client id`),
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"),
    code_challenge_method: "S256",
    redirect_uri: CONSENT_CALLBACK,
    response_type: "code",
    scope: "mcp",
    state,
  })
  const headers = { Accept: "application/json", Cookie: session }
  const authorize = await api(asUrl, `/oauth/authorize?${query}`, { headers })
  expect(authorize.response.status, `open ${appName} consent`).toBe(302)
  const challenge = new URL(authorize.response.headers.get("location") ?? "", asUrl).searchParams.get("challenge")
  expect(challenge, `challenge for ${appName}`).toBeTruthy()
  const encoded = encodeURIComponent(challenge!)
  const model = await api(asUrl, `/oauth/authorize/consent-challenges/${encoded}`, { headers })
  expect(model.response.status, `load ${appName} consent`).toBe(200)
  const offered = jsonArray(
    jsonObject(model.body, `${appName} consent response`).sources,
    `${appName} consent sources`
  ).map(source => requiredString(jsonObject(source, `${appName} consent source`).connectionId, "connection id"))
  expect(offered, `${appName} offers this person's source`).toContain(ownConnection)
  expect(offered, `${appName} omits the other person's source`).not.toContain(otherConnection)
  return { path: `/consent?challenge=${encoded}`, state }
}

async function openConsent(page: Page, path: string) {
  await page.goto(`${BASE}${path}`)
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible()
  await page.getByRole("checkbox", { name: "Gmail", exact: true }).check()
  const allow = page.getByRole("button", { name: "Allow", exact: true })
  await expect(allow).toBeEnabled()
  return allow
}

async function allowConsent(page: Page, path: string, state: string) {
  const allow = await openConsent(page, path)
  await Promise.all([
    page.waitForURL(url => url.href.startsWith(`${CONSENT_CALLBACK}?`)),
    allow.click(),
  ])
  const callback = new URL(page.url())
  expect(callback.searchParams.get("state")).toBe(state)
  expect(Boolean(callback.searchParams.get("code"))).toBe(true)
  expect(callback.searchParams.has("error")).toBe(false)
}

async function browserLogin(page: Page, name: string, password: string) {
  await page.goto(`${BASE}/owner/login?return_to=%2F`)
  await page.getByLabel("Sign-in name", { exact: true }).fill(name)
  await page.getByLabel("Password", { exact: true }).fill(password)
  const [response] = await Promise.all([
    page.waitForResponse(
      res =>
        res.url().includes("/owner/login") && res.request().method() === "POST"
    ),
    page.getByRole("button", { name: "Sign in" }).click(),
  ])
  expect(response.status()).toBeLessThan(400)
  await page.waitForLoadState("networkidle")
}

async function assertCurrentPrivateView(page: Page, positive: string) {
  const text = (await page.locator("main").innerText()).replace(/\s+/g, " ")
  const path = new URL(page.url()).pathname
  expect(text, `${path} must show B's own data`).toContain(positive)
  for (const marker of A_MARKERS)
    expect(text, `${path} leaked A marker ${marker}`).not.toContain(marker)
}

async function saveExploreView(page: Page, query: string, name: string) {
  await page.goto(`${BASE}/explore?q=${encodeURIComponent(query)}`)
  await page.getByRole("button", { name: "+ Save view", exact: true }).click()
  const input = page.getByRole("textbox", { name: "Name this view", exact: true })
  await input.fill(name)
  await input.press("Enter")
  await expect(page.getByRole("option", { name, exact: true })).toHaveCount(1)
}

async function signOutFromConsole(page: Page) {
  await page.goto(`${BASE}/sources`)
  await page.locator('details:visible:has(form[action="/owner/logout"]) > summary').click()
  await page.getByRole("button", { name: "Sign out", exact: true }).click()
  await page.waitForURL(/owner\/login/)
}

test("one household browser switches from A to B without retaining A's data or approval", async ({
  context,
}) => {
  expect(PASSWORD_A).toBeTruthy()

  // Establish the named admin and invite B through the real People routes.
  let login = await api(AS, "/owner/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ password: PASSWORD_A }),
  })
  const adminCookie = cookie(login.response, "pdpp_owner_session")
  let form = await csrf(AS, "/owner/login", adminCookie)
  let result = await postJson(
    AS,
    "/owner/people/first-invite",
    { signInName: "ada" },
    form.cookie,
    form.token
  )
  expect(result.response.status).toBe(200)
  login = await api(AS, "/owner/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ signInName: "ada", password: PASSWORD_A }),
  })
  const namedAdminCookie = cookie(login.response, "pdpp_owner_session")
  form = await csrf(AS, "/owner/login", namedAdminCookie)
  result = await postJson(AS, "/owner/me/name", { name: "Ada" }, form.cookie, form.token)
  expect(result.response.status).toBe(204)
  form = await csrf(AS, "/owner/login", namedAdminCookie)
  result = await postJson(
    AS,
    "/owner/people/invites",
    { name: "Bea" },
    form.cookie,
    form.token
  )
  expect(result.response.status).toBe(201)
  const inviteLink = requiredString(jsonObject(result.body, "People invite response").link, "People invite link")
  const inviteToken = new URL(inviteLink).hash
    .slice(1)
    .match(/(?:^|&)token=([^&]+)/)?.[1]
  expect(inviteToken).toBeTruthy()
  const previewCsrf = await csrf(AS, "/owner/login")
  result = await postJson(
    AS,
    "/owner/invite/preview",
    { token: decodeURIComponent(inviteToken!) },
    previewCsrf.cookie,
    previewCsrf.token
  )
  expect(result.response.status).toBe(200)
  const inviteForm = await csrf(AS, "/owner/login")
  result = await postJson(
    AS,
    "/owner/invite/accept",
    {
      token: decodeURIComponent(inviteToken!),
      name: "Bea",
      signInName: "bea",
      password: PASSWORD_B,
    },
    inviteForm.cookie,
    inviteForm.token
  )
  expect(result.response.status).toBe(201)

  const cookieA = await signInApi("ada", PASSWORD_A)
  const bearerA = await ownerBearer(cookieA)
  const cookieB = await signInApi("bea", PASSWORD_B)
  const bearerB = await ownerBearer(cookieB)
  await seedMailbox("a", bearerA)
  await seedMailbox("b", bearerB)
  const requestA = await pendingConsent(AS, cookieA, "pending request of a", "cin_people_a", "cin_people_b")
  const requestB = await pendingConsent(AS, cookieB, "pending request of b", "cin_people_b", "cin_people_a")
  const approvedA = await pendingConsent(AS, cookieA, "approved app of a", "cin_people_a", "cin_people_b")

  await context.route(url => `${url.origin}${url.pathname}` === CONSENT_CALLBACK, route =>
    route.fulfill({ contentType: "text/plain", body: "Test app callback" })
  )
  const pageA = await context.newPage()
  await browserLogin(pageA, "ada", PASSWORD_A)
  await pageA.goto(`${BASE}/sources`, { waitUntil: "networkidle" })
  const initialAText = await pageA.locator("main").innerText()
  expect(
    initialAText,
    "A's sources view has its own positive control"
  ).toContain("a mailbox")

  const approvalPage = await context.newPage()
  await allowConsent(approvalPage, approvedA.path, approvedA.state)
  const originalAllow = await openConsent(approvalPage, requestA.path)
  const savedViewPage = await context.newPage()
  const aView = "Ada saved Explore view"
  const bView = "Bea saved Explore view"
  await saveExploreView(savedViewPage, "private to a", aView)
  await savedViewPage.goto(`${BASE}/explore`)
  await savedViewPage.getByRole("combobox", { name: "View", exact: true }).selectOption({ label: aView })
  await expect(savedViewPage).toHaveURL(/saved_view_scope=/)
  const rememberedAView = savedViewPage.url()
  const filter = savedViewPage.getByRole("combobox", { name: "Search or filter", exact: true })
  await filter.fill("private to a after:2025-01-01")
  await filter.press("Enter")
  await expect(savedViewPage).toHaveURL(/since=/)
  expect(new URL(savedViewPage.url()).searchParams.get("saved_view_scope")).toBe(
    new URL(rememberedAView).searchParams.get("saved_view_scope")
  )
  const derivedAView = savedViewPage.url()
  await savedViewPage.evaluate(() => localStorage.setItem("household-test-unrelated", "retained"))
  const cacheRestorePage = await context.newPage()
  await cacheRestorePage.addInitScript((signal: string) => {
    window.addEventListener("pageshow", event => {
      sessionStorage.setItem(signal, String(event.persisted))
    })
  }, BFCACHE_RESTORE_SIGNAL)
  await cacheRestorePage.goto(rememberedAView)
  await expect(cacheRestorePage.getByRole("option", { name: aView, exact: true })).toHaveCount(1)
  let holdRestoredAccountRead = false
  let restoredAccountReadPending = false
  let releaseRestoredAccountRead = () => {}
  const restoredAccountReadGate = new Promise<void>(resolve => {
    releaseRestoredAccountRead = resolve
  })
  await cacheRestorePage.route(
    url => url.pathname === "/owner/sessions" && url.searchParams.get("view") === "account",
    async route => {
      if (!holdRestoredAccountRead) return route.continue()
      holdRestoredAccountRead = false
      restoredAccountReadPending = true
      await restoredAccountReadGate
      await route.continue()
    }
  )
  await cacheRestorePage.route("https://household-restore.example.test/away", route =>
    route.fulfill({ contentType: "text/html", body: "Away from Explore" })
  )
  await cacheRestorePage.evaluate((signal: string) => sessionStorage.removeItem(signal), BFCACHE_RESTORE_SIGNAL)
  await cacheRestorePage.goto("https://household-restore.example.test/away")
  let accountCheckPending = false
  let releaseAccountCheck = () => {}
  const waitForRelease = new Promise<void>(resolve => { releaseAccountCheck = resolve })
  await savedViewPage.route(url => url.pathname === "/owner/sessions" && url.searchParams.get("view") === "account", async route => {
    accountCheckPending = true
    await waitForRelease
    await route.continue()
  })
  const signOutPage = await context.newPage()
  try {
    await signOutFromConsole(signOutPage)
    await expect(savedViewPage.getByRole("option", { name: aView, exact: true })).toHaveCount(0)
    await expect(savedViewPage).toHaveURL(`${BASE}/explore`)
    await browserLogin(signOutPage, "bea", PASSWORD_B)
    await savedViewPage.bringToFront()
    await expect.poll(() => accountCheckPending).toBe(true)
    await expect(savedViewPage.getByRole("option", { name: aView, exact: true })).toHaveCount(0)
    await expect(savedViewPage.getByRole("link", { name: "Sign in", exact: true })).toBeVisible()
    await saveExploreView(signOutPage, "private to b", bView)
    await expect(signOutPage.getByRole("option", { name: aView, exact: true })).toHaveCount(0)
    holdRestoredAccountRead = true
    await cacheRestorePage.goBack({ waitUntil: "commit" })
    await expect
      .poll(() => cacheRestorePage.evaluate((signal: string) => sessionStorage.getItem(signal), BFCACHE_RESTORE_SIGNAL))
      .not.toBeNull()
    const restoreState = await cacheRestorePage.evaluate((signal: string) => {
      const navigation = performance.getEntriesByType("navigation")[0] as
        | (PerformanceNavigationTiming & { notRestoredReasons?: unknown })
        | undefined
      const reasons = navigation?.notRestoredReasons
      const reasonDetails =
        typeof reasons === "object" && reasons !== null
          ? (reasons as { reasons?: unknown }).reasons
          : undefined
      return {
        persisted: sessionStorage.getItem(signal) === "true",
        notRestoredReasonsSupported: navigation !== undefined && "notRestoredReasons" in navigation,
        notRestoredReasonCount: Array.isArray(reasonDetails) ? reasonDetails.length : null,
      }
    }, BFCACHE_RESTORE_SIGNAL)
    console.info(
      `[household-switch] Explore restore pageshow.persisted=${restoreState.persisted} notRestoredReasonsSupported=${restoreState.notRestoredReasonsSupported} reasonCount=${restoreState.notRestoredReasonCount}`
    )
    expect(
      restoreState.persisted,
      `Explore did not return from BFCache; Chromium notRestoredReasonsSupported=${restoreState.notRestoredReasonsSupported} reasonCount=${restoreState.notRestoredReasonCount}`
    ).toBe(true)
    await expect.poll(() => restoredAccountReadPending).toBe(true)
    await expect(cacheRestorePage.getByRole("option", { name: aView, exact: true })).toHaveCount(0)
    await expect(cacheRestorePage.getByRole("combobox", { name: "View", exact: true })).toHaveCount(0)
    await expect(cacheRestorePage.locator("main")).not.toContainText("private to a")
    releaseRestoredAccountRead()
    await expect(cacheRestorePage).toHaveURL(`${BASE}/explore`)
    await expect(cacheRestorePage.getByRole("option", { name: aView, exact: true })).toHaveCount(0)
    await cacheRestorePage.getByRole("combobox", { name: "View", exact: true }).selectOption({ label: bView })
    await expect(cacheRestorePage).toHaveURL(/saved_view_scope=/)
    await assertCurrentPrivateView(cacheRestorePage, "private to b")
  } finally {
    releaseAccountCheck()
    releaseRestoredAccountRead()
  }
  await expect(savedViewPage.locator('form[action="/owner/logout"]').first()).toBeAttached()
  await expect(savedViewPage).toHaveURL(`${BASE}/explore`)
  await expect(savedViewPage.getByRole("option", { name: aView, exact: true })).toHaveCount(0)
  expect(await savedViewPage.evaluate(() => localStorage.getItem("household-test-unrelated"))).toBe("retained")
  await savedViewPage.goto(rememberedAView)
  await expect(savedViewPage).toHaveURL(`${BASE}/explore`)
  await savedViewPage.goto(derivedAView)
  await expect(savedViewPage).toHaveURL(`${BASE}/explore`)
  await expect(savedViewPage.getByRole("option", { name: aView, exact: true })).toHaveCount(0)
  await pageA.goBack({ waitUntil: "networkidle" })
  await pageA.goForward({ waitUntil: "networkidle" })
  await assertCurrentPrivateView(pageA, "b mailbox")
  await originalAllow.click()
  await expect(approvalPage.getByRole("alert")).toContainText(/no longer|nothing was shared/i)
  expect(new URL(approvalPage.url()).pathname).toBe("/consent")

  const approvalB = await context.newPage()
  await allowConsent(approvalB, requestB.path, requestB.state)

  const surfaces = [
    { path: "/explore?q=private%20to%20b", positive: "private to b" },
    { path: "/sources", positive: "b mailbox" },
    { path: "/grants", positive: "pending request of b" },
    { path: "/search?q=private%20to%20b", positive: "private to b" },
  ]
  for (const { path, positive } of surfaces) {
    await signOutPage.goto(`${BASE}${path}`, { waitUntil: "networkidle" })
    await assertCurrentPrivateView(signOutPage, positive)
    await signOutPage.reload({ waitUntil: "networkidle" })
    await assertCurrentPrivateView(signOutPage, positive)
  }
  await signOutPage.goBack({ waitUntil: "networkidle" })
  await assertCurrentPrivateView(signOutPage, "pending request of b")

  await expect(signOutPage.getByRole("option", { name: aView, exact: true })).toHaveCount(0)
  await signOutFromConsole(signOutPage)
  await browserLogin(signOutPage, "ada", PASSWORD_A)
  await signOutPage.goto(`${BASE}/explore`)
  await expect(signOutPage.getByRole("option", { name: aView, exact: true })).toHaveCount(1)
  await expect(signOutPage.getByRole("option", { name: bView, exact: true })).toHaveCount(0)
})
