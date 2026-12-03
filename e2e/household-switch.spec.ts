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
import { join } from "node:path"

const BASE = process.env.E2E_BASE_URL!
const AS = process.env.E2E_AS_URL!
const RS = process.env.E2E_RS_URL!
const PASSWORD_A = process.env.E2E_OWNER_PASSWORD!
const PASSWORD_B = "synthetic-household-password-2026"
const A_MARKERS = [
  "private to a",
  "a mailbox",
  "cin_people_a",
  "msg_a_1",
  "pending request of a",
  "approved app of a",
]
const B_MARKERS = ["private to b", "b mailbox", "cin_people_b", "msg_b_1"]
let seedDbReady = false

type Reply = { response: Response; body: any }

async function api(
  url: string,
  path: string,
  init: RequestInit = {}
): Promise<Reply> {
  const response = await fetch(`${url}${path}`, { redirect: "manual", ...init })
  const text = await response.text()
  let body: any = text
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
  await registerConnector(manifest)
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
  return result.body.access_token ?? result.body.accessToken
}

async function pendingConsent(instanceId: string, purpose: string) {
  const { readShippedManifests } =
    await import("../reference-implementation/test/helpers/shipped-manifests.ts")
  const manifest = readShippedManifests().find(
    entry => entry.file === "gmail.json"
  )!.manifest as { source: { id: string } }
  const result = await api(AS, "/oauth/par", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_id: "longview",
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: purpose,
          source: { id: manifest.source.id, kind: "connector" },
          streams: [
            {
              fields: ["id", "received_at", "subject"],
              instance_ids: [instanceId],
              name: "messages",
            },
          ],
          type: "https://pdpp.dev/data-access",
        },
      ],
    }),
  })
  expect(result.response.status, `create ${purpose} consent`).toBe(201)
  return result.body.request_uri as string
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

async function assertPrivateView(page: Page, path: string, positive?: string) {
  await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" })
  let text = (await page.locator("main").innerText()).replace(/\s+/g, " ")
  expect(text, `${path} must render visible content`).not.toBe("")
  if (positive)
    expect(text, `${path} must show B's own marker ${positive}`).toContain(
      positive
    )
  for (const marker of A_MARKERS)
    expect(text, `${path} leaked A marker ${marker}`).not.toContain(marker)
  return text
}

async function assertCurrentPrivateView(page: Page, positive: string) {
  const text = (await page.locator("main").innerText()).replace(/\s+/g, " ")
  expect(text, "restored browser-history page must render content").not.toBe("")
  expect(
    text,
    "restored browser-history page must show B's own data"
  ).toContain(positive)
  for (const marker of A_MARKERS)
    expect(text, `browser history leaked A marker ${marker}`).not.toContain(
      marker
    )
}

test("one household browser switches from A to B without retaining A's data or approval", async ({
  browser,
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
  result = await postJson(
    AS,
    "/owner/people/invites",
    { name: "Bea" },
    form.cookie,
    form.token
  )
  expect(result.response.status).toBe(201)
  const inviteToken = new URL(result.body.link).hash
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
  const requestA = await pendingConsent("cin_people_a", "pending request of a")
  const requestB = await pendingConsent("cin_people_b", "pending request of b")

  const context = await browser.newContext()
  const pageA = await context.newPage()
  await browserLogin(pageA, "ada", PASSWORD_A)
  await pageA.goto(`${BASE}/sources`, { waitUntil: "networkidle" })
  const initialAText = await pageA.locator("main").innerText()
  expect(
    initialAText,
    "A's sources view has its own positive control"
  ).toContain("a mailbox")

  // Keep A's actual approval form open with its CSRF value while signing out in
  // a second tab. The shared browser context then submits that stale form as B.
  const approvalPage = await context.newPage()
  await approvalPage.goto(
    `${BASE}/consent?request_uri=${encodeURIComponent(requestA)}`
  )
  await approvalPage.getByRole("button", { name: /allow/i }).click()
  await approvalPage.waitForLoadState("networkidle")
  const signOutPage = await context.newPage()
  await signOutPage.goto(`${BASE}/owner/login`)
  await signOutPage.getByRole("button", { name: "Sign out" }).click()
  await signOutPage.waitForURL(/owner\/login/)
  await browserLogin(signOutPage, "bea", PASSWORD_B)
  await pageA.goBack({ waitUntil: "networkidle" })
  await pageA.goForward({ waitUntil: "networkidle" })
  await assertCurrentPrivateView(pageA, "b mailbox")
  const staleSubmit = approvalPage
    .locator('form[action="/consent/approve"] button[type="submit"]')
    .first()
  await expect(staleSubmit).toBeVisible()
  const [staleResponse] = await Promise.all([
    approvalPage.waitForResponse(
      response =>
        response.url().includes("/consent/approve") &&
        response.request().method() === "POST"
    ),
    staleSubmit.click(),
  ])
  expect(
    staleResponse.status(),
    "A's stale approval must be refused after B signs in"
  ).toBeGreaterThanOrEqual(400)

  const approvalB = await context.newPage()
  await approvalB.goto(
    `${BASE}/consent?request_uri=${encodeURIComponent(requestB)}`
  )
  await approvalB.getByRole("button", { name: /allow/i }).click()
  await approvalB.waitForLoadState("networkidle")
  const finalAllow = approvalB
    .locator('form[action="/consent/approve"] button[type="submit"]')
    .first()
  await expect(finalAllow).toBeVisible()
  const [approvedResponse] = await Promise.all([
    approvalB.waitForResponse(
      response =>
        response.url().includes("/consent/approve") &&
        response.request().method() === "POST"
    ),
    finalAllow.click(),
  ])
  expect(
    approvedResponse.status(),
    "B's own consent approval succeeds"
  ).toBeLessThan(400)

  const surfaces = [
    { path: "/explore?q=private%20to%20b", positive: "private to b" },
    { path: "/sources", positive: "b mailbox" },
    { path: "/grants", positive: "pending request of b" },
    { path: "/search?q=msg_b_1", positive: "msg_b_1" },
  ]
  for (const { path, positive } of surfaces) {
    await assertPrivateView(signOutPage, path, positive)
    await signOutPage.reload({ waitUntil: "networkidle" })
    await assertPrivateView(signOutPage, path, positive)
  }
  await signOutPage.goBack({ waitUntil: "networkidle" })
  const backText = await signOutPage.locator("main").innerText()
  expect(
    backText,
    "browser back retains B's own grant as a positive control"
  ).toContain("pending request of b")
  for (const marker of A_MARKERS)
    expect(backText, `back navigation leaked ${marker}`).not.toContain(marker)
  await context.close()
})
