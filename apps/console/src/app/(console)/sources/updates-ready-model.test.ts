// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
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

function sourcesByConnector(connectorIds: readonly string[]) {
  return Object.fromEntries(connectorIds.map((connectorId, index) => [
    connectorId,
    [{ displayName: `Data source ${index + 1}` }],
  ]));
}

test("counts one update for several accounts and aliases of the same service", () => {
  const packages = snapshot(["alpha", "beta", "gamma"]);
  assert.deepEqual(buildUpdatesReadyModel(packages, {
    alpha: [{ displayName: "Main" }, { displayName: "Work" }],
    "ghcr.io/library/alpha": [{ displayName: "" }],
    beta: [{ displayName: "Beta" }],
    gamma: [],
  }), { serviceCount: 2 });
});

test("counts only updates the install lifecycle can offer", () => {
  const packages = snapshot(["alpha", "beta", "gamma"]);
  const [alpha, beta, gamma] = packages.catalog;
  const catalog = [
    { ...alpha!, latest: false },
    { ...beta!, digest: packages.status[1]!.digest },
    { ...gamma!, bindings: { browser: { available: false } } },
  ];
  assert.equal(buildUpdatesReadyModel({ ...packages, catalog }, sourcesByConnector(["alpha", "beta", "gamma"])), null);
});

test("the demo covers singular and plural notice counts", () => {
  assert.equal(buildUpdatesReadyDemo("update-one").serviceCount, 1);
  assert.equal(buildUpdatesReadyDemo("update-four").serviceCount, 4);
});

test("an incomplete account inventory is unavailable even when it contains an update", async () => {
  const read = { existingSources: { byConnector: sourcesByConnector(["alpha"]), truncated: true }, snapshot: snapshot(["alpha"]) };
  assert.equal(await readUpdatesReadySafely(async () => read), "unavailable");
  const complete = await readUpdatesReadySafely(async () => ({ ...read, existingSources: { ...read.existingSources, truncated: false } }));
  assert.ok(complete && complete !== "unavailable");
  assert.equal(complete.serviceCount, 1);
  assert.equal(await readUpdatesReadySafely(async () => ({ existingSources: { byConnector: {}, truncated: false }, snapshot: snapshot([]) })), null);
});


test("an offline catalog with no reported update is unavailable", async () => {
  const packages = { ...snapshot([]), catalogUnavailableReason: "registry_unreachable" as const };
  assert.equal(await readUpdatesReadySafely(async () => ({
    existingSources: { byConnector: {}, truncated: false },
    snapshot: packages,
  })), "unavailable");
});
