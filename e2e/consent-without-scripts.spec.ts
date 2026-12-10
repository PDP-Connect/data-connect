// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: on a slow link the permission page's scripts do not load, and the person cannot approve anything.
 * Failure: Allow stays greyed in the HTML and a tick changes nothing, so the page is stuck on
 * "Tick at least one data source." with no way forward.
 * Oracle: with scripts off, or with the page's script files blocked, ticking a source and pressing Allow reaches the
 * app's callback with a code; pressing Allow with nothing ticked comes back to this page with the reason and no code;
 * pressing Allow twice before anything answers still gives the app the one code; Don’t allow sends the app a refusal,
 * and a copy of the page left open cannot allow the request afterwards. A link whose request has expired, was already
 * answered, was never issued, or is missing from the address shows a heading and the next step as text, not an empty page.
 * Existing unit tests render the page in one process; they cannot show what a browser does when the scripts never arrive.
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
  // A source with several types of data, so a tick on the source stands for more than one.
  const fitbit = readShippedManifests().find(entry => entry.file === "fitbit.json")!.manifest as Record<string, unknown>
  await registerConnector(fitbit)
  await createRequestConnectorInstanceStore().upsert({
    connectorId: canonicalConnectorKey("fitbit") ?? "fitbit",
    connectorInstanceId: MULTI_CONNECTION,
    createdAt: now,
    displayName: "Fitbit",
    ownerSubjectId: "owner_local",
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

    test("ticking a type of data and pressing Allow reaches the app with a code", async ({ context, page }) => {
      const request = await pendingRequest(session, `app with ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await expect(page.getByRole("button", ALLOW)).toBeEnabled()
      await tickKinds(page, "Strava")
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect.poll(() => reached.length, { message: "the app's callback was reached" }).toBe(1)
      const callback = new URL(reached[0]!)
      expect(callback.searchParams.get("state")).toBe(request.state)
      expect(Boolean(callback.searchParams.get("code")), "a code was issued").toBe(true)
      expect(callback.searchParams.has("error")).toBe(false)
    })

    test("on first paint the types of data and Allow are drawn, and Allow works only while they are", async ({ page }) => {
      const request = await pendingRequest(session, `app first paint, ${mode}`)
      // Read the page as soon as it is parsed, before anything has had a second to change it.
      await page.goto(`${BASE}${request.path}`, { waitUntil: "domcontentloaded" })
      const seen = await page.evaluate(() => {
        // Not hidden by what a style can do to a page before its scripts run: visibility, opacity, or an animation of either.
        const unhidden = (element: Element) => {
          const style = getComputedStyle(element)
          return style.visibility === "visible" && Number(style.opacity) === 1 && element.getAnimations().length === 0
        }
        // A box is drawn if it has size and neither it nor any row around it is hidden. A wrapper may have no box of its own.
        const drawn = (element: Element) => {
          const box = element.getBoundingClientRect()
          if (box.width <= 0 || box.height <= 0) return false
          for (let node: Element | null = element; node; node = node.parentElement) if (!unhidden(node)) return false
          return true
        }
        const allow = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Allow")
        if (!allow) return null
        // elementFromPoint reads only what is in view.
        allow.scrollIntoView({ block: "center" })
        const at = allow.getBoundingClientRect()
        return {
          kinds: [...document.querySelectorAll('input[type="checkbox"][name="stream"]')].map(drawn),
          allowDrawn: drawn(allow),
          allowOperable: !allow.disabled,
          pointerReachesAllow: document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2) === allow,
        }
      })
      expect(seen, "the page has an Allow button").not.toBeNull()
      expect(seen!.kinds.length, "the source offers several types of data").toBeGreaterThan(1)
      expect(seen!.kinds.every(Boolean), "every type of data is drawn as served").toBe(true)
      expect(seen!.allowDrawn, "Allow is drawn as served").toBe(true)
      expect(seen!.pointerReachesAllow, "the pointer reaches Allow").toBe(true)
      // Allow may be pressed, or tabbed to, only while the types it sends are in view.
      expect(!seen!.allowOperable || (seen!.allowDrawn && seen!.kinds.every(Boolean)), "Allow is operable only when the types are drawn").toBe(true)
    })

    test("what the app is granted is exactly the types of data the person left ticked", async ({ context, page }) => {
      const request = await pendingRequest(session, `app with several types, ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      const fitbit = sourceRow(page, "Fitbit")
      // The lists cannot be opened without the page's scripts, so every type shows before Allow is pressed.
      const kinds = kindBoxes(page, "Fitbit")
      await expect.poll(() => kinds.count(), { message: "the source offers several types of data" }).toBeGreaterThan(1)
      for (const kind of await kinds.all()) await expect(kind).toBeVisible()
      const names = await kinds.evaluateAll(boxes => boxes.map(box => (box as HTMLInputElement).value))
      // One type is left unticked, whatever the source's own box says: "Anything you leave unticked stays private".
      const left = names[0]!
      const source = fitbit.getByRole("checkbox", { name: "Fitbit", exact: true })
      if ((await source.count()) > 0 && (await source.isEnabled())) await source.check()
      await tickKinds(page, "Fitbit", [left])
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect.poll(() => reached.length, { message: "the app's callback was reached" }).toBe(1)
      expect(Boolean(new URL(reached[0]!).searchParams.get("code")), "a code was issued").toBe(true)
      // A kind's id ends in its name; the grant names it by source and name.
      const granted = grantedKinds(request.clientId)
      const asGranted = (id: string) => `fitbit/${id.slice(id.lastIndexOf(":") + 1)}`
      expect(granted, "the type left unticked was not granted").not.toContain(asGranted(left))
      expect(granted, "every type left ticked, and nothing else, was granted").toEqual(names.filter(id => id !== left).map(asGranted).sort())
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
      await tickKinds(page, "Strava")
      await page.getByRole("checkbox", SHARE).check()
      await page.getByRole("button", ALLOW).click()
      await expect.poll(() => reached.length).toBe(1)
    })

    test("pressing Allow without the confirmation tick comes back with the reason", async ({ context, page }) => {
      const request = await pendingRequest(session, `app without confirmation, ${mode}`)
      const reached = await watchCallback(context)
      await page.goto(`${BASE}${request.path}`)
      await tickKinds(page, "Strava")
      await page.getByRole("button", ALLOW).click()
      await expect(page.getByRole("alert")).toContainText("Confirm that this is what you want to share")
      expect(reached, "no code was issued").toEqual([])
    })

    test("pressing Don’t allow sends the app a refusal, and a copy of the page left open cannot allow it afterwards", async ({ context, page }) => {
      const request = await pendingRequest(session, `app refused, ${mode}`)
      const reached = await watchCallback(context)
      // A second copy of the page, drawn before the refusal.
      const other = await context.newPage()
      await other.goto(`${BASE}${request.path}`)
      await page.goto(`${BASE}${request.path}`)
      await page.getByRole("button", DENY).click()
      await expect.poll(() => reached.length, { message: "the app's callback was reached" }).toBe(1)
      const refusal = new URL(reached[0]!)
      expect(refusal.searchParams.get("state")).toBe(request.state)
      expect(refusal.searchParams.get("error")).toBe("access_denied")
      expect(refusal.searchParams.has("code"), "no code was issued").toBe(false)

      await tickKinds(other, "Strava")
      await other.getByRole("checkbox", SHARE).check()
      await other.getByRole("button", ALLOW).click()
      // The request is gone: this copy is not sent to the app, and no code was issued for it.
      await other.waitForLoadState("networkidle")
      expect(other.url().startsWith(`${CALLBACK}`), "this copy was not sent to the app").toBe(false)
      expect(reached, "only the refusal reached the app").toHaveLength(1)
    })
  })
}

