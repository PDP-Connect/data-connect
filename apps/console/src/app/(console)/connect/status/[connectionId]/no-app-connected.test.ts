// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAppPractice } from "../../../apps/app-practice.ts";
import type { AppAccess } from "../../../lib/ref-client.ts";
import { appsThatRead } from "./no-app-connected.ts";

test("an empty app list means no app is connected", async () => {
  assert.equal(await appsThatRead(async () => [], "conn_1"), "none");
});

test("a failed or unavailable read says nothing", async () => {
  assert.equal(await appsThatRead(async () => null, "conn_1"), null);
  assert.equal(await appsThatRead(async () => { throw new Error("down"); }, "conn_1"), null);
});

test("a slow read does not hold the page: it falls back to unknown", async () => {
  const started = Date.now();
  const never = new Promise<never>(() => undefined);
  assert.equal(await appsThatRead(() => never, "conn_1", 20), null);
  assert.ok(Date.now() - started < 1000);
});

test("a read that answers inside the limit is used", async () => {
  const quick = new Promise<[]>((resolve) => setTimeout(resolve, 5, []));
  assert.equal(await appsThatRead(() => quick, "conn_1", 500), "none");
});

const registration = buildAppPractice("mixed").registrations[0]!;
const row = registration.sources[0]!;
const reads = (source: Partial<AppAccess["sources"][number]>, connectionId: string | null): AppAccess[] => [
  { ...registration, sources: [{ ...row, in_force: true, expires_at: null, all_accounts: undefined, connection_ids: undefined, ...source, source: { ...row.source, connection_id: connectionId } }] },
];

/** The answer for one app. The practice registration is one DataConnect checked. */
const here = (kinds: readonly string[], name: string | null = registration.client_name) => [{ name, kinds }];

test("an app counts for this data source only when its access names it and is in force", async () => {
  const kinds = ["trips"];
  assert.deepEqual(await appsThatRead(async () => reads({ kinds }, "conn_1"), "conn_1"), here(kinds));
  assert.equal(await appsThatRead(async () => reads({ kinds }, "conn_2"), "conn_1"), "elsewhere");
  assert.deepEqual(await appsThatRead(async () => reads({ kinds, all_accounts: true, connection_ids: ["conn_2", "conn_1"] }, null), "conn_1"), here(kinds));
  assert.equal(await appsThatRead(async () => reads({ kinds, in_force: false }, "conn_1"), "conn_1"), "none");
});

test("a kind limited to named records or to a time is not one to ask about: what arrived may lie outside the limit", async () => {
  const kind_limits = { trips: [{ records: 2 }], receipts: [{ until: "2026-01-01" }], profile: [{ since: "2026-01-01" }], stays: [{ fields: ["city"] }], places: [{ until: "2026-01-01" }, { fields: ["name"] }] };
  assert.deepEqual(await appsThatRead(async () => reads({ kinds: Object.keys(kind_limits), kind_limits }, "conn_1"), "conn_1"), here(["stays", "places"]));
});

test("access that names no account says nothing about this one", async () => {
  assert.equal(await appsThatRead(async () => reads({}, null), "conn_1"), null);
});

test("only an app DataConnect checked is named", async () => {
  const [app] = reads({ kinds: ["trips"] }, "conn_1");
  const checked = { ...app!, client_id: "https://claude.ai/oauth/client", client_name: "Claude", domain_control_verified: true };
  assert.deepEqual(await appsThatRead(async () => [{ ...checked, domain_control_verified: false }], "conn_1"), here(["trips"], null));
  assert.deepEqual(await appsThatRead(async () => [checked], "conn_1"), here(["trips"], "Claude"));
});
