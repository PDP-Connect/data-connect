// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OwnerConnectorTemplateLike } from "../../lib/connection-catalog.ts";
import {
  type ConnectorInstallCatalogEntry,
  type ConnectorInstallSnapshot,
  type ConnectorInstallStatus,
  parseConnectorInstallCatalogResponse,
  parseConnectorInstallStatusResponse,
} from "../../lib/connector-install-contract.ts";
import { connectorInstallCatalogFixture, connectorInstallStatusFixture } from "../../lib/connector-install-fixtures.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });

const local = "practice-source";
const sibling = "practice_source";
const names = { [local]: "First Archive", [sibling]: "Second Archive" };
const revision = `sha256:${"a".repeat(64)}`;
const siblingDigest = `sha256:${"b".repeat(64)}`;
function template(key: keyof typeof names): OwnerConnectorTemplateLike {
  return {
    connector_id: key,
    connector_key: key,
    connector_modality: "api_network",
    definition_origin: "added_on_server",
    display_name: names[key],
    public_listing: { tier: "supported" },
    registration_status: "registered",
    setup_plan: {
      catalog_disposition: "provider_auth_connect",
      deployment_readiness: { blockers: [], guidance: null, state: "ready" },
      next_step_kind: "open_provider_auth",
      owner_actionable: true,
      setup_modality: "provider_authorization",
      support_state: "supported",
    },
    supported_actions: [{ family: "initiate_connection", method: "POST", status: "supported", url: "/fixture-only" }],
  };
}

function packageFor(key: keyof typeof names, digest: string, actionId = key): ConnectorInstallCatalogEntry {
  return {
    ...connectorInstallCatalogFixture.data[1],
    catalog_connector_id: `https://registry.pdpp.dev/connectors/${key}`,
    connector_id: actionId,
    connector_key: key,
    digest,
    display_name: names[key],
  };
}

function installedPackage(key: keyof typeof names, digest: string): ConnectorInstallStatus {
  return { ...connectorInstallStatusFixture.data[0], connector_id: key, digest };
}

let snapshot: ConnectorInstallSnapshot;
function setSnapshot(catalogRows: readonly ConnectorInstallCatalogEntry[], installedRows: readonly ConnectorInstallStatus[] = []) {
  const catalog = parseConnectorInstallCatalogResponse({
    object: "connector_install_catalog",
    data: catalogRows,
    setup_availability: { browser: true, credential_storage: true },
  });
  const status = parseConnectorInstallStatusResponse({ object: "connector_install_status", data: installedRows });
  assert.equal(catalog.skipped + status.skipped, 0, "the real snapshot parser accepts the fixture");
  snapshot = {
    catalog: catalog.data,
    status: status.data,
    ...(catalog.setupAvailability ? { setupAvailability: catalog.setupAvailability } : {}),
  };
}

const installTargets: { connectorId: string; digest: string }[] = [];
// Module mocks must be installed before the modules under test load; tests compile as CJS, so
// the loading happens in a before hook instead of a top-level await.
let readAddSourceCatalog: typeof import("./add-source-catalog-read.ts").readAddSourceCatalog;
let findCatalogEntry: typeof import("./add-source-catalog-read.ts").findCatalogEntry;
let buildAddSourceList: typeof import("./add-source-list-model.ts").buildAddSourceList;
let AddSourceList: typeof import("./add-source-list.tsx").AddSourceList;
let ConnectServicePage: typeof import("../../data-sources/add/[connector]/page.tsx").default;

test.before(async () => {
  const rs = await import("../../lib/rs-client.ts");
  mock.module(new URL("../../lib/rs-client.ts", import.meta.url).href, {
    exports: {
      ...rs,
      listConnectorManifests: async () => [],
      listOwnerConnectorTemplates: async () => [template(local), template(sibling)],
    },
  });
  mock.module(new URL("../connector-updates-read.ts", import.meta.url).href, {
    exports: { getConnectorInstallSnapshot: async () => snapshot },
  });
  mock.module(new URL("./installed-source-catalog.ts", import.meta.url).href, {
    exports: { readInstalledSourceCatalog: async () => ({ byConnector: {}, truncated: false, uncataloguedSources: [] }) },
  });
  mock.module("../../components/recordroom-shell-with-palette.tsx", {
    namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
  });
  mock.module("./getting-ready.tsx", {
    namedExports: {
      GettingReady: ({ install, name }: { install: (typeof installTargets)[number] | null; name: string }) => {
        if (install) installTargets.push(install);
        return React.createElement("button", { type: "button" }, install ? `Add ${name}` : `Check ${name}`);
      },
    },
  });

  ({ readAddSourceCatalog, findCatalogEntry } = await import("./add-source-catalog-read.ts"));
  ({ buildAddSourceList } = await import("./add-source-list-model.ts"));
  ({ AddSourceList } = await import("./add-source-list.tsx"));
  ({ default: ConnectServicePage } = await import("../../data-sources/add/[connector]/page.tsx"));
});

function render(element: React.ReactNode) {
  return renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never }, element));
}

