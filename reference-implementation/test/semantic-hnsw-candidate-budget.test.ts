// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { configuredPostgresSemanticHnswBuildTimeoutMs, semanticHnswCandidateBudgetMs } from "../server/postgres-storage.ts";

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
