// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import * as navigation from "next/navigation";
import { renderToStaticMarkup } from "react-dom/server";
import { buildRecoveryDemoModel } from "./source-detail-demo-data.ts";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {} }), usePathname: () => "/data-sources" } });
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
let unavailable = "revisions";
const fixture = buildRecoveryDemoModel(19);
const setup = (async () => {
  const owner = await import("../../lib/owner-token.ts");
  const outage = () => new owner.ReferenceServerUnreachableError("offline", undefined);
  const rs = await import("../../lib/rs-client.ts");
  const config = await import("../../lib/connection-config-client.ts");
  const route = await import("../connection-route.ts");
  mock.module(new URL("../../lib/owner-token.ts", import.meta.url).href, { namedExports: { ...owner, getReferencePublicOrigin: async () => { if (unavailable === "origin") throw outage(); return "https://example.test"; } } });
  mock.module(new URL("../../lib/rs-client.ts", import.meta.url).href, { namedExports: { ...rs, listConnectorManifests: async () => [fixture.manifest], getConnectorSchedule: async () => fixture.schedule, listDeviceExporterSourceInstances: async () => ({ data: [] }), listDeviceExporters: async () => ({ data: [] }) } });
  mock.module(new URL("../../lib/connection-config-client.ts", import.meta.url).href, { namedExports: { ...config, getConnectionConfig: async () => { if (unavailable === "config") throw outage(); return null; }, listConnectionConfigRevisions: async () => { if (unavailable === "revisions") throw outage(); return []; } } });
  mock.module(new URL("../connection-route.ts", import.meta.url).href, { namedExports: { ...route, resolveConnectionForRecordsRoute: async () => fixture.source } });
  mock.module(new URL("../../lib/saved-extra.ts", import.meta.url).href, { namedExports: { loadOptionalExtra: async () => ({ label: "Invented backup", saved: false }) } });
  return import("./source-page.tsx");
})();
test("an isolated settings or origin outage keeps source status, records and reset usable", async () => {
  const { loadConnectorPageModel, ConnectorPageView } = await setup;
  for (const failedRead of ["revisions", "config", "origin"]) {
    unavailable = failedRead;
    const model = await loadConnectorPageModel(fixture.connectionId);
    assert.equal(model.configurationUnavailable, failedRead !== "origin");
    if (failedRead === "origin") assert.equal(model.providerOrigin, null);
    const html = renderToStaticMarkup(React.createElement(ConnectorPageView, { language: "en-US", model, now: "2026-11-24T12:00:00Z", updateDemo: null }));
    assert.match(html, /Up to date/);
    assert.match(html, /What is here/);
    assert.match(html, /Copy everything again/);
    if (failedRead !== "origin") assert.match(html, /Could not load source settings/);
  }
});

// A source still waiting for its sign-in has no schedule to name the run, so its delete could not stop it.
test("a running sync of a half set-up source is the one its delete stops", async () => {
  const { loadConnectorPageModel } = await setup;
  unavailable = "none";
  const { last_run, schedule } = fixture.source;
  fixture.source.schedule = null;
  fixture.source.last_run = { ...(last_run as NonNullable<typeof last_run>), run_id: "run-waiting", status: "started" };
  try {
    assert.equal((await loadConnectorPageModel(fixture.connectionId)).activeRunId, "run-waiting");
  } finally {
    Object.assign(fixture.source, { last_run, schedule });
  }
});

test("the page's data carries the optional extra it read", async () => {
  const { loadConnectorPageModel, loadSourcePageModel } = await setup;
  unavailable = "none";
  assert.deepEqual((await loadSourcePageModel(fixture.connectionId)).optionalExtra, { label: "Invented backup", saved: false });
  // The technical page shows no extra, so its data is loaded without asking for one.
  assert.equal((await loadConnectorPageModel(fixture.connectionId)).optionalExtra, undefined);
});