async function assertListLinks() {
  const read = await readAddSourceCatalog();
  const dom = new JSDOM(render(React.createElement(AddSourceList, { model: buildAddSourceList(read), query: "" })));
  try {
    for (const key of [local, sibling] as const) {
      const row = dom.window.document.querySelector(`[data-testid="add-source-row-${key}"]`);
      const href = row?.querySelector("a")?.getAttribute("href");
      assert.equal(href, `/data-sources/add/${key}`);
      assert.ok(row?.textContent?.includes(names[key]));
    }
  } finally {
    dom.window.close();
  }
  return read;
}

const connect = (connector: keyof typeof names) => ConnectServicePage({ params: Promise.resolve({ connector }) });
function opensOwnSetup(key: keyof typeof names) {
  return (error: Error & { digest?: string }) => error.digest?.includes(`/connect/provider-auth/${key};`) === true;
}

test("one sibling’s package does not replace a registered connector’s own setup", async () => {
  setSnapshot([packageFor(sibling, siblingDigest)]);
  installTargets.length = 0;
  const read = await assertListLinks();
  const entry = findCatalogEntry(read, local);
  assert.ok(entry);
  assert.deepEqual(read.lifecycleFor(entry), { catalog: null, installed: null });
  await assert.rejects(connect(local), opensOwnSetup(local));
  assert.match(render(await connect(sibling)), />Add Second Archive<\/button>/);
  assert.deepEqual(installTargets, [{ connectorId: sibling, digest: siblingDigest }]);
});

test("two independently installed separator siblings keep their exact setup paths", async () => {
  setSnapshot([packageFor(local, revision), packageFor(sibling, siblingDigest)], [installedPackage(local, revision), installedPackage(sibling, siblingDigest)]);
  installTargets.length = 0;
  const read = await assertListLinks();
  for (const [key, digest] of [[local, revision], [sibling, siblingDigest]] as const) {
    const entry = findCatalogEntry(read, key);
    assert.ok(entry);
    assert.equal(read.lifecycleFor(entry)?.installed?.connector_id, key);
    assert.equal(read.lifecycleFor(entry)?.installed?.digest, digest);
  }
  await Promise.all([assert.rejects(connect(local), opensOwnSetup(local)), assert.rejects(connect(sibling), opensOwnSetup(sibling))]);
  assert.deepEqual(installTargets, []);
});

test("a package whose actionable id disagrees with its exact catalog key is not offered", async () => {
  setSnapshot([packageFor(local, revision, sibling)]);
  installTargets.length = 0;
  await assertListLinks();
  await Promise.all([assert.rejects(connect(local), opensOwnSetup(local)), assert.rejects(connect(sibling), opensOwnSetup(sibling))]);
  assert.deepEqual(installTargets, []);
});

test("a registered sibling cannot borrow the other source’s Update button", async () => {
  const { buildSourceUpdateModel } = await import("../[connector]/source-update-view-model.ts");
  const { readSourceDefinition } = await import("../[connector]/source-definition.ts");
  setSnapshot([packageFor(sibling, siblingDigest)], [installedPackage(sibling, revision)]);
  const { exactFamilies } = await readSourceDefinition(local);
  const readUpdate = async () => ({
    snapshot, exactFamilies,
    existingSources: { byConnector: {}, truncated: false },
  });
  assert.equal(await buildSourceUpdateModel(local, names[local], readUpdate), null);
  const own = await buildSourceUpdateModel(sibling, names[sibling], readUpdate);
  assert.ok(own && own !== "unavailable");
  assert.equal(own.connectorKey, sibling);
  assert.equal(own.targetDigest, siblingDigest);
});

test("Settings and the waiting mark keep both registered spellings apart", async () => {
  const { updateReadyFromPackages } = await import("../update-ready-for.ts");
  const { buildPackageRows } = await import("../../settings/packages/package-rows-model.ts");
  for (const [key, other] of [[local, sibling], [sibling, local]] as const) {
    setSnapshot([packageFor(key, siblingDigest)], [installedPackage(key, revision)]);
    const read = await readAddSourceCatalog();
    const waiting = updateReadyFromPackages(read);
    assert.equal(waiting?.(other), false);
    assert.equal(waiting?.(key), true);
    assert.deepEqual(buildPackageRows(read).filter((row) => row.canUpdate).map((row) => row.connectorKey), [key]);
  }
});

test("a review on one installed connector cannot mark its automatic sibling as waiting", async () => {
  const { updateReadyFromPackages } = await import("../update-ready-for.ts");
  const { parseConnectorAutoUpdate } = await import("../../lib/connector-auto-update-contract.ts");
  const { buildSourceUpdateModel } = await import("../[connector]/source-update-view-model.ts");
  setSnapshot([packageFor(local, siblingDigest), packageFor(sibling, siblingDigest)],
    [installedPackage(local, revision), installedPackage(sibling, revision)]);
  const autoUpdate = parseConnectorAutoUpdate({
    object: "connector_auto_update", data: { enabled: true, connectors: { [sibling]: { blocked: { at: null } } } },
  });
  const read = { ...await readAddSourceCatalog(), autoUpdate };
  const waiting = updateReadyFromPackages(read);
  assert.equal(waiting?.(sibling), true);
  assert.equal(waiting?.(local), false);
  const model = await buildSourceUpdateModel(local, names[local], async () => ({
    autoUpdate, snapshot, exactFamilies: read.exactFamilies, existingSources: { byConnector: {}, truncated: false },
  }));
  assert.ok(model && model !== "unavailable" && model.automatic);
});
