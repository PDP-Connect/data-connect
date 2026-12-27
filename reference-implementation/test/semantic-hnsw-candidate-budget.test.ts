// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  configuredPostgresSemanticHnswBuildTimeoutMs,
  semanticHnswBuildRetryPlan,
  semanticHnswCandidateBudgetMs,
  semanticHnswDiskRoomDecision,
  semanticHnswOrphanHotIndexNames,
  type SemanticHnswHotIndexCatalogRow,
} from "../server/postgres-storage.ts";

test("per-candidate budget grows beyond a shared metadata deadline and caps at 12 hours", () => {
  const floor = 600_000;
  const small = semanticHnswCandidateBudgetMs(50_000, null, floor);
  const large = semanticHnswCandidateBudgetMs(4_714_118, null, floor);
  assert.equal(small, floor);
  assert.ok(large > 3_600_000);
  assert.ok(semanticHnswCandidateBudgetMs(4_714_118, 300, floor) > large);
  assert.equal(semanticHnswCandidateBudgetMs(1_000_000_000, 1, floor), 43_200_000);
  assert.equal(semanticHnswCandidateBudgetMs(50_000, NaN, floor), small);
});

test("an explicit build timeout caps every build; unset leaves the row-sized budget", () => {
  assert.equal(configuredPostgresSemanticHnswBuildTimeoutMs({ env: {} }), null);
  assert.equal(configuredPostgresSemanticHnswBuildTimeoutMs({ env: { PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS: "1500" } }), 1500);
  assert.equal(configuredPostgresSemanticHnswBuildTimeoutMs({ env: { PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS: "999999999" } }), 30 * 60 * 1000);
});

test("a timed-out build waits longer each time and its budget grows to the cap", () => {
  const hour = 60 * 60 * 1000;
  assert.deepEqual(semanticHnswBuildRetryPlan({ baseBudgetMs: hour, capMs: 12 * hour, failures: 0 }), {
    budgetMs: hour,
    waitMs: 0,
  });
  assert.deepEqual(semanticHnswBuildRetryPlan({ baseBudgetMs: hour, capMs: 12 * hour, failures: 1 }), {
    budgetMs: 2 * hour,
    waitMs: hour,
  });
  assert.deepEqual(semanticHnswBuildRetryPlan({ baseBudgetMs: hour, capMs: 12 * hour, failures: 3 }), {
    budgetMs: 8 * hour,
    waitMs: 4 * hour,
  });
  // At the cap the budget stops growing; the wait still grows to its limit.
  assert.equal(semanticHnswBuildRetryPlan({ baseBudgetMs: hour, capMs: 12 * hour, failures: 10 }).budgetMs, 12 * hour);
  assert.equal(
    semanticHnswBuildRetryPlan({ baseBudgetMs: hour, capMs: 12 * hour, failures: 10 }).waitMs,
    7 * 24 * hour
  );
  // An explicit operator timeout is the cap: no room to grow, wait still applies.
  assert.deepEqual(semanticHnswBuildRetryPlan({ baseBudgetMs: 100, capMs: 100, failures: 2 }), {
    budgetMs: 100,
    waitMs: 2 * hour,
  });
});

test("disk room: unknown builds, enough builds, too little defers", () => {
  const rows = 100_000;
  const required = semanticHnswDiskRoomDecision({ estimatedRows: rows, freeBytes: null });
  assert.equal(required.action, "unknown");
  assert.ok(required.requiredBytes > 0);
  assert.equal(
    semanticHnswDiskRoomDecision({ estimatedRows: rows, freeBytes: required.requiredBytes }).action,
    "build"
  );
  assert.equal(
    semanticHnswDiskRoomDecision({ estimatedRows: rows, freeBytes: required.requiredBytes - 1 }).action,
    "defer"
  );
});

test("orphan sweep names only builder-made indexes of connections that no longer exist", () => {
  const hotName = (instance: string) =>
    `idx_pg_semantic_hnsw_hot_${createHash("md5").update(instance).digest("hex").slice(0, 16)}`;
  const row = (
    instance: string,
    overrides: Partial<SemanticHnswHotIndexCatalogRow> = {}
  ): SemanticHnswHotIndexCatalogRow => ({
    accessMethod: "hnsw",
    indexExpression: "(embedding)::vector(384)",
    keyColumnCount: 1,
    name: hotName(instance),
    operatorClass: "vector_cosine_ops",
    predicate: `((connector_instance_id = '${instance}'::text) AND (vector_dims(embedding) = 384))`,
    tableName: "semantic_search_blob",
    totalColumnCount: 1,
    ...overrides,
  });
  const existing = new Set(["cin_shrunk", "cin_present"]);
  const names = semanticHnswOrphanHotIndexNames(
    [
      row("cin_gone"),
      row("cin_gone_dense", { name: `${hotName("cin_gone_dense")}_dense` }),
      // Only shrank: still a known connection, its index stays.
      row("cin_shrunk"),
      row("cin_present"),
      // Not the builder's own shape or name: never touched.
      row("cin_gone_wrong_name", { name: "idx_pg_semantic_hnsw_hot_legacy_fixture" }),
      row("cin_gone_wrong_table", { tableName: "records" }),
      row("cin_gone_wrong_predicate", { predicate: "(vector_dims(embedding) = 384)" }),
      row("cin_gone_wrong_method", { accessMethod: "btree" }),
    ],
    existing
  );
  assert.deepEqual(names, [hotName("cin_gone"), `${hotName("cin_gone_dense")}_dense`]);
});
