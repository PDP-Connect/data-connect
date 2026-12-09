// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, type Locator, type Page } from "@playwright/test"
import { MARKER } from "./harness-safety.mjs"

/** What `scripts/reachability/reference-fixture.mjs` wrote for the browser: its mode, the way it lists and its controls. */
export type ReachabilityPlan = {
  mode: "unknown" | "setup"
  wayName: string
  changedFact: { label: string; value: string }
  controlOrigin: string
  controlToken: string
}

export async function ownedReachabilityPlan(): Promise<{
  data: string
  plan: ReachabilityPlan
}> {
  const data = process.env.E2E_DATA_DIR,
    nonce = process.env.E2E_HARNESS_NONCE
  if (!data || !nonce)
    throw new Error("Use the disposable reachability e2e harness")
  expect(await readFile(join(data, MARKER), "utf8")).toBe(nonce)
  return {
    data,
    plan: JSON.parse(
      await readFile(join(data, "reachability-browser-plan.json"), "utf8")
    ),
  }
}

/** A change only the fixture can make: the provider's own answer, or an update that changes what the way states. */
export async function control(
  plan: ReachabilityPlan,
  path: "/relay-status" | "/change-facts",
  body: Record<string, unknown> = {}
) {
  const response = await fetch(`${plan.controlOrigin}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${plan.controlToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  })
  expect(response.status).toBe(204)
}

export async function signIn(page: Page) {
  await page.goto("/owner/login?return_to=%2Fsettings")
  await page
    .getByLabel("Password", { exact: true })
    .fill(process.env.E2E_OWNER_PASSWORD ?? "")
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  await page.waitForURL("**/settings")
}

/** Signs in and opens Settings > Remote access. */
export async function openRemoteAccess(page: Page) {
  await signIn(page)
  await page.goto("/settings/remote-access")
  return remoteAccess(page)
}

export function remoteAccess(page: Page): Locator {
  return page.getByRole("region", { name: "Remote access", exact: true })
}

/**
 * Turn on (or Turn on again, after a start that ended) for the way the fixture lists. The fixture lists the one way twice (a session and an attached
 * route), both under the same name; the first is the one it recommends.
 */
export function turnOnWay(surface: Locator, plan: ReachabilityPlan): Locator {
  const name = plan.wayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return surface
    .getByRole("button", { name: new RegExp(`^Turn on( again)? ${name}$`) })
    .first()
}

/** The step the page asks the owner for now: its words, what it will do, and its buttons. */
export function stepCard(surface: Locator): Locator {
  return surface.getByRole("region", {
    name: "Remote access step",
    exact: true,
  })
}

/** The route is on: its heading, and the address the page shows. */
export function onCard(surface: Locator): Locator {
  return surface.getByRole("region", { name: "On", exact: true })
}

/** Remote access shown as off: the status line, and the ways to turn it on again. */
export function offState(surface: Locator): Locator {
  return surface.getByText(
    /^Off\s*·\s*Only this computer can open DataConnect\.$/
  )
}

/**
 * What the owner reads must not be an internal code (`verification_failed`, `step_changed`): the page
 * turns every code into its own sentence.
 */
export async function expectNoRawCodes(surface: Locator) {
  expect(await surface.innerText()).not.toMatch(/\b[a-z]+(?:_[a-z]+)+\b/)
}
