// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the pure connector-run-evidence projections.
 *
 * connector-run-evidence.js has no co-named test. The async
 * getLatestConnectorRunSummary needs the spine store and is out of scope
 * here; these tests pin the three pure, synchronous projections directly:
 *   - getConnectorRunEvidenceConnectorId: storage connector id gating,
 *   - getManifestRefreshPolicy: capabilities shape gating,
 *   - getMaximumStalenessSeconds: positive-finite-number gating.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { emitSpineEvent } from "../lib/spine.ts";
import {
  getConnectorRunEvidenceConnectorId,
  getLatestConnectorRunSummary,
  getLatestRunSummaryAcrossConnections,
  getManifestRefreshPolicy,
  getMaximumStalenessSeconds,
} from "../server/connector-run-evidence.ts";
import { getConnectorFreshnessEvidence } from "../server/connector-schema-builder.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";

async function withSpine(fn: () => Promise<void>): Promise<void> {
  initDb();
  try {
    await createPeopleStore().adoptInstallOwner("owner_local");
    await fn();
  } finally {
    closeDb();
  }
}

test("getConnectorRunEvidenceConnectorId returns the id only from a storage binding", () => {
  assert.equal(getConnectorRunEvidenceConnectorId({ connector_id: "gmail" }), "gmail");
  assert.equal(getConnectorRunEvidenceConnectorId({ connector_id: "" }), null);
  assert.equal(getConnectorRunEvidenceConnectorId({}), null);
  assert.equal(getConnectorRunEvidenceConnectorId(null), null);
});

test("getManifestRefreshPolicy reads capabilities.refresh_policy or null", () => {
  const policy = { mode: "automatic" };
  assert.deepEqual(getManifestRefreshPolicy({ capabilities: { refresh_policy: policy } }), policy);
  // No refresh_policy -> null.
  assert.equal(getManifestRefreshPolicy({ capabilities: {} }), null);
  // Non-object / array / missing capabilities -> null.
  assert.equal(getManifestRefreshPolicy({ capabilities: [] }), null);
  assert.equal(getManifestRefreshPolicy({ capabilities: "x" }), null);
  assert.equal(getManifestRefreshPolicy({}), null);
  assert.equal(getManifestRefreshPolicy(null), null);
});

test("getMaximumStalenessSeconds accepts a positive finite number only", () => {
  assert.equal(getMaximumStalenessSeconds({ maximum_staleness_seconds: 3600 }), 3600);
  assert.equal(getMaximumStalenessSeconds({ maximum_staleness_seconds: 0 }), null);
  assert.equal(getMaximumStalenessSeconds({ maximum_staleness_seconds: -1 }), null);
  assert.equal(getMaximumStalenessSeconds({ maximum_staleness_seconds: Number.POSITIVE_INFINITY }), null);
  assert.equal(getMaximumStalenessSeconds({ maximum_staleness_seconds: "3600" }), null);
  // Non-object / array / null policy -> null.
  assert.equal(getMaximumStalenessSeconds([]), null);
  assert.equal(getMaximumStalenessSeconds(null), null);
});

test("getLatestConnectorRunSummary scopes success evidence to the connector instance", async () => {
  await withSpine(async () => {
    await emitSpineEvent({
      data: { connector_instance_id: "cin_amazon_a" },
      event_type: "run.completed",
      object_id: "run_amazon_a",
      object_type: "run",
      occurred_at: "2026-08-01T00:00:00.000Z",
      run_id: "run_amazon_a",
      source_id: "amazon",
      source_kind: "connector",
      status: "succeeded",
    });
    await emitSpineEvent({
      data: { connector_instance_id: "cin_amazon_b" },
      event_type: "run.completed",
      object_id: "run_amazon_b",
      object_type: "run",
      occurred_at: "2026-08-02T00:00:00.000Z",
      run_id: "run_amazon_b",
      source_id: "amazon",
      source_kind: "connector",
      status: "succeeded",
    });

    const summary = await getLatestConnectorRunSummary("amazon", "owner_local", "succeeded", "cin_amazon_a");
    assert.equal(summary?.last_at, "2026-08-01T00:00:00.000Z");
  });
});

test("getLatestConnectorRunSummary shows a connection its own run, not a sibling's newer one", async () => {
  await withSpine(async () => {
    await emitSpineEvent({
      data: { connector_instance_id: "cin_amazon_a" },
      event_type: "run.completed",
      object_id: "run_a_new",
      object_type: "run",
      occurred_at: "2026-08-03T00:00:00.000Z",
      run_id: "run_a_new",
      source_id: "amazon",
      source_kind: "connector",
      status: "succeeded",
    });
    await emitSpineEvent({
      data: { connector_instance_id: "cin_amazon_b" },
      event_type: "run.failed",
      object_id: "run_b_old",
      object_type: "run",
      occurred_at: "2026-08-01T00:00:00.000Z",
      run_id: "run_b_old",
      source_id: "amazon",
      source_kind: "connector",
      status: "failed",
    });

    const b = await getLatestConnectorRunSummary("amazon", "owner_local", null, "cin_amazon_b");
    assert.deepEqual(b, { last_at: "2026-08-01T00:00:00.000Z", status: "failed" });
    assert.equal(await getLatestConnectorRunSummary("amazon", "owner_local", null, null), null);
    const any = await getLatestRunSummaryAcrossConnections("amazon", "owner_local");
    assert.equal(any?.last_at, "2026-08-03T00:00:00.000Z");
  });
});

test("run evidence covers only the connections it is given, never a sibling's newer run", async () => {
  await withSpine(async () => {
    const run = (id: string, instance: string, at: string, status: string) =>
      emitSpineEvent({
        data: { connector_instance_id: instance },
        event_type: status === "succeeded" ? "run.completed" : "run.failed",
        object_id: id,
        object_type: "run",
        occurred_at: at,
        run_id: id,
        source_id: "amazon",
        source_kind: "connector",
        status,
      });
    await run("run_a_new", "cin_amazon_a", "2026-08-03T00:00:00.000Z", "succeeded");
    await run("run_b_old", "cin_amazon_b", "2026-08-01T00:00:00.000Z", "failed");

    // Binding has a connector id but no instance id.
    const storageBinding = { connector_id: "amazon" };

    const scoped = await getConnectorFreshnessEvidence({
      connectionIds: ["cin_amazon_b"],
      manifest: null,
      ownerSubjectId: "owner_local",
      storageBinding,
    });
    assert.deepEqual(scoped.lastRun, { last_at: "2026-08-01T00:00:00.000Z", status: "failed" });
    assert.equal(scoped.lastSuccessfulRun, null);

    const none = await getConnectorFreshnessEvidence({ connectionIds: [], manifest: null, ownerSubjectId: "owner_local", storageBinding });
    assert.equal(none.lastRun, null);

    // A bound instance never widens the given set: it counts only if the set holds it.
    const boundOutside = await getConnectorFreshnessEvidence({
      connectionIds: ["cin_amazon_b"],
      manifest: null,
      ownerSubjectId: "owner_local",
      storageBinding: { connector_id: "amazon", connector_instance_id: "cin_amazon_a" },
    });
    assert.equal(boundOutside.lastRun, null);

    // Owner-wide surfaces (no set) still see the newest run of any connection.
    const owner = await getConnectorFreshnessEvidence({ manifest: null, ownerSubjectId: "owner_local", storageBinding });
    assert.equal(owner.lastRun?.last_at, "2026-08-03T00:00:00.000Z");
  });
});
