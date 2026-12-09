// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "@playwright/test"
import {
  expectNoRawCodes,
  offState,
  onCard,
  openRemoteAccess,
  ownedReachabilityPlan,
  stepCard,
  turnOnWay,
} from "./reachability-fixture.ts"

// Each step waits on the route engine and, at the end, on its proof of the address; the default 5 s
// expect timeout is a scheduling guess that fails on a loaded machine.
const ROUTE_ROUND_TRIP_MS = 30_000

test("a way that needs a value asks for it, shows what Allow does, then turns on and off", async ({
  page,
}) => {
  const { plan } = await ownedReachabilityPlan()
  expect(plan.mode).toBe("setup")
  const surface = await openRemoteAccess(page)
  await expect(offState(surface)).toBeVisible()

  await turnOnWay(surface, plan).click()

  // The way needs one thing from the owner before it can be approved: it says what, and takes a value.
  const value = stepCard(surface)
  await expect(value.getByText("Fixture label", { exact: true })).toBeVisible({
    timeout: ROUTE_ROUND_TRIP_MS,
  })
  await expect(
    value.getByText("Store a non-secret label.", { exact: true })
  ).toBeVisible()
  await expect(value.getByRole("button", { name: "Continue" })).toBeDisabled()
  await value.getByLabel("Label", { exact: true }).fill("Workshop")
  await value.getByRole("button", { name: "Continue", exact: true }).click()

  // Then the approval: what it will do, before anything is opened. Nothing is on yet.
  const approval = stepCard(surface)
  await expect(
    approval.getByText(
      `Publish dataconnect at a public HTTPS address through ${plan.wayName}`,
      { exact: true }
    )
  ).toBeVisible({ timeout: ROUTE_ROUND_TRIP_MS })
  await expect(approval.getByRole("term").filter({ hasText: "Sends to:" })).toBeVisible()
  await expect(approval.getByText(/^127\.0\.0\.1:\d+$/)).toBeVisible()
  await expect(approval.getByText("Reachable from:")).toBeVisible()
  await expect(approval.getByText("The internet", { exact: true })).toBeVisible()
  await expect(approval.getByText("Checked from:")).toBeVisible()
  await expect(approval.getByText("This computer", { exact: true })).toBeVisible()
  await expect(
    approval.getByRole("button", { name: "Don't allow", exact: true })
  ).toBeVisible()
  await expect(onCard(surface)).toHaveCount(0)
  await approval.getByRole("button", { name: "Allow", exact: true }).click()

  // On, with the address. The fixture checks it from this computer, and the page says so.
  const on = onCard(surface)
  await expect(on).toBeVisible({ timeout: ROUTE_ROUND_TRIP_MS })
  await expect(
    on.getByText(/^https:\/\/[a-z0-9]+\.stay-on-fixture\.invalid\/?$/)
  ).toBeVisible()
  await expect(
    on.getByText(/Checked from this computer, not from the internet/)
  ).toBeVisible()
  await expectNoRawCodes(surface)

  // Turning off ends the route; the page shows it as off and not on.
  await on.getByRole("button", { name: "Turn off", exact: true }).click()
  await expect(offState(surface)).toBeVisible({ timeout: ROUTE_ROUND_TRIP_MS })
  await expect(onCard(surface)).toHaveCount(0)
  await expect(turnOnWay(surface, plan)).toBeVisible()
})
