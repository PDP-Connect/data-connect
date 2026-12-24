// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseConnectorInstallCatalogResponse } from "../../lib/connector-install-contract.ts";
import { isRegistryUnreachableCatalogError } from "../../lib/connector-install-transient.ts";
import { buildAddSourceList } from "./add-source-list-model.ts";
import { chase, installed } from "./add-flow-fixtures.ts";
import { AddSourceList } from "./add-source-list.tsx";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function render(element: React.ReactNode) {
  return renderToStaticMarkup(<AppRouterContext.Provider value={{ refresh() {} } as never}>{element}</AppRouterContext.Provider>);
}

const FETCHED_AT = "2026-11-20T15:04:00.000Z";

test("Add presents a pending first catalog read as a check in progress", () => {
  const model = buildAddSourceList({
    catalog: [], catalogLoading: true, catalogTransientlyUnavailable: true, existingAccountsUnavailable: false,
    existingConnectionIds: {}, lifecycleFor: () => null,
  });
  const html = render(<AddSourceList model={model} query="" />);
  assert.match(html, /Checking what can be installed…/);
  assert.doesNotMatch(html, /load-failed|No data sources can be added yet/);
});

test("the catalog response says whether the list is fresh and when it was fetched", () => {
  const kept = parseConnectorInstallCatalogResponse({
    data: [],
    fetched_at: FETCHED_AT,
    fresh: false,
    object: "connector_install_catalog",
  });
  assert.equal(kept.fresh, false);
  assert.equal(kept.fetchedAt, FETCHED_AT);
  // A server that predates the fields only ever sent fresh lists.
  const old = parseConnectorInstallCatalogResponse({ data: [], object: "connector_install_catalog" });
  assert.equal(old.fresh, true);
  assert.equal(old.fetchedAt, null);
});

test("only a 503 from the catalog route means the registry is out of reach with no kept list", () => {
  assert.equal(
    isRegistryUnreachableCatalogError({ path: "/v1/owner/connector-install/catalog", status: 503 }),
    true
  );
  assert.equal(
    isRegistryUnreachableCatalogError({ path: "/v1/owner/connector-install/catalog", status: 500 }),
    false
  );
  assert.equal(isRegistryUnreachableCatalogError({ path: "/v1/owner/connector-install/status", status: 503 }), false);
});

test("a list that is the kept copy shows one status and a check action", () => {
  const model = buildAddSourceList({
    catalog: [],
    existingAccountsUnavailable: false, catalogTransientlyUnavailable: true,
    existingConnectionIds: {},
    lifecycleFor: () => null,
  });
  const html = render(<AddSourceList model={model} notFresh={{ fetchedAt: FETCHED_AT }} query="" />);
  assert.match(html, /data-testid="add-source-not-fresh"/);
  assert.match(html, /Showing the last available list\..*Check again/);
  assert.doesNotMatch(html, /2026-11-20|T15:04|registry_unreachable|503|ghcr/);
  const refused = render(<AddSourceList model={model} notFresh={{ fetchedAt: FETCHED_AT, refusal: "download_address_refused" }} query="" />);
  assert.match(refused, /Showing the last available list\. DataConnect stopped this download because your network points .*Check again/);
  const fresh = render(<AddSourceList model={model} query="" />);
  assert.doesNotMatch(fresh, /add-source-not-fresh/);
});

test("services already installed still list when the catalog leg failed", () => {
  const model = buildAddSourceList({
    catalog: [
      { ...chase, connectorKey: "github", displayName: "GitHub" },
    ],
    existingAccountsUnavailable: false, catalogTransientlyUnavailable: true,
    existingConnectionIds: { github: ["conn_1"] },
    lifecycleFor: () => null,
  });
  assert.deepEqual(
    model.rows.map((row) => [row.displayName, row.accountCount]),
    [["GitHub", 1]]
  );
});

test("empty, unmatched, stale and failed service reads each have their own next step", async () => {
  const { AddSourceLoadFailed } = await import("./add-source-list.tsx");
  const model = buildAddSourceList({
    catalog: [], existingAccountsUnavailable: true, catalogTransientlyUnavailable: false,
    existingConnectionIds: {}, lifecycleFor: () => null,
  });
  const empty = render(<AddSourceList model={model} query="" />);
  const noMatch = render(<AddSourceList model={model} query="unlisted" />);
  const stale = render(<AddSourceList model={model} notFresh={{ fetchedAt: null }} query="" />);
  const failed = render(<AddSourceLoadFailed />);
  assert.match(empty, /No data sources can be added yet\..*Open Data source updates/);
  assert.match(empty, /Couldn’t check your existing accounts\./);
  assert.match(noMatch, /No data sources match .*unlisted.*Clear search/);
  assert.match(stale, /Showing the last available list\..*Check again/);
  assert.match(failed, /Couldn’t load the list of data sources\..*Try again/);
  assert.doesNotMatch(failed, /Server settings/);
});

test("a failed service read cannot rule out an unmatched search", () => {
  const model = buildAddSourceList({
    catalog: [], existingAccountsUnavailable: false, catalogTransientlyUnavailable: true,
    existingConnectionIds: {}, lifecycleFor: () => null,
  });
  const html = render(<AddSourceList model={model} query="unlisted" />);
  assert.match(html, /Couldn’t load the list of data sources/);
  assert.doesNotMatch(html, /No data sources match/);
  assert.match(html, /Clear search/);
});

test("the failed list explains when DataConnect cannot reach the service list", () => {
  const model = buildAddSourceList({
    catalog: [], existingAccountsUnavailable: false, catalogTransientlyUnavailable: true,
    catalogUnavailableReason: "registry_unreachable",
    existingConnectionIds: {}, lifecycleFor: () => null,
  });
  const html = render(<AddSourceList model={model} query="" />);
  assert.ok(html.includes("DataConnect needs the internet to add a data source. Check your connection, then try again."));
  assert.ok(html.includes("Try again"));
  assert.ok(!html.includes("Couldn’t reach the DataConnect service list"));
});

test("a refused catalog download says why and still lists what is installed", () => {
  const model = buildAddSourceList({
    catalog: [{ ...chase, connectorKey: "github", displayName: "GitHub" }],
    existingAccountsUnavailable: false, catalogTransientlyUnavailable: true,
    catalogUnavailableReason: "download_address_refused",
    existingConnectionIds: {},
    lifecycleFor: () => installed("github"),
  });
  const html = render(<AddSourceList model={model} query="" />);
  assert.match(html, /your network points ghcr\.io to an address that isn’t public/);
  assert.doesNotMatch(html, /couldn’t load the list/i);
  assert.match(html, /GitHub/);
});
