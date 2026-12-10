// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: a person who has no data sources yet is asked to allow an app, or the permission page is served to a browser whose
 * scripts have not loaded, and the page says things that are not true there.
 * Failure: the page offers nothing to do when there are no data sources, or shows counts, a reason for a button, and
 * boxes drawn switched off that only a script can make true or change.
 * Oracle: with no data source of the signed-in person's own the page says there is nothing to allow, offers "Add a data
 * source" in a new tab and "Don’t allow", and has no Allow; when a source arrives and the page is read again (on focus
 * with scripts, on reload without) it can be ticked and allowed, and another person's sources never count. The page
 * as served, with scripts off or with the page's script files blocked, has no counter, no "Tick at least one" reason
 * and no box switched off; the server refuses an Allow with nothing ticked or without the person's own tick.
 * Existing unit tests render the page in one process; they cannot show what a browser is served and does.
 * Runs against the E2E harness's disposable SQLite instance and loopback services. It runs before the household spec
 * (which names the first person and turns the password-only sign-in into a named one).
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test"
import { createHash, randomBytes } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { join } from "node:path"

const BASE = process.env.E2E_BASE_URL!
const AS = process.env.E2E_AS_URL!
const PASSWORD = process.env.E2E_OWNER_PASSWORD!
const CALLBACK = "https://client.example.test/cb"
const CONNECTION = "cin_consent_without_scripts"
const MULTI_CONNECTION = "cin_consent_without_scripts_multi"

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

