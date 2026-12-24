// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../history/server-day.ts", import.meta.url).href, { namedExports: { readPersonDateSettings: async () => ({ language: "en-US", zone: "UTC" }) } });
let failure: Error | null = Object.assign(Error("timed out"), { name: "ServerReadTimeoutError" });
mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, { namedExports: {
  getGrantPackage: async () => ({ package_id: "pkg", client_id: "app", parent_package_id: "parent", status: "revoked", subject_id: "owner", created_at: "2026-11-24T12:00:00Z", children: [] }),
  listAppAccess: async () => ({ data: [] }),
  listGrants: async () => ({ data: [] }),
  listConnectorSummaries: async () => ({ data: [], has_more: false }),
  getCumulativeClientAccess: async () => { if (failure) throw failure; return null; },
} });
let manifestFailure = false;
let unreadableConnectorIds: string[] = [];
mock.module(new URL("../../../lib/rs-client.ts", import.meta.url).href, { namedExports: { readConnectorManifests: async () => { if (manifestFailure) throw Error("manifest outage"); return { manifests: [], unreadableConnectorIds }; }, listConnectorManifests: async () => { if (manifestFailure) throw Error("manifest outage"); return []; } } });
mock.module(new URL("../../developer-mode-gate.tsx", import.meta.url).href, { namedExports: { DeveloperModeGate: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children) } });
mock.module(new URL("./revoke-action.ts", import.meta.url).href, { namedExports: { revokePackageAction: async () => {} } });
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
test("linked package access stays visibly unavailable rather than absent after an outage", async () => {
  const { default: Page } = await import("../../grant-packages/[packageId]/page.tsx");
  const props = { params: Promise.resolve({ packageId: "pkg" }), searchParams: Promise.resolve({}) };
  const html = renderToStaticMarkup(await Page(props));
  assert.match(html, /pkg/);
  assert.match(html, /Could not load linked package access/);
  failure = null;
  assert.doesNotMatch(renderToStaticMarkup(await Page(props)), /Could not load linked package access/);
  failure = Error("unexpected");
  await assert.rejects(Page(props), /unexpected/);
});

test("package access remains usable when connector details cannot be read", async () => {
  manifestFailure = true;
  failure = null;
  const { default: Page } = await import("../../grant-packages/[packageId]/page.tsx");
  const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ packageId: "pkg" }), searchParams: Promise.resolve({}) }));
  assert.match(html, /pkg/);
  assert.match(html, /Connector details could not be loaded\./);
});

test("package access reports unreadable individual connector details", async () => {
  manifestFailure = false;
  unreadableConnectorIds = ["connector"];
  const { default: Page } = await import("../../grant-packages/[packageId]/page.tsx");
  const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ packageId: "pkg" }), searchParams: Promise.resolve({}) }));
  assert.match(html, /Connector details could not be loaded\./);
});
