// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "@playwright/test"
import {
  control,
  expectNoRawCodes,
  offState,
  onCard,
  openRemoteAccess,
  ownedReachabilityPlan,
  stepCard,
  turnOnWay,
} from "./reachability-fixture.ts"

// Each step waits on the route engine and its proof of the address; the default 5 s expect timeout is a
// scheduling guess that fails on a loaded machine.
const ROUTE_ROUND_TRIP_MS = 30_000

test.describe.configure({ mode: "serial" })

test("declining the approval opens nothing and leaves remote access off", async ({
  page,
}) => {
  const { plan } = await ownedReachabilityPlan()
  expect(plan.mode).toBe("unknown")
  const surface = await openRemoteAccess(page)
  await turnOnWay(surface, plan).click()
  // A first turn-on is a plain confirmation: Turn on or Cancel.
  const approval = stepCard(surface)
  await expect(
    approval.getByRole("button", { name: "Cancel", exact: true })
  ).toBeVisible({ timeout: ROUTE_ROUND_TRIP_MS })
  await approval.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(offState(surface)).toBeVisible({ timeout: ROUTE_ROUND_TRIP_MS })
  await expect(onCard(surface)).toHaveCount(0)
  await expect(stepCard(surface)).toHaveCount(0)
  // The page says in its own words that it did not turn on, and offers Turn on again.
  await expect(
    surface.getByText(
      "Remote access couldn’t turn on. Try again, or copy the details for support.",
      { exact: true }
    )
  ).toBeVisible()
  await expectNoRawCodes(surface)
  await expect(
    surface.getByRole("button", { name: `Turn on again ${plan.wayName}` }).first()
  ).toBeVisible()
})

test("an update that changes what the way states asks for approval again, and says what it states now", async ({
  page,
}) => {
  const { plan } = await ownedReachabilityPlan()
  const surface = await openRemoteAccess(page)
  await turnOnWay(surface, plan).click()
  await stepCard(surface)
    .getByRole("button", { name: "Turn on", exact: true })
    .click({ timeout: ROUTE_ROUND_TRIP_MS })
  await expect(onCard(surface)).toBeVisible({ timeout: ROUTE_ROUND_TRIP_MS })

  // DataConnect restarts after an update that changed what the way states: it is not turned on silently.
  await control(plan, "/change-facts")
  const approval = stepCard(surface)
  // The page states what the way says now in fixed sentences (way-words.ts, changedWaySentences). The
  // changed detail itself is not among them; it stays in "Copy details for support".
  await expect(approval.getByText("It now costs nothing.", { exact: true })).toBeVisible({ timeout: 60_000 })
  await expect(approval.getByText("Who can read what passes through: no one else.", { exact: true })).toBeVisible()
  await expect(onCard(surface)).toHaveCount(0)
  await expectNoRawCodes(surface)
  await approval.getByRole("button", { name: "Allow", exact: true }).click()
  await expect(onCard(surface)).toBeVisible({ timeout: ROUTE_ROUND_TRIP_MS })
  await onCard(surface).getByRole("button", { name: "Turn off", exact: true }).click()
  await expect(offState(surface)).toBeVisible({ timeout: ROUTE_ROUND_TRIP_MS })
})

// Last: a start that failed leaves the route to be turned on again, which the other journeys must not inherit.
test("the provider failing to give an address says so in words and does not turn on", async ({
  page,
}) => {
  const { plan } = await ownedReachabilityPlan()
  const surface = await openRemoteAccess(page)
  // The provider's address answers with an error: no address can be proven.
  await control(plan, "/relay-status", { status: 502 })
  await turnOnWay(surface, plan).click()
  // The earlier journey approved this way, so it is not asked again; a first start would ask.
  const allow = stepCard(surface).getByRole("button", {
    name: "Turn on",
    exact: true,
  })
  const notice = surface.getByText(
    "The address isn’t working from the internet yet. Try again.",
    { exact: true }
  )
  await expect(allow.or(notice)).toBeVisible({ timeout: ROUTE_ROUND_TRIP_MS })
  if (await allow.isVisible()) await allow.click()
  // Never On, and never a code: the page says in its own words that the address is not working, and that
  // it is off.
  await expect(notice).toBeVisible({ timeout: 60_000 })
  await expect(offState(surface)).toBeVisible()
  await expect(onCard(surface)).toHaveCount(0)
  await expectNoRawCodes(surface)
  await control(plan, "/relay-status", { status: null })
})
