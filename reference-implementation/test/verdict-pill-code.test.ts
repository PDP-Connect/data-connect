// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTION_CONDITION_REASONS as REASONS, type ConnectionHealthCondition, type ConnectionHealthSnapshot } from "../runtime/connection-health.ts";
import { safeGreyVerdict, synthesizeRenderedVerdict, type StreamRollup } from "../runtime/rendered-verdict.ts";
import { archiveRenderedVerdict } from "../server/ref-control.ts";

function snapshot(overrides: Partial<Omit<ConnectionHealthSnapshot, "axes">> = {}, axes: Partial<ConnectionHealthSnapshot["axes"]> = {}): ConnectionHealthSnapshot {
  return {
    axes: { attention: "none", coverage: "complete", freshness: "fresh", outbox: "idle", remote_surface: "none", ...axes },
    badges: { stale: false, syncing: false },
    collection_rate: null,
    conditions: [],
    coverage_horizons: [],
    detail_gap_backlog: null,
    dominant_condition_id: null,
    ephemeral_browser_runtime: null,
    forward_disposition: "complete",
    last_success_at: null,
    local_device_outbox_counts: null,
    next_action: null,
    next_attempt_at: null,
    reason_code: null,
    remote_surface: null,
    state: "healthy",
    supporting_condition_ids: [],
    unknown_reasons: [],
    ...overrides,
  };
}

function condition(type: ConnectionHealthCondition["type"], status: ConnectionHealthCondition["status"], reason: string): ConnectionHealthCondition {
  return {
    current: true, expires_at: null, id: `${type}:${reason}`, message: reason, observed_at: null,
    origin: "connector", reason, reason_code: null, remediation: null, sensitivity: "owner", severity: "info", status, type,
  };
}

function stream(overrides: Partial<StreamRollup> = {}): StreamRollup {
  return {
    attention_open: false, collected: null, considered: null, coverage: "complete",
    gap_retryable: false, priority: "required", stream_id: "records", unfillable_accounted: false, ...overrides,
  };
}

const cases: readonly { code: string; label: string; snapshot: ConnectionHealthSnapshot; stream?: StreamRollup }[] = [
  { code: "healthy", label: "Healthy", snapshot: snapshot() },
  { code: "cannot_collect", label: "Can’t collect", snapshot: snapshot({ forward_disposition: "terminal", state: "degraded" }, { coverage: "terminal_gap", freshness: "stale" }), stream: stream({ coverage: "retryable_gap", gap_retryable: true }) },
  { code: "not_measured", label: "Not measured", snapshot: snapshot({}, { freshness: "unknown" }) },
  { code: "checking", label: "Checking", snapshot: snapshot({ badges: { stale: false, syncing: true }, forward_disposition: "checking", state: "idle" }, { coverage: "unknown" }), stream: stream({ coverage: "unknown" }) },
  { code: "syncing", label: "Syncing", snapshot: snapshot({ state: "idle" }, { outbox: "active" }) },
  { code: "collected_unverified", label: "Collected, not independently checked", snapshot: snapshot({
    conditions: [condition("SourceCoverageComplete", "unknown", REASONS.COVERAGE_REPORTED_COLLECTED)],
    state: "unknown", unknown_reasons: [REASONS.COVERAGE_REPORTED_COLLECTED],
  }, { coverage: "unknown" }), stream: stream({ coverage: "unknown", reported_collected: true }) },
  { code: "import_complete", label: "Import complete", snapshot: snapshot({ conditions: [
    condition("Fresh", "not_applicable", REASONS.FRESHNESS_NOT_APPLICABLE_COMPLETE),
    condition("CollectionSucceeded", "true", REASONS.COLLECTION_SUCCEEDED_IMPORT_COMPLETE),
  ] }, { freshness: "unknown" }) },
  { code: "missing_data", label: "Missing data", snapshot: snapshot({}, { coverage: "retryable_gap" }), stream: stream({ coverage: "retryable_gap", gap_retryable: true }) },
  { code: "missing_optional_data", label: "Missing optional data", snapshot: snapshot(), stream: stream({ coverage: "terminal_gap", priority: "optional" }) },
  { code: "records_stuck", label: "Some records stuck", snapshot: snapshot({
    conditions: [
      condition("LocalExporterAvailable", "false", REASONS.LOCAL_EXPORTER_DEAD_LETTER_BACKLOG),
      condition("BacklogClear", "false", REASONS.OUTBOX_DEAD_LETTER_BACKLOG),
    ],
    local_device_outbox_counts: { dead_letter: 1, total: 10001 },
    reason_code: "local_exporter_dead_letter_backlog", state: "degraded",
  }, { outbox: "stalled" }) },
  { code: "needs_refresh", label: "Needs refresh", snapshot: snapshot({
    forward_disposition: "owner_refresh_due", last_success_at: "2026-05-15T00:00:00.000Z", state: "idle",
  }, { freshness: "stale" }) },
];

for (const fixture of cases) {
  test(`${fixture.code}: evidence selects the code and the archive helper preserves it for an active connection`, () => {
    const verdict = synthesizeRenderedVerdict(fixture.snapshot, [fixture.stream ?? stream()], null, true);
    assert.equal(verdict.pill.code, fixture.code);
    assert.equal(verdict.pill.label, fixture.label);
    const ownerVerdict = archiveRenderedVerdict(verdict, "active");
    assert.deepEqual(JSON.parse(JSON.stringify(ownerVerdict)).pill, verdict.pill);
  });
}

test("archive helper selects distinct stable codes for archival and each terminal setup outcome", () => {
  const verdict = synthesizeRenderedVerdict(snapshot(), [stream()], null, true);
  const archived = archiveRenderedVerdict(verdict, "archived");
  const failed = archiveRenderedVerdict(verdict, "setup_failed");
  const expired = archiveRenderedVerdict(verdict, "setup_failed", {
    cause: "ttl_expired", connectorFailureReason: null, interruptedByRestart: false,
  });
  for (const [response, code, label] of [
    [archived, "archived", "Archived"],
    [failed, "setup_incomplete", "Setup never completed"],
    [expired, "setup_expired", "Expired while waiting for you"],
  ] as const) {
    assert.deepEqual(JSON.parse(JSON.stringify(response)).pill, { code, label, tone: "grey" });
  }
});

test("the invariant fallback verdict carries the not_measured code with its unchanged label and grey tone", () => {
  const fallback = safeGreyVerdict(snapshot());
  assert.deepEqual(JSON.parse(JSON.stringify(fallback)).pill, { code: "not_measured", label: "Not measured", tone: "grey" });
});
