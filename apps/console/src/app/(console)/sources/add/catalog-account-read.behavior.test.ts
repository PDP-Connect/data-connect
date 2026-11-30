// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });

let failed = true;
mock.module(new URL("../../lib/rs-client.ts", import.meta.url).href, { namedExports: { listConnectorManifests: async () => [], listOwnerConnectorTemplates: async () => [] } });
mock.module(new URL("../connector-updates-read.ts", import.meta.url).href, { namedExports: { getConnectorInstallSnapshot: async () => null } });
mock.module(new URL("./installed-source-catalog.ts", import.meta.url).href, { namedExports: { readInstalledSourceCatalog: async () => { if (failed) throw Error("offline"); return { byConnector: {}, truncated: false, uncataloguedSources: [] }; } } });
test("account read failure stays distinct from a confirmed empty inventory", async () => {
  const { readAddSourceCatalog } = await import("./add-source-catalog-read.ts");
  assert.equal((await readAddSourceCatalog()).existingAccountsUnavailable, true);
  failed = false;
  assert.equal((await readAddSourceCatalog()).existingAccountsUnavailable, false);
  failed = true;
  assert.equal((await readAddSourceCatalog({ withAccounts: false })).existingAccountsUnavailable, false);
});
