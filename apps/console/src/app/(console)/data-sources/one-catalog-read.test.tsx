// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers({ host: "localhost" }) } });

/**
 * Risk: the page read the list of available connectors twice for each view, and an open page repeats that at every
 * refresh. One view reads it once at most, and not at all when nobody needs it.
 */
let mayChange = true;
let catalogReads = 0;
let catalogFails = false;
let started: string[] = [];
let gate = Promise.resolve();
const personal = (name: string, value: unknown) => async () => { started.push(name); await gate; return value; };
mock.module("../settings/owner-sessions-data.ts", { namedExports: { personMayChangeInstall: async () => { started.push("permission"); await gate; return mayChange; } } });
mock.module("../sources/add/add-source-catalog-read.ts", { namedExports: { readAddSourceCatalog: async () => {
  catalogReads += 1;
  if (catalogFails) throw Object.assign(new Error("the server did not answer"), { name: "ReferenceServerUnreachableError" });
  return { catalog: [], existingConnectionCounts: {}, lifecycleFor: () => null };
} } });
mock.module("../history/server-day.ts", { namedExports: { readPersonLanguage: personal("language", "en-US"), readPersonOffset: personal("offset", 0), readPersonZone: personal("zone", "UTC") } });
mock.module("../lib/rs-client.ts", { namedExports: { listConnectorManifests: async () => [] } });
mock.module("../lib/connector-icon-map.ts", { namedExports: { buildConnectorIconMap: async () => ({}) } });

/** `stopped`: the newest sync of the one source stopped on a reason only an update fixes, so its row asks for the catalog. */
async function openPage(stopped: boolean) {
  catalogReads = 0;
  started = [];
  const { buildSourcesDemoSummaries } = await import("../sources/sources-demo-data.ts");
  const { liveDashboardDataSource } = await import("../lib/data-source.ts");
  const { default: DataSourcesPage } = await import("./page.tsx");
  const healthy = buildSourcesDemoSummaries("healthy")[0]!;
  const connector_error = { code: "selector_broke", message: "selector missing", origin: null, retryable: false, recovery_hint: { action: "update_selector" } };
  const source = stopped ? { ...healthy, last_run: { ...healthy.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", trigger_kind: "scheduled", connector_error } } : healthy;
  (liveDashboardDataSource as { listConnectorSummaries: unknown }).listConnectorSummaries = async () => ({ object: "list", data: [source], has_more: false });
  return DataSourcesPage({ searchParams: Promise.resolve({}) });
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("one view reads the catalog once for the rows and the updates line together", async () => {
  mayChange = true;
  await openPage(true);
  await settle();
  assert.equal(catalogReads, 1);
});

test("nobody reads the catalog when no row and no updates line needs it", async () => {
  mayChange = false;
  await openPage(false);
  await settle();
  assert.equal(catalogReads, 0);
});

test("the list still appears when the catalog does not answer", async () => {
  mayChange = true;
  catalogFails = true;
  try {
    assert.ok(await openPage(true));
    // An unheard rejection would end this test run.
    await settle();
  } finally { catalogFails = false; }
});

test("what the page needs to know about the person is asked at the same time", async () => {
  mayChange = false;
  let open!: () => void;
  gate = new Promise<void>((resolve) => { open = resolve; });
  const pending = openPage(false);
  try {
    for (let turn = 0; turn < 50 && started.length < 4; turn += 1) await settle();
    assert.deepEqual([...started].sort(), ["language", "offset", "permission", "zone"]);
  } finally { open(); await pending; }
});
