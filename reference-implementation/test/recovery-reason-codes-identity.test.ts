// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_DEFECT_REASONS,
  INFORMATIONAL_RECOVERY_REASONS,
  OWNER_REQUIRED_REASONS,
  PROVIDER_PRESSURE_REASONS,
  RUNTIME_GENERIC_REASON_CODES,
  isSlowedDownReason,
} from "../runtime/recovery-reason-codes.ts";
import { SOURCE_PRESSURE_GAP_REASONS } from "../runtime/scheduler-source-pressure-cooldown.ts";
import { resolveSyncCause } from "../lib/sync-cause.ts";

test("rate-limit reasons agree in recovery and on the sync page", () => {
  for (const reason of ["fictional_service_rate_limited", "rate_limited", "fictional_rate_limited_other"]) {
    const expected = reason !== "fictional_rate_limited_other";
    assert.equal(isSlowedDownReason(reason), expected, reason);
    for (const evidence of [{ reason }, { connector_error: { code: reason } }]) {
      const cause = resolveSyncCause(evidence, "Example");
      assert.equal(cause.slowDown === true, expected, reason);
      if (expected) assert.equal(cause.sentence, "Example asked DataConnect to slow down.");
    }
  }
});

test("recovery reason consumers share the authoritative pressure set", () => {
  assert.strictEqual(
    PROVIDER_PRESSURE_REASONS,
    SOURCE_PRESSURE_GAP_REASONS,
    "SOURCE_PRESSURE_GAP_REASONS must be identical to PROVIDER_PRESSURE_REASONS"
  );

  // RUNTIME_GENERIC_REASON_CODES must contain all four reason sets.
  const expectedCodes = new Set([
    ...PROVIDER_PRESSURE_REASONS,
    ...OWNER_REQUIRED_REASONS,
    ...CONNECTOR_DEFECT_REASONS,
    ...INFORMATIONAL_RECOVERY_REASONS,
    "connector_transform_failed",
    "retry_exhausted",
    "run_cap_deferred",
    "source_unrepresentable",
    "temporary_unavailable",
  ]);
  assert.deepStrictEqual(
    RUNTIME_GENERIC_REASON_CODES,
    expectedCodes,
    "RUNTIME_GENERIC_REASON_CODES must contain all reason codes"
  );
});
