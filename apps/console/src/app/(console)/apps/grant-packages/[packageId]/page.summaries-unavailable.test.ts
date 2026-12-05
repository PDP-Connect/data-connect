// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the app name and last read come from a second lookup. When that lookup throws after the package itself
// loaded, the whole page rejects and the owner loses the Remove access action. Oracle: the rendered page.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../load-grant-connector-manifests.ts", import.meta.url).href, {
  namedExports: { loadGrantConnectorManifests: async () => ({ manifests: [], unavailable: false }) },
});
mock.module(new URL("../../load-source-names.ts", import.meta.url).href, {
  namedExports: { loadSourceNames: async () => ({}) },
});
mock.module(new URL("../../packages/[packageId]/revoke-action.ts", import.meta.url).href, {
  namedExports: { revokePackageAction: async () => {} },
});

let summaries: () => Promise<unknown> = async () => ({ data: [] });
const packageRecord = {
  approved_at: "2026-12-01T00:00:00.000Z",
  children: [],
  client_id: "client_x",
  created_at: "2026-12-01T00:00:00.000Z",
  package_id: "pkg_1",
  parent_package_id: null,
  persisted_status: "active",
  status: "active",
};
mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    getCumulativeClientAccess: async () => null,
    getGrantPackage: async () => packageRecord,
    listGrants: () => summaries(),
  },
});

async function render() {
  const { default: Page } = await import("./page.tsx");
  return renderToStaticMarkup(await Page({ params: Promise.resolve({ packageId: "pkg_1" }), searchParams: Promise.resolve({}) }));
}

test("a package that can be removed still renders, with its name and last read marked unavailable, when the summaries lookup throws", async () => {
  summaries = async () => {
    throw new Error("grant list exploded");
  };
  const html = await render();
  assert.match(html, /Remove access/, "the revoke action is still there");
  assert.match(html, /Could not be loaded/, "the last read says it is unavailable, not never read");
  assert.match(html, /could not be loaded\. You can still remove access/);
});

test("with the summaries lookup answering, the page shows no unavailable notice", async () => {
  summaries = async () => ({ data: [] });
  const html = await render();
  assert.match(html, /Remove access/);
  assert.doesNotMatch(html, /Could not be loaded|You can still remove access/);
});