// A person on a slow link, with no script to grey Allow, presses it again. The browser sends both posts and drops the
// first answer's redirect, so the app gets its code only if the second post gets the same answer. These tests send the
// form's own fields again, as the browser does, and read the answers themselves.
test.describe("pressing Allow twice, scripts off", () => {
  test.use({ javaScriptEnabled: false })

  /** The permission page with a source and the confirmation ticked, and its form as the browser would post it. */
  async function readyToPost(context: BrowserContext, page: Page, appName: string) {
    const request = await pendingRequest(session, appName)
    await signIn(page)
    await page.goto(`${BASE}${request.path}`)
    await tickKinds(page, "Strava")
    await page.getByRole("checkbox", SHARE).check()
    const fields = await page.evaluate(() => {
      const form = document.getElementById("console-consent-pick") as HTMLFormElement
      return [...new FormData(form).entries()].map(([name, value]) => [name, String(value)] as const)
    })
    const post = (change: (sent: typeof fields) => typeof fields = sent => sent) => {
      const body = new FormData()
      for (const [name, value] of change(fields)) body.append(name, value)
      return context.request.post(`${BASE}${request.path}`, { headers: { origin: BASE }, maxRedirects: 0, multipart: body })
    }
    return { post, request }
  }

  test("a second press after the first was answered gets the same redirect, with the same code", async ({ context, page }) => {
    const { post, request } = await readyToPost(context, page, "app pressed twice in a row")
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
    const { post, request } = await readyToPost(context, page, "app pressed twice at once")
    const [a, b] = await Promise.all([post(), post()])
    expect([a.status(), b.status()]).toEqual([303, 303])
    expect(a.headers().location, "both presses get the same redirect").toBe(b.headers().location)
    const location = new URL(a.headers().location!)
    expect(location.searchParams.get("state")).toBe(request.state)
    expect(Boolean(location.searchParams.get("code")), "a code was issued").toBe(true)
  })

  test("a press with other ticks after the first was answered is refused", async ({ context, page }) => {
    const { post } = await readyToPost(context, page, "app pressed twice with other ticks")
    expect((await post()).status()).toBe(303)
    // The same page and request, but the confirmation is not ticked: not the press that was answered.
    const other = await post(sent => sent.filter(([name]) => name !== "confirm_reviewed_decision"))
    expect(other.headers().location ?? "", "no code for a different press").not.toContain("code=")
  })
})

