// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { before, mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { amazon } from "./add-flow-fixtures.ts";
import { buildAddSourceList } from "./add-source-list-model.ts";
// The inventory assertions are independent of maturity; Amazon is an Early fixture.
// Console tests load as CommonJS, so the mocked import runs in a hook, not at top level.
let AddSourceList: typeof import("./add-source-list.tsx").AddSourceList;
before(async () => {
  mock.module(new URL("./use-developer-mode.ts", import.meta.url).href, { exports: { useDeveloperMode: () => true } });
  ({ AddSourceList } = await import("./add-source-list.tsx"));
});
Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
let includeRetired = true;
let truncated = false;
const setup = (async () => {
  const rs = await import("../../lib/rs-client.ts");
  const updates = await import("../connector-updates-read.ts");
  const catalog = await import("../../lib/connection-catalog.ts");
  mock.module(new URL("../../lib/rs-client.ts", import.meta.url).href, { exports: {
    ...rs, listConnectorManifests: async () => [], listOwnerConnectorTemplates: async () => [],
  } });
  mock.module(new URL("../connector-updates-read.ts", import.meta.url).href, { exports: { ...updates, getConnectorInstallSnapshot: async () => null } });
  mock.module(new URL("../../lib/connection-catalog.ts", import.meta.url).href, { exports: { ...catalog, buildOwnerConnectorCatalog: () => [amazon] } });
  mock.module(new URL("./installed-source-catalog.ts", import.meta.url).href, { exports: {
    readInstalledSourceCatalog: async () => ({ byConnector: {}, truncated, uncataloguedSources: includeRetired ? [{ connectorId: "retired", connectionId: "retired-account", displayName: "Saved archive" }] : [] }),
  } });
  return import("./add-source-catalog-read.ts");
})();
test("the add-source read and list disclose an existing account outside the catalog", async () => {
  const { readAddSourceCatalog } = await setup;
  includeRetired = true;
  truncated = false;
  const read = await readAddSourceCatalog();
  const dom = new JSDOM(renderToStaticMarkup(React.createElement(AddSourceList, { model: buildAddSourceList(read), query: "" })));
  try {
    assert.match(dom.window.document.body.textContent ?? "", /Some connected sources aren’t in this catalog/);
    assert.equal(dom.window.document.querySelector('a[href="/data-sources"]')?.textContent, "View Sources");
    assert.deepEqual(read.existingConnectionIds.retired, ["retired-account"]);
    assert.equal(read.existingConnectionCounts.retired, 1);
    includeRetired = false;
    const complete = renderToStaticMarkup(React.createElement(AddSourceList, { model: buildAddSourceList(await readAddSourceCatalog()), query: "" }));
    assert.doesNotMatch(complete, /Some connected sources/);
  } finally { dom.window.close(); }
});
test("the add-source read discloses an explicitly incomplete account inventory", async () => {
  const { readAddSourceCatalog } = await setup;
  includeRetired = false;
  truncated = true;
  assert.equal((await readAddSourceCatalog()).existingAccountsUnavailable, true);
});

test("a truncated inventory discloses missing accounts even when none were discovered", async () => {
  const { readAddSourceCatalog } = await setup;
  includeRetired = false;
  truncated = true;
  const read = await readAddSourceCatalog();
  assert.equal(read.existingAccountsUnavailable, true);
  assert.deepEqual(read.existingConnectionIds, {});
  const dom = new JSDOM(renderToStaticMarkup(React.createElement(AddSourceList, { model: buildAddSourceList(read), query: "" })));
  try {
    assert.ok(dom.window.document.querySelector('[role="status"]'));
    assert.match(dom.window.document.body.textContent ?? "", /Couldn.t check your existing accounts/);
    assert.ok(dom.window.document.querySelector('[data-testid="add-source-row-amazon"]'));
  } finally { dom.window.close(); }
});
