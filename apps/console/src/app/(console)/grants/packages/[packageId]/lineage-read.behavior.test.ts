// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
let failure: Error | null = Object.assign(Error("timed out"), { name: "ServerReadTimeoutError" });
mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, { namedExports: {
  getGrantPackage: async () => ({ package_id: "pkg", client_id: "app", parent_package_id: "parent", status: "revoked", subject_id: "owner", created_at: "2026-11-24T12:00:00Z", children: [] }),
  listGrants: async () => ({ data: [] }),
  listConnectorSummaries: async () => ({ data: [], has_more: false }),
  getCumulativeClientAccess: async () => { if (failure) throw failure; return null; },
} });
mock.module(new URL("../../../lib/rs-client.ts", import.meta.url).href, { namedExports: { listConnectorManifests: async () => [] } });
mock.module(new URL("./revoke-action.ts", import.meta.url).href, { namedExports: { revokePackageAction: async () => {} } });
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
test("linked package access stays visibly unavailable rather than absent after an outage", async () => {
  const { default: Page } = await import("./page.tsx");
  const props = { params: Promise.resolve({ packageId: "pkg" }), searchParams: Promise.resolve({}) };
  const html = renderToStaticMarkup(await Page(props));
  assert.match(html, /pkg/);
  assert.match(html, /Could not load linked package access/);
  failure = null;
  assert.doesNotMatch(renderToStaticMarkup(await Page(props)), /Could not load linked package access/);
  failure = Error("unexpected");
  await assert.rejects(Page(props), /unexpected/);
});