/** Strava (one type of data) and Fitbit (several) as the data sources of one person. */
async function seedSources(person: string) {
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
    ownerSubjectId: person,
    sourceBinding: { kind: "test_account", label: "runner@example.invalid" },
    sourceBindingKey: "runner@example.invalid",
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  })
  // A source with several types of data, so a tick on the source stands for more than one.
  const fitbit = readShippedManifests().find(entry => entry.file === "fitbit.json")!.manifest as Record<string, unknown>
  await registerConnector(fitbit)
  await createRequestConnectorInstanceStore().upsert({
    connectorId: canonicalConnectorKey("fitbit") ?? "fitbit",
    connectorInstanceId: MULTI_CONNECTION,
    createdAt: now,
    displayName: "Fitbit",
    ownerSubjectId: person,
    sourceBinding: { kind: "test_account", label: "walker@example.invalid" },
    sourceBindingKey: "walker@example.invalid",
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
  return { clientId: String(registration.body.client_id), path: `/consent?challenge=${encodeURIComponent(challenge!)}`, state }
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

/** One source's own row: the innermost section that names it, not the list of every source. */
function sourceRow(page: Page, source: string) {
  return page.locator("section").filter({ hasText: source }).filter({ hasNot: page.locator("section") })
}

/** The boxes of one source's types of data: each is a choice of its own. */
function kindBoxes(page: Page, source: string) {
  return sourceRow(page, source).locator('input[type="checkbox"][name="stream"]')
}

/** Tick the types of data of a source one by one, as a page without scripts needs: the source's own box chooses none. */
async function tickKinds(page: Page, source: string, leave: readonly string[] = []) {
  // For its first second the page holds the lists of types out of sight, so a page whose scripts come at once never
  // flashes them. A page with no script to run draws no frame for that second to pass, so let it pass here.
  await page.waitForTimeout(1200)
  for (const box of await kindBoxes(page, source).all()) {
    if (!leave.includes((await box.getAttribute("value")) ?? "")) await box.check()
  }
}

/** The types of data the app was granted (a grant per source), read from the instance's own store, as `source/type`. */
function grantedKinds(clientId: string): string[] {
  const store = new DatabaseSync(join(process.env.E2E_DATA_DIR!, "e2e.sqlite"), { readOnly: true })
  try {
    const rows = store.prepare("SELECT grant_json FROM grants WHERE client_id = ?").all(clientId) as { grant_json: string }[]
    return rows
      .flatMap(row => {
        const grant = JSON.parse(row.grant_json) as { source?: { id: string }; streams?: { name: string }[] }
        return (grant.streams ?? []).map(stream => `${grant.source?.id.split("/").pop()}/${stream.name}`)
      })
      .sort()
  } finally {
    store.close()
  }
}

const ALLOW = { name: "Allow", exact: true } as const
const DENY = { name: "Don’t allow", exact: true } as const
const SHARE = { name: "This is what I want to share.", exact: true } as const


/** Whose the two data sources are. Moving them is how a person comes to have none of their own, or to gain one. */
function giveSourcesTo(person: string) {
  const store = new DatabaseSync(join(process.env.E2E_DATA_DIR!, "e2e.sqlite"))
  try {
    store.exec("PRAGMA busy_timeout = 10000")
    store
      .prepare("UPDATE connector_instances SET owner_subject_id = ? WHERE connector_instance_id IN (?, ?)")
      .run(person, CONNECTION, MULTI_CONNECTION)
  } finally {
    store.close()
  }
}

const EMPTY = "You have no data sources yet, so there is nothing to allow. Add one, then come back to this page."

let session: string
test.beforeAll(async () => {
  await seedSources("owner_local")
  session = await ownerSession()
})
// Other specs in this run read the same two sources as the signed-in person's own.
test.afterAll(() => giveSourcesTo("owner_local"))

// The two ways a page's scripts do not arrive, and the ordinary page with them.
const MODES = ["scripts off", "script files blocked", "scripts running"] as const

for (const mode of MODES) {
  test.describe(`the permission page of a person with no data sources, ${mode}`, () => {
    test.use({ javaScriptEnabled: mode !== "scripts off" })

    test.beforeEach(async ({ context, page }) => {
      // Both sources exist, but they are another person's: only the signed-in person's own sources count.
      giveSourcesTo("owner_other_person")
      if (mode === "script files blocked") await context.route("**/_next/static/**", route => route.abort())
      await signIn(page)
    })

    test("says there is nothing to allow, and offers to add a source in a new tab or to refuse", async ({ context, page }) => {
      const request = await pendingRequest(session, `app without sources, ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await expect(page.getByText(EMPTY, { exact: true })).toBeVisible()
      await expect(page.getByRole("button", ALLOW)).toHaveCount(0)
      await expect(page.getByText("Tick at least one data source.")).toHaveCount(0)
      const add = page.getByRole("link", { name: "Add a data source", exact: true })
      await expect(add).toHaveAttribute("href", "/data-sources/add")
      await expect(add).toHaveAttribute("target", "_blank")
      await page.getByRole("button", DENY).click()
      await expect.poll(() => reached.length, { message: "the app's callback was reached" }).toBe(1)
      const refusal = new URL(reached[0]!)
      expect(refusal.searchParams.get("error")).toBe("access_denied")
      expect(refusal.searchParams.has("code"), "no code was issued").toBe(false)
    })

    test("a source that arrives is on the page when it is shown again, and can be ticked and allowed", async ({ context, page }) => {
      const request = await pendingRequest(session, `app waiting for a source, ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await expect(page.getByText(EMPTY, { exact: true })).toBeVisible()
      // The person adds a source in the other tab.
      giveSourcesTo("owner_local")
      if (mode === "scripts running") {
        // Coming back to the tab is a focus; no timer reads the page.
        await expect(page.locator('[data-hydrated="true"]')).toBeVisible()
        await page.evaluate(() => window.dispatchEvent(new Event("focus")))
      } else {
        // Nothing runs in this page to read it again: the person comes back to the page, as the words say.
        await page.reload()
      }
      await expect(page.getByText("Strava", { exact: true }).first()).toBeVisible()
      await expect(page.getByText(EMPTY, { exact: true })).toHaveCount(0)
      if (mode === "scripts running") await page.getByRole("checkbox", { name: "Strava", exact: true }).check()
      else await tickKinds(page, "Strava")
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect.poll(() => reached.length, { message: "the app's callback was reached" }).toBe(1)
      expect(Boolean(new URL(reached[0]!).searchParams.get("code")), "a code was issued").toBe(true)
      expect(grantedKinds(request.clientId)).toEqual(["strava/activities"])
    })
  })
}

for (const mode of ["scripts off", "script files blocked"] as const) {
  test.describe(`the permission page as served, ${mode}`, () => {
    test.use({ javaScriptEnabled: mode !== "scripts off" })

    test.beforeEach(async ({ context, page }) => {
      giveSourcesTo("owner_local")
      if (mode === "script files blocked") await context.route("**/_next/static/**", route => route.abort())
      await signIn(page)
    })

    test("has no counter, no reason for Allow, and no box drawn switched off", async ({ page }) => {
      const request = await pendingRequest(session, `app served plain, ${mode}`)
      await page.goto(`${BASE}${request.path}`)
      await expect(page.getByRole("button", ALLOW)).toBeEnabled()
      // Wait out the first second, in which the page holds its lists out of sight (no frame is drawn without scripts).
      await page.waitForTimeout(1200)
      const body = await page.locator("body").innerText()
      expect(body, "no count of ticked types").not.toMatch(/\d+\s+of\s+\d+\s+types?\s+of\s+data/)
      expect(body, "no reason for a button").not.toContain("Tick at least one data source.")
      expect(body, "no choice that needs a script").not.toMatch(/Select all|Clear|Show types of data/)
      expect(await page.locator("input:disabled").count(), "no box drawn switched off").toBe(0)
      expect(await page.locator("button:disabled").count(), "no button drawn switched off").toBe(0)
      // The types of data are there to tick, each by its own box.
      expect(await kindBoxes(page, "Strava").count()).toBeGreaterThan(0)
    })

    test("the server refuses an Allow with nothing ticked, or without the tick, and returns the page with the reason", async ({ context, page }) => {
      const request = await pendingRequest(session, `app refused by the server, ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect(page.getByRole("alert")).toContainText("Tick at least one data source.")
      await page.waitForTimeout(1200)
      await tickKinds(page, "Strava")
      await page.getByRole("button", ALLOW).click()
      await expect(page.getByRole("alert")).toContainText("Confirm that this is what you want to share")
      expect(reached, "no code was issued").toEqual([])
    })
  })
}
