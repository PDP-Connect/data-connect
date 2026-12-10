// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Status objects the way the relay library shapes them (route-contract.d.ts, RouteSnapshot), for tests that
// draw the Remote access page. The shapes below follow the real ones; the required leak test
// (remote-access-values.test.ts) runs the real library instead of these.
import type { RouteSnapshot, RouteStep } from "@tnunamak/gozar";
import type { ListedWay } from "./remote-access-view.ts";

export const snapshot = (over: Partial<RouteSnapshot> = {}): RouteSnapshot => ({
  version: 1,
  app: "dataconnect",
  revision: 1,
  intent: "off",
  status: "off",
  exposure: "none",
  address: null,
  way: null,
  step: null,
  progress: null,
  down: null,
  cleanup: { state: "none", next: null },
  protection: "sign-in-required",
  operationId: null,
  error: null,
  ...over,
});

export const step = (over: Partial<RouteStep> & Pick<RouteStep, "kind">): RouteStep => ({
  id: "step_1",
  revision: "rev_1",
  generation: 3,
  reason: null,
  words: { title: null, body: null, help: null, support: null },
  facts: [],
  ...over,
});

export const needsYou = (over: Partial<RouteStep> & Pick<RouteStep, "kind">, revision = 2): RouteSnapshot =>
  snapshot({ intent: "on", status: "needs-you", revision, step: step(over) });

export const onAt = (url: string, over: Partial<NonNullable<RouteSnapshot["address"]>> = {}, now = Date.now()): RouteSnapshot =>
  snapshot({
    intent: "on",
    status: "on",
    exposure: "published",
    revision: 9,
    address: {
      url,
      reach: "internet",
      canChange: true,
      verifiedAt: new Date(now - 60_000).toISOString(),
      validUntil: new Date(now + 600_000).toISOString(),
      check: { vantage: "public", streaming: false },
      expiresAt: null,
      ...over,
    },
  });

export const way = (id: string, name: string, over: Partial<ListedWay> = {}): ListedWay => ({
  id,
  kind: "session",
  lifetime: "session",
  disclosures: null,
  words: {
    name,
    address: `${name} gives an address.`,
    cost: `${name} is free.`,
    needs: null,
    readers: `${name} can read it.`,
    confirm: null,
    support: `${name} technical details.`,
  },
  facts: [],
  steps: 1,
  asks: ["approve"],
  reach: "internet",
  addressMayChange: true,
  need: "internet",
  ...over,
});
