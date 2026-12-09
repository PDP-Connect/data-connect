// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
let unavailable = true;
mock.module(new URL("../../sources/add/add-source-catalog-read.ts", import.meta.url).href, { namedExports: { readAddSourceCatalog: async () => ({ existingAccountsUnavailable: unavailable, catalog: [], existingConnectionCounts: {}, lifecycleFor: () => null }) } });
mock.module(new URL("./package-table.tsx", import.meta.url).href, { namedExports: { PackageTable: () => React.createElement("p", null, "table-with-counts") } });
mock.module(new URL("../owner-sessions-data.ts", import.meta.url).href, { namedExports: { loadOwnerSessionInventory: async () => ({ bearers: [], enabled: true, isAdmin: true, sessions: [] }), personMayChangeInstall: async () => true } });
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
test("unknown account counts leave package information visible", async () => {
  const { default: Page } = await import("../data-source-updates/page.tsx");
  const html = renderToStaticMarkup(await Page());
  assert.match(html, /table-with-counts/);
  unavailable = false;
  assert.match(renderToStaticMarkup(await Page()), /table-with-counts/);
});
