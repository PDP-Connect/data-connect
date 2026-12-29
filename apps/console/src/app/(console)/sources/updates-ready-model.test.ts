// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildOwnerConnectorCatalog } from "../lib/connection-catalog.ts";
import { buildConnectorInstallLifecycleByConnector, connectorLookupKey } from "../lib/connector-install-presentation.ts";
import { packagesCopy, buildPackageRows } from "../settings/packages/package-rows-model.ts";
import type { ConnectorInstallSnapshot } from "../lib/connector-install-contract.ts";
import { buildUpdatesReadyDemo, buildUpdatesReadyModel, readUpdatesReadySafely } from "./updates-ready-model.ts";

function snapshot(connectorIds: readonly string[]): ConnectorInstallSnapshot {
  return {
    catalog: connectorIds.map((connectorId) => ({
      bindings: {},
      connector_id: connectorId,
      connector_key: connectorId,
      digest: `sha256:${"b".repeat(64)}`,
      latest: true,
      version: "2.0.0",
    })),
    status: connectorIds.map((connectorId) => ({
      activated_at: "2026-11-20T00:00:00Z",
      bindings: {},
      config_digest: "sha256:config",
      connector_id: connectorId,
      digest: `sha256:${"a".repeat(64)}`,
      entrypoint_sha256: "sha256:entrypoint",
      manifest_sha256: "sha256:manifest",
      provenance_sha256: "sha256:provenance",
      registry: "registry.example",
      repository: `library/${connectorId}`,
      version: "1.0.0",
    })),
  };
}

function read(packages: ConnectorInstallSnapshot, existingConnectionCounts: Record<string, number> = {}) {
  const lifecycles = buildConnectorInstallLifecycleByConnector(packages.catalog, packages.status);
  return {
    catalog: buildOwnerConnectorCatalog([], [], packages.catalog),
    existingConnectionCounts,
    lifecycleFor: (entry: { connectorKey: string }) => lifecycles[connectorLookupKey(entry.connectorKey)] ?? null,
  };
}

test("counts only packages the Settings table can update", () => {
  const packages = snapshot(["alpha", "beta", "gamma"]);
  const [alpha, beta, gamma] = packages.catalog;
  const catalog = [
    { ...alpha!, latest: false },
    { ...beta!, digest: packages.status[1]!.digest },
    { ...gamma!, bindings: { browser: { available: false } } },
  ];
  assert.equal(buildUpdatesReadyModel(read({ ...packages, catalog })), null);
});

test("the demo covers singular and plural notice counts", () => {
  assert.equal(buildUpdatesReadyDemo("update-one").serviceCount, 1);
  assert.equal(buildUpdatesReadyDemo("update-four").serviceCount, 4);
});

test("an incomplete or offline package inventory cannot claim counts", async () => {
  const packages = read(snapshot(["alpha"]));
  assert.equal(await readUpdatesReadySafely(async () => ({ ...packages, packageInventoryIncomplete: true })), "unavailable");
  assert.equal(await readUpdatesReadySafely(async () => ({ ...packages, catalogTransientlyUnavailable: true })), "unavailable");
  assert.deepEqual(await readUpdatesReadySafely(async () => packages), { serviceCount: 1, waitingFor: new Set(["alpha"]) });
});

test("the banner counts the same packages as Settings, including unconnected packages", () => {
  const packages = read(snapshot(["apple-contacts", "unconnected"]), {
    apple_contacts: 1,
    "https://registry.pdpp.dev/connectors/apple-contacts": 1,
  });
  const rows = buildPackageRows(packages);
  assert.equal(rows.find((row) => row.connectorKey === "apple-contacts")?.uninstallBlock, "Can’t uninstall while 2 accounts use it.");
  assert.equal(rows.find((row) => row.connectorKey === "unconnected")?.canUninstall, true);
  assert.equal(rows.filter((row) => row.canUpdate).length, 2);
  assert.deepEqual(buildUpdatesReadyModel(packages), { serviceCount: 2, waitingFor: new Set(["apple-contacts", "unconnected"]) });
});

test("the banner does not call a package with no data source a data source", () => {
  const model = buildUpdatesReadyModel(read(snapshot(["unconnected"])));
  assert.deepEqual(model, { serviceCount: 1, waitingFor: new Set(["unconnected"]) });
  assert.equal(packagesCopy.availableFor(1), "An update is ready for 1 service.");
  assert.equal(packagesCopy.availableFor(2), "Updates are ready for 2 services.");
});

test("only updates needing a decision are marked on the list", () => {
  const packages = snapshot(["automatic", "needs_review"]);
  const digest = packages.catalog[1]!.digest;
  const held = { digest, at: null, kinds: [], reason: "renames_records" as const, version: "2.0.0" };
  const autoUpdate = { enabled: true, connectors: new Map([["needs-review", {
    held, installFailed: null, mayBeCause: null, skipped: null, skippedDigests: [], updatedAt: null, updatedVersion: null,
  }]]) };
  assert.deepEqual(buildUpdatesReadyModel({ ...read(packages), autoUpdate }), {
    serviceCount: 1, waitingFor: new Set(["needs-review"]),
  });
});