/** Age a parked request past its end, as time does. The page's AS then answers for it as for any request that is gone. */
function letRequestRunOut(path: string) {
  const challenge = new URL(path, BASE).searchParams.get("challenge")!
  const store = new DatabaseSync(join(process.env.E2E_DATA_DIR!, "e2e.sqlite"))
  try {
    store.exec("PRAGMA busy_timeout = 5000")
    const changed = store
      .prepare("UPDATE consent_challenges SET expires_at = ? WHERE id = ? AND status = 'pending'")
      .run(new Date(Date.now() - 60_000).toISOString(), challenge).changes
    expect(changed, "the pending request was aged").toBe(1)
  } finally {
    store.close()
  }
}

// An approval link that is expired, already answered, or unknown reaches the person with scripts off: they must be told, in text.
// The AS answers all three the same way, so the page says one plain thing for all three and does not guess which it was.
test.describe("a request that is gone, scripts off", () => {
  test.use({ javaScriptEnabled: false })

  const GONE = "This request couldn’t be loaded."
  const NEXT_STEP = "Go back to the app and connect again."

  /** The page says what happened and what to do, in text, and is not the framework's empty error page. */
  async function expectToldInText(page: Page) {
    await expect(page.getByRole("heading", { name: GONE, exact: true })).toBeVisible()
    await expect(page.locator("main")).toContainText(NEXT_STEP)
    await expect(page.locator("#__next_error__")).toHaveCount(0)
    await expect(page.getByRole("button", ALLOW)).toHaveCount(0)
  }

  test.beforeEach(async ({ page }) => {
    await signIn(page)
  })

  test("a request that has expired says it could not be loaded and what to do next", async ({ page }) => {
    const request = await pendingRequest(session, "app that expired, scripts off")
    letRequestRunOut(request.path)
    await page.goto(`${BASE}${request.path}`)
    await expectToldInText(page)
  })

  test("a request that was already answered says it could not be loaded and what to do next", async ({ context, page }) => {
    const request = await pendingRequest(session, "app already answered, scripts off")
    const reached = await watchCallback(context)
    await page.goto(`${BASE}${request.path}`)
    await page.getByRole("button", DENY).click()
    await expect.poll(() => reached.length, { message: "the app's callback was reached" }).toBe(1)
    // The first page is on its way to the app's address, which this offline lane cannot reach: open the link again in a page of its own.
    const again = await context.newPage()
    await again.goto(`${BASE}${request.path}`)
    await expectToldInText(again)
  })

  test("a request the instance never issued says it could not be loaded and what to do next", async ({ page }) => {
    await page.goto(`${BASE}/consent?challenge=${randomBytes(16).toString("base64url")}`)
    await expectToldInText(page)
  })

  test("a link with no request in it says it could not be loaded and what to do next", async ({ page }) => {
    await page.goto(`${BASE}/consent`)
    await expectToldInText(page)
  })
})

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
  await tickKinds(page, "Strava")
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
