// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe } from "node:test";
import {
  HUMAN_INTERACTION_MANIFEST,
  MINIMAL_MANIFEST,
  asArray,
  asRecord,
  asRuntimeError,
  buildMultiStreamManifest,
  checkpointSummaryOf,
  closeServer,
  createTestConnector,
  fakeAdmitRunConnection,
  fetchJson,
  fetchRecords,
  issueOwnerToken,
  knownGapsOf,
  requireRunId,
  runTestConnector,
  setupConnector,
  startTestServer,
  toKnownGap,
  closeTrackedTestServers,
  type KnownGap,
  type RuntimeRunConnectorError,
  type TimelineBody,
  type TimelineEvent,
  withTestSourceDeclaration,
} from "./collection-profile.fixture.ts";

interface ProgressMessage {
  readonly attachment_hydration_failure_outcome?: unknown;
  readonly attachment_recovery_outcome?: unknown;
  readonly collection_rate?: unknown;
  readonly count?: number;
  readonly message?: string;
  readonly provider_budget?: unknown;
  readonly stream?: string;
  readonly total?: number;
  readonly type?: string;
}

function knownGapOf(event: TimelineEvent): KnownGap {
  return toKnownGap(event.data.known_gap);
}

// A list stream (`items`) plus a co-emitted child (`co_items`) that rides the
// parent's cursor and emits no STATE of its own. `co_items` declares its
// checkpoint parent via `state_stream: 'items'` — the shape Slack reactions /
// message_attachments and Gmail message_bodies use. The runtime must read that
// declaration so `co_items.checkpoint` follows the parent's committed cursor
// instead of a spurious `not_staged`.
function buildCoEmittedStreamManifest(connectorId = "test-co-emitted-stream") {
  return {
    ...MINIMAL_MANIFEST,
    connector_id: connectorId,
    streams: [
      ...MINIMAL_MANIFEST.streams,
      {
        coverage_strategy: "checkpoint_window",
        freshness_strategy: "scheduled_window",
        name: "co_items",
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            value: { type: "string" },
          },
          required: ["id"],
          type: "object",
        },
        semantics: "append_only",
        state_stream: "items",
      },
    ],
  };
}

describe("Collection Profile conformance", () => {
  after(closeTrackedTestServers);

  // ── 5. SKIP_RESULT handling ──

  test("runtime accepts SKIP_RESULT messages without error", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      { message: "Platform returned 429", reason: "rate_limited", stream: "items", type: "SKIP_RESULT" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      assert.equal(result.records_emitted, 0);

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const skippedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.stream_skipped");
      assert.ok(skippedEvent, "expected run.stream_skipped event");
      assert.equal(skippedEvent.status, "skipped");
      assert.equal(skippedEvent.stream_id, "items");
      const skippedSource = asRecord(skippedEvent.data.source);
      assert.equal(skippedSource.kind, "connector");
      assert.equal(skippedSource.id, connectorId);
      assert.equal(skippedEvent.data.reason, "rate_limited");
      assert.equal(skippedEvent.data.message, "Platform returned 429");
      const skippedKnownGap = knownGapOf(skippedEvent);
      assert.equal(skippedKnownGap.kind, "skip_result");
      // Section 5.5: an absent SKIP_RESULT.recovery_hint is not inferred from the
      // connector's `rate_limited` reason or its message. Gated action: `unknown`
      // (Section 5.11). The skip fact, message and reason are still recorded below.
      assert.equal(skippedKnownGap.recovery_hint?.action, "unknown");

      const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "expected run.completed event");
      const completedKnownGaps = knownGapsOf(completedEvent);
      assert.equal(completedKnownGaps.length, 1);
      assert.equal(completedKnownGaps[0]?.reason, "rate_limited");
      assert.deepEqual(asRecord(completedEvent.data.known_gaps_summary).by_reason, { rate_limited: 1 });
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  // openspec/changes/propagate-skip-result-diagnostics: SKIP_RESULT.diagnostics
  // is connector-authored evidence about *why* the skip happened (USAA export
  // page state, response-queue candidates, etc.). The runtime SHALL propagate
  // a bounded, redacted projection to the run.stream_skipped spine event and
  // to the known_gap so the owner can diagnose the failure offline.
  test("runtime forwards bounded SKIP_RESULT.diagnostics into the spine event and known gap", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const diagnostics = {
      artifact: {
        candidates: [
          { bodyBytes: 1247, contentType: "text/html", reason: "not_expected_body", source: "cdp", status: 200 },
        ],
        cdpError: null,
        cdpReady: true,
      },
      diag: {
        dialogs_open: 1,
        title: "USAA Checking",
        url: "https://www.usaa.com/my/checking?accountId=ACCT-CHK-0001",
      },
      error: "download_empty",
      phase: "export_artifact_wait_failed",
    };

    const { connectorPath, cleanup } = createTestConnector([
      { diagnostics, message: "export failed", reason: "export_no_download", stream: "items", type: "SKIP_RESULT" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const skippedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.stream_skipped");
      assert.ok(skippedEvent, "expected run.stream_skipped event");
      assert.ok(skippedEvent.data.diagnostics, "spine event should carry SKIP_RESULT.diagnostics");
      const skippedDiagnostics = asRecord(skippedEvent.data.diagnostics);
      assert.equal(skippedDiagnostics.phase, "export_artifact_wait_failed");
      assert.equal(asRecord(skippedDiagnostics.diag).url, "https://www.usaa.com/my/checking?accountId=ACCT-CHK-0001");
      const skippedArtifact = asRecord(skippedDiagnostics.artifact);
      assert.equal(skippedArtifact.cdpReady, true);
      assert.equal(asRecord(asArray(skippedArtifact.candidates)[0]).source, "cdp");
      assert.equal(skippedDiagnostics.error, "download_empty");

      const skippedKnownGap = asRecord(skippedEvent.data.known_gap);
      assert.ok(skippedKnownGap.diagnostics, "known_gap should carry diagnostics");
      assert.equal(asRecord(skippedKnownGap.diagnostics).phase, "export_artifact_wait_failed");

      const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "expected run.completed event");
      const completedKnownGaps = asArray(completedEvent.data.known_gaps);
      assert.ok(asRecord(completedKnownGaps[0]).diagnostics, "terminal known_gap should carry diagnostics");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime redacts secret-shaped strings inside SKIP_RESULT.diagnostics", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const diagnostics = {
      // password=… is a redaction trigger in boundGapString; 123456 is OTP-like.
      auth: "password=supersecret token=abc123",
      nested: { cookie: "cookie=sess_abc123" },
      otp_seen: "observed 123456 in dialog",
    };

    const { connectorPath, cleanup } = createTestConnector([
      { diagnostics, message: "redacted-path", reason: "export_no_download", stream: "items", type: "SKIP_RESULT" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const skippedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.stream_skipped");
      assert.ok(skippedEvent, "expected a skippedEvent timeline event to be present");
      const serialized = JSON.stringify(skippedEvent.data.diagnostics);
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      assert.doesNotMatch(serialized, /supersecret/, "password value must be redacted");
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      assert.doesNotMatch(serialized, /sess_abc123/, "nested cookie value must be redacted");
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      assert.doesNotMatch(serialized, /\b123456\b/, "6-digit OTP must be redacted");
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      assert.match(serialized, /\[REDACTED\]/);
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime persists only truthful closed Chase and USAA browser-surface evidence", async () => {
    for (const { browserSurface, expectedSurface } of [
      {
        browserSurface: {
          account_detail_marker_count: 0,
          activity_table_marker_count: 1,
          dashboard_marker_count: 1,
          managed_surface: "managed",
          navigation_marker_count: 0,
          parser_count: 0,
          phase: "final_snapshot",
          posture: "parser_zero",
          read_count: 2,
          route: "expected",
          surface: "chase_current_activity",
          target_count: 0,
          transaction_marker_count: 0,
          verified_empty_marker_count: 0,
          wait_outcome: "timed_out",
        },
        expectedSurface: {
          account_detail_marker_count: 0,
          activity_table_marker_count: 1,
          dashboard_marker_count: 1,
          managed_surface: "managed",
          navigation_marker_count: 0,
          parser_count: 0,
          phase: "final_snapshot",
          posture: "parser_zero",
          read_count: 2,
          route: "expected",
          surface: "chase_current_activity",
          target_count: 0,
          transaction_marker_count: 0,
          verified_empty_marker_count: 0,
          wait_outcome: "timed_out",
        },
      },
      {
        browserSurface: {
          account_detail_marker_count: 1,
          activity_table_marker_count: 0,
          dashboard_marker_count: 0,
          managed_surface: "managed",
          navigation_marker_count: 1,
          parser_count: 0,
          phase: "no_export_affordance",
          posture: "recognized",
          read_count: 1,
          route: "expected",
          surface: "usaa_transaction_export",
          target_count: 0,
          transaction_marker_count: 1,
          verified_empty_marker_count: 0,
          wait_outcome: "not_needed",
        },
        expectedSurface: {
          account_detail_marker_count: 1,
          activity_table_marker_count: 0,
          dashboard_marker_count: 0,
          managed_surface: "managed",
          navigation_marker_count: 1,
          parser_count: 0,
          phase: "no_export_affordance",
          posture: "recognized",
          read_count: 1,
          route: "expected",
          surface: "usaa_transaction_export",
          target_count: 0,
          transaction_marker_count: 1,
          verified_empty_marker_count: 0,
          wait_outcome: "not_needed",
        },
      },
      {
        // Exact final-gate false-empty attack: the runtime must derive
        // unexpected from zero evidence instead of trusting this claim.
        browserSurface: {
          account_detail_marker_count: 0,
          activity_table_marker_count: 0,
          dashboard_marker_count: 0,
          managed_surface: "managed",
          navigation_marker_count: 0,
          parser_count: 0,
          phase: "final_snapshot",
          posture: "verified_empty",
          read_count: 2,
          route: "expected",
          surface: "chase_current_activity",
          target_count: 0,
          transaction_marker_count: 0,
          verified_empty_marker_count: 0,
          wait_outcome: "timed_out",
        },
        expectedSurface: {
          account_detail_marker_count: 0,
          activity_table_marker_count: 0,
          dashboard_marker_count: 0,
          managed_surface: "managed",
          navigation_marker_count: 0,
          parser_count: 0,
          phase: "final_snapshot",
          posture: "unexpected",
          read_count: 2,
          route: "expected",
          surface: "chase_current_activity",
          target_count: 0,
          transaction_marker_count: 0,
          verified_empty_marker_count: 0,
          wait_outcome: "timed_out",
        },
      },
      {
        // USAA cannot persist Chase-only parser_zero even when a valid
        // account marker exists; runtime derives recognized instead.
        browserSurface: {
          account_detail_marker_count: 1,
          activity_table_marker_count: 0,
          dashboard_marker_count: 0,
          managed_surface: "managed",
          navigation_marker_count: 0,
          parser_count: 0,
          phase: "no_export_affordance",
          posture: "parser_zero",
          read_count: 1,
          route: "expected",
          surface: "usaa_transaction_export",
          target_count: 0,
          transaction_marker_count: 0,
          verified_empty_marker_count: 0,
          wait_outcome: "not_needed",
        },
        expectedSurface: {
          account_detail_marker_count: 1,
          activity_table_marker_count: 0,
          dashboard_marker_count: 0,
          managed_surface: "managed",
          navigation_marker_count: 0,
          parser_count: 0,
          phase: "no_export_affordance",
          posture: "recognized",
          read_count: 1,
          route: "expected",
          surface: "usaa_transaction_export",
          target_count: 0,
          transaction_marker_count: 0,
          verified_empty_marker_count: 0,
          wait_outcome: "not_needed",
        },
      },
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: localized test assertion preserves its explicit contract.
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;
      const forbidden = "https://private.example/alice?accountId=123456 token=secret";
      const diagnostics = {
        browser_surface: { ...browserSurface, raw_dom: forbidden },
        error: forbidden,
        page_title: "Alice checking",
      };
      const { connectorPath, cleanup } = createTestConnector([
        {
          diagnostics,
          message: "safe constant",
          reason: "export_affordance_missing",
          stream: "items",
          type: "SKIP_RESULT",
        },
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const skippedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.stream_skipped");
        assert.ok(skippedEvent);
        const expected = { browser_surface: expectedSurface };
        assert.deepEqual(skippedEvent.data.diagnostics, expected);
        assert.deepEqual(knownGapOf(skippedEvent).diagnostics, expected);
        const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
        assert.deepEqual(knownGapsOf(completedEvent)[0]?.diagnostics, expected);
        assert.ok(result.known_gaps, "expected known_gaps on the terminal result");
        assert.deepEqual(result.known_gaps[0]?.diagnostics, expected);
        assert.doesNotMatch(
          JSON.stringify({ completedEvent, skippedEvent }),
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          /private\.example|alice|accountId|123456|secret|raw_dom/i
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  });

  test("runtime replaces oversized SKIP_RESULT.diagnostics with a size_overflow sentinel", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    // 64 candidates × ~600 bytes JSON each ≈ 38 KiB > 8 KiB cap.
    // biome-ignore lint/suspicious/noEvolvingTypes: localized test assertion preserves its explicit contract.
    const candidates = [];
    for (let i = 0; i < 64; i += 1) {
      candidates.push({
        bodyBytes: 1024,
        contentType: "text/html",
        reason: "not_expected_body",
        source: "cdp",
        status: 200,
        url: `https://www.usaa.com/export/candidate/${i}?padding=${"X".repeat(400)}`,
      });
    }
    const diagnostics = { artifact: { candidates }, phase: "export_artifact_wait_failed" };

    const { connectorPath, cleanup } = createTestConnector([
      { diagnostics, message: "huge", reason: "export_no_download", stream: "items", type: "SKIP_RESULT" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const skippedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.stream_skipped");
      assert.ok(skippedEvent, "expected a skippedEvent timeline event to be present");
      assert.deepEqual(skippedEvent.data.diagnostics, { reason: "size_overflow", truncated: true });
      assert.deepEqual(knownGapOf(skippedEvent).diagnostics, { reason: "size_overflow", truncated: true });
      assert.equal(skippedEvent.data.reason, "export_no_download", "rest of SKIP_RESULT still propagates");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime drops non-object SKIP_RESULT.diagnostics without rejecting the message", async () => {
    for (const diagnostics of ["oops", [1, 2, 3], 123]) {
      // biome-ignore lint/performance/noAwaitInLoops: localized test assertion preserves its explicit contract.
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          diagnostics,
          message: "non-object diag",
          reason: "export_no_download",
          stream: "items",
          type: "SKIP_RESULT",
        },
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const skippedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.stream_skipped");
        assert.ok(skippedEvent, "SKIP_RESULT with non-object diagnostics still propagates");
        assert.equal(skippedEvent.data.diagnostics, undefined, "non-object diagnostics is dropped from spine payload");
        assert.equal(
          knownGapOf(skippedEvent).diagnostics,
          undefined,
          "non-object diagnostics is dropped from known gap"
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  });

  // ── 5b. Optional connector-declared `considered` denominator ──
  //
  // openspec/changes/define-connector-progress-evidence-contract (task 2.1):
  // a connector may declare an optional bounded `considered` count on
  // DETAIL_COVERAGE and inside SKIP_RESULT.diagnostics so partial-vs-complete is
  // real, not gap-only. It is treated as evidence only: a trusted value is a safe
  // non-negative integer; anything malformed or outside JavaScript's precise
  // integer range is dropped to `unknown` (omitted) rather than fabricating a
  // completeness denominator.
  // This tranche carries the value onto the existing per-stream spine events only;
  // it introduces no collection_report / coverage_axis / forward_disposition.

  test("runtime preserves a valid DETAIL_COVERAGE.considered count on the spine event", async () => {
    const manifest = buildMultiStreamManifest("considered-coverage");
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        considered: 42,
        hydrated_keys: ["k1", "k2"],
        reference_only: true,
        required_keys: ["k1", "k2"],
        state_stream: "items",
        stream: "other_items",
        type: "DETAIL_COVERAGE",
      },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const coverageEvent = (runTimeline.data || []).find(
        (event) => event.event_type === "run.detail_coverage_declared"
      );
      assert.ok(coverageEvent, "expected run.detail_coverage_declared event");
      assert.equal(coverageEvent.data.stream, "other_items");
      assert.equal(coverageEvent.data.required_keys, 2, "existing coverage counts still emitted");
      assert.equal(coverageEvent.data.hydrated_keys, 2);
      assert.equal(coverageEvent.data.considered, 42, "valid considered is preserved verbatim");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime drops malformed / unsafe DETAIL_COVERAGE.considered to unknown without rejecting", async (t) => {
    // Each value is NOT a safe non-negative integer, so none may be
    // trusted as a denominator: the field must be omitted (unknown), and the
    // run must still succeed (drop, don't reject) with its other coverage counts.
    const manifest = buildMultiStreamManifest("considered-coverage-bad");
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    t.after(() => closeServer(server));
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    // Each case emits no records or checkpoints and reads back its own run ID.
    for (const considered of [-1, 3.5, Number.NaN, Number.POSITIVE_INFINITY, "7", Number.MAX_SAFE_INTEGER + 1, null]) {
      const { connectorPath, cleanup } = createTestConnector([
        {
          considered,
          hydrated_keys: ["k1"],
          reference_only: true,
          required_keys: ["k1"],
          state_stream: "items",
          stream: "other_items",
          type: "DETAIL_COVERAGE",
        },
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "succeeded", `considered=${String(considered)} must not reject the run`);

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const coverageEvent = (runTimeline.data || []).find(
          (event) => event.event_type === "run.detail_coverage_declared"
        );
        assert.ok(coverageEvent, "coverage event still emitted");
        assert.equal(
          coverageEvent.data.considered,
          undefined,
          `considered=${String(considered)} must drop to unknown (omitted), never a trusted count`
        );
        assert.equal(coverageEvent.data.required_keys, 1, "other coverage counts unaffected");
      } finally {
        cleanup();
      }
    }
  });

  test("runtime accepts a boundary DETAIL_COVERAGE.considered of 0 and the max safe integer", async (t) => {
    const manifest = buildMultiStreamManifest("considered-coverage-edge");
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    t.after(() => closeServer(server));
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    for (const considered of [0, Number.MAX_SAFE_INTEGER]) {
      const { connectorPath, cleanup } = createTestConnector([
        {
          considered,
          hydrated_keys: ["k1"],
          reference_only: true,
          required_keys: ["k1"],
          state_stream: "items",
          stream: "other_items",
          type: "DETAIL_COVERAGE",
        },
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const coverageEvent = (runTimeline.data || []).find(
          (event) => event.event_type === "run.detail_coverage_declared"
        );
        assert.ok(coverageEvent, "expected a coverageEvent timeline event to be present");
        assert.equal(coverageEvent.data.considered, considered, `safe boundary considered=${considered} is trusted`);
      } finally {
        cleanup();
      }
    }
  });

  test("existing DETAIL_COVERAGE with no considered stays unknown (no field) and unchanged", async () => {
    const manifest = buildMultiStreamManifest("considered-coverage-absent");
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        gap_keys: [],
        hydrated_keys: ["k1"],
        optional_skip_keys: [],
        reference_only: true,
        required_keys: ["k1"],
        state_stream: "items",
        stream: "other_items",
        type: "DETAIL_COVERAGE",
      },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const coverageEvent = (runTimeline.data || []).find(
        (event) => event.event_type === "run.detail_coverage_declared"
      );
      assert.ok(coverageEvent, "coverage event emitted with prior shape");
      assert.equal(coverageEvent.data.considered, undefined, "absence stays unknown — never inferred from collected");
      assert.equal(coverageEvent.data.required_keys, 1);
      assert.equal(coverageEvent.data.hydrated_keys, 1);
      assert.equal(coverageEvent.data.gap_keys, 0);
      assert.equal(coverageEvent.data.optional_skip_keys, 0);
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime preserves a valid SKIP_RESULT.diagnostics.considered count", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        diagnostics: { considered: 1200, phase: "inventory_counted" },
        message: "declared a considered inventory",
        reason: "partial_export",
        stream: "items",
        type: "SKIP_RESULT",
      },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const skippedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.stream_skipped");
      assert.ok(skippedEvent, "expected run.stream_skipped event");
      const skippedDiagnostics = asRecord(skippedEvent.data.diagnostics);
      assert.equal(skippedDiagnostics.considered, 1200, "valid considered preserved on spine diagnostics");
      assert.equal(skippedDiagnostics.phase, "inventory_counted", "rest of diagnostics intact");
      assert.equal(
        asRecord(knownGapOf(skippedEvent).diagnostics).considered,
        1200,
        "considered also on known_gap diagnostics"
      );

      const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
      assert.equal(
        asRecord(knownGapsOf(completedEvent)[0]?.diagnostics).considered,
        1200,
        "considered survives to terminal known_gap"
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test(
    "runtime drops malformed / unsafe SKIP_RESULT.diagnostics.considered while keeping the rest of diagnostics",
    async (t) => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      t.after(() => closeServer(server));
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      for (const considered of [-5, 2.5, "900", Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
        const { connectorPath, cleanup } = createTestConnector([
          {
            diagnostics: { considered, note: "keep me", phase: "inventory_counted" },
            message: "bad considered",
            reason: "partial_export",
            stream: "items",
            type: "SKIP_RESULT",
          },
          { records_emitted: 0, status: "succeeded", type: "DONE" },
        ]);

        try {
          const result = await runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          });

          assert.equal(result.status, "succeeded", `considered=${String(considered)} must not reject the run`);
          const { body: runTimeline } = await fetchJson<TimelineBody>(
            `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
          );
          const skippedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.stream_skipped");
          assert.ok(skippedEvent, "skip event still emitted");
          const skippedDiagnostics = asRecord(skippedEvent.data.diagnostics);
          assert.equal(
            skippedDiagnostics.considered,
            undefined,
            `considered=${String(considered)} dropped to unknown, never trusted`
          );
          assert.equal(skippedDiagnostics.phase, "inventory_counted", "sibling diagnostics keys survive");
          assert.equal(skippedDiagnostics.note, "keep me", "unrelated diagnostics preserved");
        } finally {
          cleanup();
        }
      }
    }
  );

  // ── 5c. Tranche B — runtime collection-fact block (task 2.2a) ──
  //
  // openspec/changes/define-connector-progress-evidence-contract (task 2.2a):
  // the runtime attaches a per-stream `collection_facts` block to the terminal
  // event carrying ONLY objective run-local facts — per-stream collected count,
  // a declared considered value or `unknown` (never inferred from collected),
  // committed checkpoint status, the SKIP_RESULT reason, and the pending
  // recoverable detail-gap count. It does NOT carry a coverage condition or a
  // forward disposition — those are derived later by the control-plane
  // projection (Tranche C). The block is named `collection_facts` to keep it
  // distinct from the projection-derived `collection_report` the spec reserves
  // for the control-plane layer.

  test(
    "2.2a layer boundary: terminal collection_facts carries facts only, no coverage_axis / forward_disposition",
    async () => {
      // 2.7 layer-boundary guard, sharpened for Tranche B: the runtime NOW emits a
      // facts-only `collection_facts` block, but it must carry no coverage axis or
      // forward disposition — on the block OR on any per-stream entry. The
      // projection-derived `collection_report` key must remain absent on the
      // terminal event (that is Tranche C).
      const manifest = buildMultiStreamManifest("facts-block-layer-boundary");
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          considered: 9,
          hydrated_keys: ["k1"],
          reference_only: true,
          required_keys: ["k1"],
          state_stream: "items",
          stream: "other_items",
          type: "DETAIL_COVERAGE",
        },
        {
          diagnostics: { considered: 50 },
          message: "declared considered",
          reason: "partial_export",
          stream: "items",
          type: "SKIP_RESULT",
        },
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "expected run.completed event");

        // The projection-derived report and the derived axes never appear on the
        // runtime terminal event.
        assert.equal(
          completedEvent.data.collection_report,
          undefined,
          "no projection-derived collection_report on terminal event (Tranche C)"
        );
        assert.equal(completedEvent.data.coverage_axis, undefined, "no coverage_axis on the terminal event");
        assert.equal(
          completedEvent.data.forward_disposition,
          undefined,
          "no forward_disposition on the terminal event"
        );

        // The runtime facts block IS present, facts-only.
        const facts = asRecord(completedEvent.data.collection_facts);
        assert.ok(facts, "runtime collection_facts block present on terminal event");
        assert.equal(facts.reference_only, true, "facts block is a reference-only projection");
        assert.ok(Array.isArray(facts.streams), "facts block carries a per-stream array");
        const factsStreams = asArray(facts.streams).map(asRecord);
        assert.equal(factsStreams.length, 2, "one entry per in-scope stream");

        // No derived axis appears on the block or on any per-stream entry — this
        // is the layer boundary Tranche C alone is allowed to cross.
        assert.equal("coverage" in facts, false, "no coverage condition on the block");
        assert.equal("coverage_axis" in facts, false, "no coverage_axis on the block");
        assert.equal("forward_disposition" in facts, false, "no forward_disposition on the block");
        assert.equal("freshness" in facts, false, "no freshness on the block");
        assert.equal("refresh" in facts, false, "no refresh policy on the block");
        for (const entry of factsStreams) {
          assert.equal("coverage" in entry, false, `no coverage condition on entry ${entry.stream}`);
          assert.equal("coverage_axis" in entry, false, `no coverage_axis on entry ${entry.stream}`);
          assert.equal("forward_disposition" in entry, false, `no forward_disposition on entry ${entry.stream}`);
          assert.equal("freshness" in entry, false, `no freshness on entry ${entry.stream}`);
          assert.equal("refresh" in entry, false, `no refresh policy on entry ${entry.stream}`);
        }

        // The terminal known_gaps block (the existing carrier) is unchanged.
        assert.ok(Array.isArray(completedEvent.data.known_gaps), "existing known_gaps block still present");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "2.2a: one collection_facts entry per in-scope stream, each with collected + checkpoint, no verdict",
    async () => {
      // A two-stream success: each requested stream gets exactly one entry with a
      // raw collected count and a checkpoint fact, and NO coverage verdict.
      const manifest = buildMultiStreamManifest("facts-per-in-scope-stream");
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          data: { id: "i1", value: "a" },
          emitted_at: new Date().toISOString(),
          key: "i1",
          stream: "items",
          type: "RECORD",
        },
        {
          data: { id: "i2", value: "b" },
          emitted_at: new Date().toISOString(),
          key: "i2",
          stream: "items",
          type: "RECORD",
        },
        { cursor: { last: "i2" }, stream: "items", type: "STATE" },
        {
          data: { id: "o1", value: "c" },
          emitted_at: new Date().toISOString(),
          key: "o1",
          stream: "other_items",
          type: "RECORD",
        },
        { cursor: { last: "o1" }, stream: "other_items", type: "STATE" },
        { records_emitted: 3, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          scope: { streams: [{ name: "items" }, { name: "other_items" }] },
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
        const facts = asRecord(completedEvent.data.collection_facts);
        const factsStreams = asArray(facts.streams).map(asRecord);
        assert.ok(facts, "facts block present");

        const byStream = Object.fromEntries(factsStreams.map((entry) => [entry.stream, entry]));
        assert.deepEqual(Object.keys(byStream).sort(), ["items", "other_items"]);

        assert.equal(byStream.items.collected, 2, "items collected count is the raw per-stream emitted total");
        assert.equal(byStream.items.checkpoint, "committed", "committed STATE for items checkpoints committed");
        assert.equal(byStream.items.pending_detail_gaps, 0);
        assert.equal(byStream.items.skipped, null, "no skip for items");

        assert.equal(byStream.other_items.collected, 1, "other_items collected count is per-stream");
        assert.equal(byStream.other_items.checkpoint, "committed");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "2.2a: a co-emitted child stream (manifest state_stream) inherits its parent committed checkpoint, not not_staged",
    async () => {
      // Regression: Slack reactions / message_attachments and Gmail message_bodies
      // are co-emitted alongside their parent `messages` list stream, ride its
      // cursor, and emit NO STATE of their own. Before the fix the fact block
      // mapped such a child to itself, read no staged STATE for it, and reported
      // `checkpoint: not_staged` on a fully-succeeded run — which projects to an
      // `unknown` coverage instead of `complete` for a checkpoint_window stream.
      // With the manifest `state_stream` declaration the child inherits the
      // parent's committed checkpoint.
      const manifest = buildCoEmittedStreamManifest("facts-co-emitted-checkpoint");
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const asUrl = `http://localhost:${asPort}`;

      // The child emits records but NO STATE; only the parent `items` commits STATE.
      const { connectorPath, cleanup } = createTestConnector([
        {
          data: { id: "i1", value: "a" },
          emitted_at: new Date().toISOString(),
          key: "i1",
          stream: "items",
          type: "RECORD",
        },
        {
          data: { id: "c1", value: "x" },
          emitted_at: new Date().toISOString(),
          key: "c1",
          stream: "co_items",
          type: "RECORD",
        },
        {
          data: { id: "c2", value: "y" },
          emitted_at: new Date().toISOString(),
          key: "c2",
          stream: "co_items",
          type: "RECORD",
        },
        { cursor: { last: "i1" }, stream: "items", type: "STATE" },
        { records_emitted: 3, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          scope: { streams: [{ name: "items" }, { name: "co_items" }] },
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
        const facts = asRecord(completedEvent.data.collection_facts);
        const factsStreams = asArray(facts.streams).map(asRecord);
        assert.ok(facts, "facts block present");
        const byStream = Object.fromEntries(factsStreams.map((entry) => [entry.stream, entry]));

        assert.equal(byStream.items.checkpoint, "committed", "parent items committed its STATE");
        assert.equal(byStream.co_items.collected, 2, "co-emitted child collected its records");
        assert.equal(
          byStream.co_items.checkpoint,
          "committed",
          "co-emitted child inherits the parent committed checkpoint via manifest state_stream, not not_staged"
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "2.2a: a zero-record in-scope stream still gets an honest collected:0 entry, considered absent",
    async () => {
      // A stream the connector never emitted for is a fact (collected:0), not a
      // missing entry; and with no declared considered, the considered key is
      // absent (reads unknown) — never inferred to equal collected.
      const manifest = buildMultiStreamManifest("facts-zero-record-stream");
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          data: { id: "i1", value: "a" },
          emitted_at: new Date().toISOString(),
          key: "i1",
          stream: "items",
          type: "RECORD",
        },
        { records_emitted: 1, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          scope: { streams: [{ name: "items" }, { name: "other_items" }] },
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
        const facts = asRecord(completedEvent.data.collection_facts);
        const factsStreams = asArray(facts.streams).map(asRecord);
        const byStream = Object.fromEntries(factsStreams.map((entry) => [entry.stream, entry]));

        assert.ok(byStream.other_items, "zero-record in-scope stream still has an entry");
        assert.equal(byStream.other_items.collected, 0, "honest collected:0 for a stream that emitted nothing");
        assert.equal(
          "considered" in byStream.other_items,
          false,
          "no declared considered -> considered key absent (unknown)"
        );
        assert.equal(byStream.other_items.checkpoint, "not_staged", "no STATE staged for other_items -> not_staged");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test("2.2a: a SKIP_RESULT stream carries the skip fact, no complete verdict", async () => {
    // The runtime states the skip fact; deciding unsupported/etc is the
    // projection's job (Tranche C). The entry must NOT carry a coverage verdict.
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        message: "could not export",
        reason: "partial_export",
        recovery_hint: "retry_by_runtime",
        stream: "items",
        type: "SKIP_RESULT",
      },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
      const facts = asRecord(completedEvent.data.collection_facts);
      const factsStreams = asArray(facts.streams).map(asRecord);
      const itemsEntry = factsStreams.find((entry) => entry.stream === "items");

      assert.ok(itemsEntry, "items entry present");
      assert.ok(itemsEntry.skipped, "skip fact recorded on the entry");
      const itemsSkipped = asRecord(itemsEntry.skipped);
      assert.equal(itemsSkipped.reason, "partial_export", "skip reason carried verbatim");
      // The connector's `retry_by_runtime` hint is a suggestion. That action never
      // holds in this version (Section 5.11 predicate table), so the carried action is
      // `unknown`. The connector's hint is not an authorized runtime retry.
      assert.equal(itemsSkipped.recovery_action, "unknown", "gated recovery action carried");
      // No coverage verdict: the runtime states the skip, the projection decides.
      assert.equal("coverage" in itemsEntry, false, "no coverage condition on a skipped entry");
      assert.equal("forward_disposition" in itemsEntry, false, "no forward_disposition on a skipped entry");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("2.2a: a pending DETAIL_GAP shows pending_detail_gaps>=1 by count, not restated locators", async () => {
    const manifest = buildMultiStreamManifest("facts-pending-detail-gap");
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "i1", value: "a" },
        emitted_at: new Date().toISOString(),
        key: "i1",
        stream: "items",
        type: "RECORD",
      },
      {
        parent_stream: "items",
        reason: "temporary_unavailable",
        record_key: "i1",
        retryable: true,
        status: "pending",
        stream: "other_items",
        type: "DETAIL_GAP",
      },
      // No STATE staged -> the commit-gate does not fire on the unsatisfied
      // detail coverage (none declared), so the run completes with the gap pending.
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        scope: { streams: [{ name: "items" }, { name: "other_items" }] },
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
      const facts = asRecord(completedEvent.data.collection_facts);
      const factsStreams = asArray(facts.streams).map(asRecord);
      const gapEntry = factsStreams.find((entry) => entry.stream === "other_items");

      assert.ok(gapEntry, "detail-gap stream has an entry");
      assert.equal(gapEntry.pending_detail_gaps, 1, "pending recoverable detail gap counted on its stream");
      // The entry references the gap by count; per-item locators stay in the
      // existing detail_gaps block, not restated here.
      assert.equal("detail_locator" in gapEntry, false, "no per-item locators restated on the facts entry");
      assert.equal("record_key" in gapEntry, false, "no per-item record_key restated on the facts entry");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test(
    "2.2a: considered honesty — declared value carried, absence stays unknown, never set to collected",
    async () => {
      const manifest = buildMultiStreamManifest("facts-considered-honesty");
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        // items collects records but declares NO considered.
        {
          data: { id: "i1", value: "a" },
          emitted_at: new Date().toISOString(),
          key: "i1",
          stream: "items",
          type: "RECORD",
        },
        {
          data: { id: "i2", value: "b" },
          emitted_at: new Date().toISOString(),
          key: "i2",
          stream: "items",
          type: "RECORD",
        },
        { cursor: { last: "i2" }, stream: "items", type: "STATE" },
        // other_items declares an explicit considered = 7 via DETAIL_COVERAGE,
        // larger than what it collected, so partial-vs-complete is real.
        {
          considered: 7,
          hydrated_keys: ["k1", "k2"],
          reference_only: true,
          required_keys: ["k1", "k2"],
          state_stream: "items",
          stream: "other_items",
          type: "DETAIL_COVERAGE",
        },
        { records_emitted: 2, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          scope: { streams: [{ name: "items" }, { name: "other_items" }] },
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
        const facts = asRecord(completedEvent.data.collection_facts);
        const factsStreams = asArray(facts.streams).map(asRecord);
        const byStream = Object.fromEntries(factsStreams.map((entry) => [entry.stream, entry]));

        // items: collected 2 records, declared no considered -> considered absent.
        assert.equal(byStream.items.collected, 2);
        assert.equal("considered" in byStream.items, false, "no declared considered -> key absent (unknown)");

        // other_items: declared considered 7 wins, even though it collected 0.
        assert.equal(byStream.other_items.collected, 0, "other_items emitted no records");
        assert.equal(byStream.other_items.considered, 7, "declared DETAIL_COVERAGE.considered carried");
        assert.notEqual(
          byStream.other_items.considered,
          byStream.other_items.collected,
          "considered is NEVER set to collected"
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test("2.2a: declared considered prefers DETAIL_COVERAGE.considered over required_keys.length", async () => {
    const manifest = buildMultiStreamManifest("facts-considered-priority");
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        considered: 200, // explicit declared denominator wins over length 2
        hydrated_keys: ["k1", "k2"],
        reference_only: true,
        required_keys: ["k1", "k2"], // length 2
        state_stream: "items",
        stream: "other_items",
        type: "DETAIL_COVERAGE",
      },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        scope: { streams: [{ name: "items" }, { name: "other_items" }] },
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
      const facts = asRecord(completedEvent.data.collection_facts);
      const factsStreams = asArray(facts.streams).map(asRecord);
      const other = factsStreams.find((entry) => entry.stream === "other_items");
      assert.ok(other, "expected an other_items entry in collection_facts.streams");
      assert.equal(other.considered, 200, "declared considered wins over required_keys.length");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("2.2a: required_keys.length is the considered fallback when no considered is declared", async () => {
    const manifest = buildMultiStreamManifest("facts-considered-fallback");
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        hydrated_keys: ["k1", "k2", "k3"],
        reference_only: true,
        required_keys: ["k1", "k2", "k3"], // length 3 = fallback considered
        state_stream: "items",
        stream: "other_items",
        type: "DETAIL_COVERAGE",
      },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        scope: { streams: [{ name: "items" }, { name: "other_items" }] },
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
      const facts = asRecord(completedEvent.data.collection_facts);
      const factsStreams = asArray(facts.streams).map(asRecord);
      const other = factsStreams.find((entry) => entry.stream === "other_items");
      assert.ok(other, "expected an other_items entry in collection_facts.streams");
      assert.equal(other.considered, 3, "required_keys.length used as the considered fallback");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test(
    "2.2a: a list-stream DETAIL_COVERAGE (empty keys + considered) declares the considered denominator without blocking commit (task 4.1 mechanism)",
    async () => {
      // The mechanism GitHub's list collectors use (task 4.1): a list stream that
      // has no detail-hydration phase declares its enumerated inventory as
      // `considered` by emitting a DETAIL_COVERAGE for the LIST stream itself
      // (state_stream === stream) with EMPTY required_keys/hydrated_keys and an
      // explicit `considered`. Empty required_keys means the pre-commit coverage
      // gate has nothing to mark missing, so the committed STATE still commits, and
      // the terminal facts block carries the declared considered for that stream.
      const manifest = buildMultiStreamManifest("facts-list-considered");
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          data: { id: "i1", value: "a" },
          emitted_at: new Date().toISOString(),
          key: "i1",
          stream: "items",
          type: "RECORD",
        },
        {
          data: { id: "i2", value: "b" },
          emitted_at: new Date().toISOString(),
          key: "i2",
          stream: "items",
          type: "RECORD",
        },
        // List-level considered declaration: the run enumerated 5 items in its
        // boundary and emitted 2 of them (the other 3 were considered-not-collected,
        // e.g. filtered). Empty key arrays => no detail-hydration claim.
        {
          considered: 5,
          hydrated_keys: [],
          reference_only: true,
          required_keys: [],
          state_stream: "items",
          stream: "items",
          type: "DETAIL_COVERAGE",
        },
        { cursor: { last: "i2" }, stream: "items", type: "STATE" },
        { records_emitted: 2, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          scope: { streams: [{ name: "items" }] },
          state: null,
        });

        // The list-level coverage entry must NOT trip assertDetailCoverageSatisfiedBeforeCommit.
        assert.equal(result.status, "succeeded", "empty-key list coverage must not block the run");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
        const facts = asRecord(completedEvent.data.collection_facts);
        const factsStreams = asArray(facts.streams).map(asRecord);
        const items = factsStreams.find((entry) => entry.stream === "items");
        assert.ok(items, "items entry present in the facts block");
        assert.equal(items.collected, 2, "collected is the runtime emit count, not the declared considered");
        assert.equal(items.considered, 5, "the list-level DETAIL_COVERAGE.considered is carried as the denominator");
        assert.equal(items.checkpoint, "committed", "the committed STATE still commits despite the coverage entry");
        assert.equal(items.pending_detail_gaps, 0, "no detail gaps from an empty-key coverage entry");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "4.4: a steady-state list-considered DETAIL_COVERAGE carries `covered` onto the spine event AND the terminal facts block",
    async () => {
      // The steady-state full-sync shape (task 4.4): a fingerprint-suppressed stream
      // re-enumerated 5 items, emitted 0 (all unchanged), and declares
      // `considered: 5` with `covered: 5` (every item accounted for as
      // suppressed-unchanged). The runtime must carry BOTH the considered AND the
      // covered count through the spine event and onto the terminal facts block, so
      // the projection can read covered === considered → complete. `collected` is 0.
      const manifest = buildMultiStreamManifest("facts-list-covered");
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        // No RECORDs: a steady-state run where every enumerated item was unchanged.
        {
          considered: 5,
          covered: 5,
          hydrated_keys: [],
          reference_only: true,
          required_keys: [],
          state_stream: "items",
          stream: "items",
          type: "DETAIL_COVERAGE",
        },
        { cursor: { last: "i5" }, stream: "items", type: "STATE" },
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          scope: { streams: [{ name: "items" }] },
          state: null,
        });

        assert.equal(result.status, "succeeded", "empty-key list coverage must not block the run");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );

        // Spine event carries covered alongside considered.
        const coverageEvent = (runTimeline.data || []).find(
          (event) => event.event_type === "run.detail_coverage_declared"
        );
        assert.ok(coverageEvent, "expected run.detail_coverage_declared event");
        assert.equal(coverageEvent.data.considered, 5, "considered carried on the spine event");
        assert.equal(coverageEvent.data.covered, 5, "covered carried on the spine event");

        // Terminal facts block carries both, with collected 0.
        const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
        const facts = asRecord(completedEvent.data.collection_facts);
        const factsStreams = asArray(facts.streams).map(asRecord);
        const items = factsStreams.find((entry) => entry.stream === "items");
        assert.ok(items, "items entry present in the facts block");
        assert.equal(items.collected, 0, "collected is 0 — every item was suppressed-unchanged");
        assert.equal(items.considered, 5, "considered carried onto the facts block");
        assert.equal(items.covered, 5, "covered carried onto the facts block — the numerator the gate uses");
        assert.equal(items.checkpoint, "committed", "the committed STATE still commits");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "4.4: a malformed / unsafe DETAIL_COVERAGE.covered is dropped to unknown (omitted), considered preserved",
    async () => {
      // Same drop-don't-reject posture as considered: an unsafe covered count never
      // fabricates a numerator and never fails the run; it is simply omitted, and
      // the gate falls back to collected for that stream.
      for (const covered of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "4", Number.MAX_SAFE_INTEGER + 1]) {
        const manifest = buildMultiStreamManifest("facts-covered-bad");
        // biome-ignore lint/performance/noAwaitInLoops: localized test assertion preserves its explicit contract.
        const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
        const { asPort, rsPort } = server;
        const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
        const asUrl = `http://localhost:${asPort}`;

        const { connectorPath, cleanup } = createTestConnector([
          {
            considered: 5,
            covered,
            hydrated_keys: [],
            reference_only: true,
            required_keys: [],
            state_stream: "items",
            stream: "items",
            type: "DETAIL_COVERAGE",
          },
          { cursor: { last: "i5" }, stream: "items", type: "STATE" },
          { records_emitted: 0, status: "succeeded", type: "DONE" },
        ]);

        try {
          const result = await runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            scope: { streams: [{ name: "items" }] },
            state: null,
          });

          assert.equal(result.status, "succeeded", `covered=${String(covered)} must not reject the run`);
          const { body: runTimeline } = await fetchJson<TimelineBody>(
            `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
          );
          const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
          assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
          const factsStreams = asArray(asRecord(completedEvent.data.collection_facts).streams).map(asRecord);
          const items = factsStreams.find((entry) => entry.stream === "items");
          assert.ok(items, "expected an items entry in collection_facts.streams");
          assert.equal(items.considered, 5, `considered preserved while covered=${String(covered)} dropped`);
          assert.equal(items.covered, undefined, `covered=${String(covered)} must drop to unknown (omitted)`);
        } finally {
          cleanup();
          await closeServer(server);
        }
      }
    }
  );

  test(
    "2.2a: a RECORD/STATE/DONE-only connector still yields a valid facts block with unknown considered (task 2.6 at runtime scope)",
    async () => {
      // The portability floor: a connector that emits only RECORD/STATE/DONE — no
      // DETAIL_COVERAGE, no SKIP_RESULT — still produces a valid per-stream facts
      // block. Its considered axis is just absent (unknown); no derived axes.
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          data: { id: "i1", value: "a" },
          emitted_at: new Date().toISOString(),
          key: "i1",
          stream: "items",
          type: "RECORD",
        },
        { cursor: { last: "i1" }, stream: "items", type: "STATE" },
        { records_emitted: 1, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
        const facts = asRecord(completedEvent.data.collection_facts);
        const factsStreams = asArray(facts.streams).map(asRecord);
        assert.ok(facts, "facts block present for a RECORD/STATE/DONE-only connector");
        assert.equal(factsStreams.length, 1);
        const [entry] = factsStreams;
        assert.ok(entry, "expected one collection_facts.streams entry");
        assert.equal(entry.stream, "items");
        assert.equal(entry.collected, 1);
        assert.equal(entry.checkpoint, "committed");
        assert.equal("considered" in entry, false, "no considered evidence -> unknown (absent)");
        assert.equal("coverage" in entry, false);
        assert.equal("forward_disposition" in entry, false);
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test("2.2a (2.7 invariant): the facts block perturbs no existing terminal-event field", async () => {
    // Golden-payload regression: a representative success run still carries every
    // pre-existing terminal field with its prior shape; the only addition is the
    // additive collection_facts block.
    const manifest = buildMultiStreamManifest("facts-2-7-invariant");
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "i1", value: "a" },
        emitted_at: new Date().toISOString(),
        key: "i1",
        stream: "items",
        type: "RECORD",
      },
      { cursor: { last: "i1" }, stream: "items", type: "STATE" },
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        scope: { streams: [{ name: "items" }] },
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "expected a completedEvent timeline event to be present");
      const { data } = completedEvent;

      // Pre-existing terminal fields keep their presence and shape.
      assert.equal(data.records_emitted, 1, "records_emitted unchanged");
      assert.equal(data.records_flushed, 1, "records_flushed unchanged");
      assert.equal(data.buffered_records_dropped, 0, "buffered_records_dropped unchanged");
      assert.equal(data.persist_state, true, "persist_state unchanged");
      assert.equal(data.checkpoint_mode, "checkpointed_streaming", "checkpoint_mode unchanged");
      assert.equal(data.checkpoint_commit_status, "committed", "checkpoint_commit_status unchanged");
      assert.equal(data.state_streams_staged, 1, "state_streams_staged unchanged");
      assert.equal(data.state_streams_committed, 1, "state_streams_committed unchanged");
      assert.equal(data.known_gaps, undefined, "no known_gaps on a clean success (unchanged)");
      assert.equal(data.detail_gaps, undefined, "no detail_gaps on a clean success (unchanged)");

      // The only new field is the additive facts block.
      assert.ok(data.collection_facts, "collection_facts is the additive block");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("2.2a: the facts block also rides the run.failed terminal event, still facts-only", async () => {
    // buildRunTerminalData() composes the block for every terminal event; prove
    // it on a connector-reported failure too, with its collected/checkpoint facts
    // intact and still no derived axis.
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "i1", value: "a" },
        emitted_at: new Date().toISOString(),
        key: "i1",
        stream: "items",
        type: "RECORD",
      },
      { cursor: { last: "i1" }, stream: "items", type: "STATE" },
      { error: { message: "upstream 500", retryable: true }, records_emitted: 1, status: "failed", type: "DONE" },
    ]);

    try {
      // A connector-reported DONE(failed) resolves with status 'failed' (it does
      // not reject — the runtime recorded a clean terminal event for it).
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });
      assert.equal(result.status, "failed", "DONE(failed) resolves as failed");

      const { body: timeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const failedEvent = (timeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "expected run.failed terminal event");

      assert.ok(failedEvent.data.collection_facts, "collection_facts present on the failed terminal event");
      const facts = asRecord(failedEvent.data.collection_facts);
      const itemsEntry = asArray(facts.streams)
        .map(asRecord)
        .find((entry) => entry.stream === "items");
      assert.ok(itemsEntry, "expected an items entry in collection_facts.streams");
      assert.equal(itemsEntry.collected, 1, "collected count recorded on a failed run");
      // The failed run staged but committed no checkpoint (commit gates on success).
      assert.equal(itemsEntry.checkpoint, "not_committed", "staged-but-not-committed checkpoint on a failed run");
      assert.equal("coverage" in itemsEntry, false, "no coverage condition even on failure");
      assert.equal("forward_disposition" in itemsEntry, false, "no forward_disposition even on failure");
      assert.equal(failedEvent.data.coverage_axis, undefined, "no coverage_axis on the failed terminal event");
      assert.equal(
        failedEvent.data.forward_disposition,
        undefined,
        "no forward_disposition on the failed terminal event"
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime reports known gaps for partial flush then failed terminal state", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "partial_1", value: "landed before failure" },
        emitted_at: new Date().toISOString(),
        key: "partial_1",
        stream: "items",
        type: "RECORD",
      },
      { cursor: { last_id: "partial_1" }, stream: "items", type: "STATE" },
      {
        error: { message: "password=supersecret upstream 500", retryable: true },
        records_emitted: 1,
        status: "failed",
        type: "DONE",
      },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "failed");
      assert.equal(result.records_emitted, 1);
      assert.ok(result.known_gaps, "expected known_gaps on the terminal result");
      assert.ok(result.known_gaps.some((gap) => gap.kind === "run_failed"));

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "expected run.failed event");
      assert.equal(failedEvent.data.records_flushed, 1);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      const terminalKnownGaps = knownGapsOf(failedEvent);
      assert.ok(terminalKnownGaps.some((gap) => gap.kind === "run_failed"));
      assert.ok(terminalKnownGaps.some((gap) => gap.kind === "checkpoint_commit"));
      const runFailedGap = terminalKnownGaps.find((gap) => gap.kind === "run_failed");
      assert.ok(runFailedGap, "expected a run_failed known gap");
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      assert.match(runFailedGap.message ?? "", /\[REDACTED\]/);
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      assert.doesNotMatch(JSON.stringify(terminalKnownGaps), /supersecret/);
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime reports manual-action known gaps without persisting interaction responses", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-manual-gap-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'manual_login',
      stream: 'items',
      kind: 'manual_action',
      message: 'Complete platform login',
    }) + '\\n');
    return;
  }
  if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({
      type: 'DONE',
      status: 'cancelled',
      records_emitted: 0,
      error: { message: 'manual login cancelled', retryable: false },
    }) + '\\n');
    rl.close();
    process.exit(1);
  }
});
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        onInteraction: async () => ({
          data: { otp: "123456", password: "supersecret" },
          request_id: "manual_login",
          status: "cancelled",
          type: "INTERACTION_RESPONSE",
        }),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "cancelled");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "expected run.failed event for cancelled terminal status");
      const interactionGap = knownGapsOf(failedEvent).find((gap) => gap.kind === "interaction_required");
      assert.ok(interactionGap, "expected interaction-required known gap");
      assert.equal(interactionGap.recovery_hint?.action, "manual_action_required");
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      assert.doesNotMatch(JSON.stringify(runTimeline.data), /supersecret|123456/);
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("runtime rejects malformed SKIP_RESULT envelopes as protocol violations", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      { message: "missing reason content should fail", reason: "", stream: "items", type: "SKIP_RESULT" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      let capturedError: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        }),
        (err) => {
          capturedError = asRuntimeError(err);
          assert.equal(capturedError.failure_reason, "connector_protocol_violation");
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          assert.match(capturedError.message, /invalid SKIP_RESULT\.reason/);
          assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
          assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
          assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
          return true;
        }
      );

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
      );
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.stream_skipped"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted for malformed SKIP_RESULT envelopes");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime rejects SKIP_RESULT for undeclared streams as a protocol violation", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      { message: "wrong stream should fail", reason: "rate_limited", stream: "undeclared_items", type: "SKIP_RESULT" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      let capturedError: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        }),
        (err) => {
          capturedError = asRuntimeError(err);
          assert.equal(capturedError.failure_reason, "connector_protocol_violation");
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          assert.match(capturedError.message, /SKIP_RESULT for undeclared stream/);
          assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
          assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
          assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
          return true;
        }
      );

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
      );
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.stream_skipped"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted for undeclared-stream SKIP_RESULT envelopes");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime accepts PROGRESS messages without error", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;
    const seenProgress: ProgressMessage[] = [];
    const providerBudget = {
      circuit: {
        previous_state: "open",
        reason: "reset_timeout",
        state: "half_open",
        trigger: "before_request",
      },
      elapsed_ms: 1000,
      object: "provider_budget_circuit_transition",
      request_count: 2,
      retry_tokens_remaining: "unbounded",
    };

    const { connectorPath, cleanup } = createTestConnector([
      {
        count: 1,
        message: "Fetching first page",
        provider_budget: providerBudget,
        stream: "items",
        total: 3,
        type: "PROGRESS",
      },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        onProgress: (message: unknown) => {
          const msg = message as ProgressMessage;
          if (msg.type === "PROGRESS") {
            seenProgress.push(msg);
          }
        },
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      assert.equal(seenProgress.length, 1);
      const [firstProgress] = seenProgress;
      assert.ok(firstProgress, "expected one progress message");
      assert.equal(firstProgress.stream, "items");
      assert.equal(firstProgress.message, "Fetching first page");
      assert.equal(firstProgress.count, 1);
      assert.equal(firstProgress.total, 3);
      assert.deepEqual(firstProgress.provider_budget, providerBudget);

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const progressEvent = (runTimeline.data || []).find((event) => event.event_type === "run.progress_reported");
      assert.ok(progressEvent, "expected run.progress_reported event");
      assert.equal(progressEvent.status, "in_progress");
      assert.equal(progressEvent.stream_id, "items");
      const progressSource = asRecord(progressEvent.data.source);
      assert.equal(progressSource.kind, "connector");
      assert.equal(progressSource.id, connectorId);
      assert.equal(progressEvent.data.message, "Fetching first page");
      assert.equal(progressEvent.data.count, 1);
      assert.equal(progressEvent.data.total, 3);
      assert.deepEqual(progressEvent.data.provider_budget, providerBudget);
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime persists collection_rate in spine events and terminal event", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;
    const seenProgress: ProgressMessage[] = [];
    const collectionRate = {
      ceiling_interval_ms: 1000,
      ceiling_rate_per_min: 60,
      current_interval_ms: 1500,
      effective_rate_per_min: 40,
      last_backoff: { at_interval_ms: 2000, reason: "throttle" },
      object: "collection_rate",
    };
    const attachmentRecoveryOutcome = {
      admitted: 2,
      admitted_bytes: 200_000,
      attempted: 3,
      hydration_failed: 22,
      lookup_miss: 0,
      metadata_lookups: 3,
      object: "attachment_recovery_outcome",
      recovered: 2,
      run_cap_deferred: 3,
      served: 5,
    };
    const attachmentHydrationFailureOutcome = {
      blob_upload_http_4xx: 3,
      blob_upload_http_5xx: 4,
      blob_upload_integrity_failed: 6,
      blob_upload_invalid_response: 5,
      blob_upload_transport_failed: 2,
      imap_download_failed: 1,
      object: "attachment_hydration_failure_outcome",
      unclassified_failed: 1,
    };

    const { connectorPath, cleanup } = createTestConnector([
      {
        attachment_hydration_failure_outcome: attachmentHydrationFailureOutcome,
        attachment_recovery_outcome: attachmentRecoveryOutcome,
        collection_rate: collectionRate,
        message: "Collection rate 40/min (interval 1500ms; ceiling 60/min)",
        stream: "items",
        type: "PROGRESS",
      },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        onProgress: (message: unknown) => {
          const msg = message as ProgressMessage;
          if (msg.type === "PROGRESS") {
            seenProgress.push(msg);
          }
        },
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      assert.equal(seenProgress.length, 1);
      const [firstProgress] = seenProgress;
      assert.ok(firstProgress, "expected one progress message");
      assert.deepEqual(firstProgress.collection_rate, collectionRate);
      assert.deepEqual(firstProgress.attachment_recovery_outcome, attachmentRecoveryOutcome);
      assert.deepEqual(firstProgress.attachment_hydration_failure_outcome, attachmentHydrationFailureOutcome);

      // collection_rate must appear in the run.progress_reported spine event.
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const progressEvent = (runTimeline.data || []).find((event) => event.event_type === "run.progress_reported");
      assert.ok(progressEvent, "expected run.progress_reported event");
      assert.deepEqual(
        progressEvent.data.collection_rate,
        collectionRate,
        "collection_rate must be persisted in the spine event data"
      );
      assert.deepEqual(
        progressEvent.data.attachment_recovery_outcome,
        attachmentRecoveryOutcome,
        "the aggregate recovery outcome must be preserved on the existing progress spine event"
      );
      assert.deepEqual(
        progressEvent.data.attachment_hydration_failure_outcome,
        attachmentHydrationFailureOutcome,
        "the aggregate hydration failure stages must be preserved on the existing progress spine event"
      );

      // collection_rate must also appear on the terminal event for post-run
      // projection (the reference→snapshot plumbing hop).
      const completedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "expected run.completed event");
      assert.deepEqual(
        completedEvent.data.collection_rate,
        collectionRate,
        "collection_rate must be stamped on the terminal event for post-run snapshot derivation"
      );

      // This run emits zero RECORD/STATE messages, so no connector_instances
      // row is ever materialized (reconcile-active-summary-evidence design.md
      // "Health boundary" / spec.md "A connector-keyed catalog detail MAY
      // expose connection health/counts only when it resolves exactly one
      // visible connection... With zero or multiple connections it SHALL omit
      // connection health/counts"). connection_health is correctly omitted —
      // the collection_rate/spine-event assertions above already prove the
      // rate data itself is captured and persisted independent of connection
      // resolution.
      const { body: connectorDetail } = await fetchJson(`${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}`);
      assert.ok(connectorDetail, "connector detail must be accessible");
      assert.equal(
        connectorDetail.connection_resolution,
        "unresolved",
        "zero connections resolves to the typed unresolved projection"
      );
      assert.equal(
        connectorDetail.connection_health,
        null,
        "unresolved connector detail omits connection_health entirely, not a synthesized snapshot"
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test(
    "runtime rejects incomplete or mismatched attachment recovery aggregates before the progress spine",
    async (subT) => {
      const recoveryOutcome = {
        admitted: 1,
        admitted_bytes: 16,
        attempted: 1,
        hydration_failed: 1,
        lookup_miss: 0,
        metadata_lookups: 1,
        object: "attachment_recovery_outcome",
        recovered: 0,
        run_cap_deferred: 0,
        served: 1,
      };
      const failureOutcome = {
        blob_upload_http_4xx: 0,
        blob_upload_http_5xx: 0,
        blob_upload_integrity_failed: 0,
        blob_upload_invalid_response: 0,
        blob_upload_transport_failed: 0,
        imap_download_failed: 0,
        object: "attachment_hydration_failure_outcome",
        unclassified_failed: 1,
      };
      const invalidPairs = [
        {
          name: "recovery-only aggregate",
          progress: { attachment_recovery_outcome: recoveryOutcome },
        },
        {
          name: "failure-only aggregate",
          progress: { attachment_hydration_failure_outcome: failureOutcome },
        },
        {
          name: "mismatched aggregate sum",
          progress: {
            attachment_hydration_failure_outcome: failureOutcome,
            attachment_recovery_outcome: { ...recoveryOutcome, hydration_failed: 0 },
          },
        },
      ];

      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      subT.after(() => closeServer(server));
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;
      for (const invalidPair of invalidPairs) {
        // biome-ignore lint/performance/noAwaitInLoops: localized test assertion preserves its explicit contract.
        await subT.test(invalidPair.name, async () => {
          const { connectorPath, cleanup } = createTestConnector([
            {
              message: "Gmail served attachment-gap recovery summary",
              stream: "items",
              type: "PROGRESS",
              ...invalidPair.progress,
            },
            { records_emitted: 0, status: "succeeded", type: "DONE" },
          ]);

          try {
            let capturedError: RuntimeRunConnectorError | undefined;
            await assert.rejects(
              runTestConnector({
                collectionMode: "full_refresh",
                connectorId,
                connectorPath,
                manifest: MINIMAL_MANIFEST,
                onInteraction: async () => ({}),
                ownerToken,
                persistState: true,
                rsUrl: `http://localhost:${rsPort}`,
                state: null,
              }),
              (err) => {
                capturedError = asRuntimeError(err);
                assert.equal(capturedError.failure_reason, "connector_protocol_violation");
                return true;
              }
            );

            assert.ok(capturedError?.run_id, "protocol-violation errors should expose run_id for reference inspection");
            const { body: runTimeline } = await fetchJson<TimelineBody>(
              `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
            );
            assert.ok(
              !(runTimeline.data || []).some((event) => event.event_type === "run.progress_reported"),
              "invalid aggregate pairs must not enter the progress spine"
            );
            const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
            assert.ok(failedEvent, "invalid aggregate pairs must terminalize the run");
            assert.equal(failedEvent.data.reason, "connector_protocol_violation");
          } finally {
            cleanup();
          }
        });
      }
    }
  );

  test("a never-run connector has unresolved connection health", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const asUrl = `http://localhost:${server.asPort}`;
    try {
      const registration = await fetchJson(`${asUrl}/connectors`, {
        body: JSON.stringify(withTestSourceDeclaration(MINIMAL_MANIFEST)),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.ok(
        [200, 201].includes(registration.status),
        `connector registration failed: ${JSON.stringify(registration.body)}`
      );
      const detail = await fetchJson(`${asUrl}/_ref/connectors/${encodeURIComponent(MINIMAL_MANIFEST.connector_id)}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.connection_resolution, "unresolved");
      assert.equal(detail.body.connection_health, null);
    } finally {
      await closeServer(server);
    }
  });

  test("connection_health.collection_rate is null when no rate event has been emitted", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    // Run with a plain PROGRESS event that carries no collection_rate.
    const { connectorPath, cleanup } = createTestConnector([
      { count: 1, message: "Fetching page", stream: "items", total: 3, type: "PROGRESS" },
      {
        data: { id: "item_no_rate", value: "hello" },
        emitted_at: new Date().toISOString(),
        key: "item_no_rate",
        stream: "items",
        type: "RECORD",
      },
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        onProgress: () => undefined,
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");

      // Admission plus a real record materializes the connection, so the
      // resolved projection must report null when no rate event was emitted.
      const { body: connectorDetail } = await fetchJson(`${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}`);
      assert.ok(connectorDetail, "connector detail must be accessible");
      assert.equal(
        connectorDetail.connection_resolution,
        "resolved",
        "run admission and a real record materialize the connection"
      );
      assert.ok(connectorDetail.connection_health, "resolved connection health is present");
      assert.equal(
        connectorDetail.connection_health.collection_rate,
        null,
        "no rate is reported when the run emitted no rate event"
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test(
    "connection_health.collection_rate reflects the latest rate-change event for a genuinely materialized (resolved) connection",
    async () => {
      // Sol P2.5: the two zero-record tests above correctly prove the
      // zero-record/no-instance journey resolves to `unresolved` with
      // connection_health honestly omitted — but with no replacement test
      // proving the ORIGINAL claim (collection_rate reaches a RESOLVED
      // connection's connection_health), that projection path went unproven
      // entirely. This test uses an explicitly materialized connection (a
      // real RECORD message, so a connector_instances row genuinely exists)
      // to restore that coverage, kept separate from the zero-record
      // unresolved tests above.
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const asUrl = `http://localhost:${asPort}`;
      const registration = await fetchJson(`${asUrl}/connectors`, {
        body: JSON.stringify(withTestSourceDeclaration(MINIMAL_MANIFEST)),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.ok(
        [200, 201].includes(registration.status),
        `connector registration failed: ${JSON.stringify(registration.body)}`
      );
      // The owner-dashboard read surface (`getConnectorDetail`) is hardcoded
      // to REFERENCE_OWNER_SUBJECT_ID/OWNER_AUTH_DEFAULT_SUBJECT_ID
      // ('owner_local') — a real single-owner security boundary. Unlike
      // `setupConnector` (which issues 'test_user' for tests that don't need
      // dashboard visibility), this test explicitly needs the materialized
      // connection to actually resolve on the dashboard route below.
      const ownerToken = await issueOwnerToken(asUrl, "owner_local");
      const connectorId = MINIMAL_MANIFEST.connector_id;
      const collectionRate = {
        ceiling_interval_ms: 1000,
        ceiling_rate_per_min: 60,
        current_interval_ms: 1500,
        effective_rate_per_min: 40,
        last_backoff: { at_interval_ms: 2000, reason: "throttle" },
        object: "collection_rate",
      };

      const { connectorPath, cleanup } = createTestConnector([
        {
          collection_rate: collectionRate,
          message: "Collection rate 40/min (interval 1500ms; ceiling 60/min)",
          stream: "items",
          type: "PROGRESS",
        },
        {
          data: { id: "item_1", value: "hello" },
          emitted_at: new Date().toISOString(),
          key: "item_1",
          stream: "items",
          type: "RECORD",
        },
        { records_emitted: 1, status: "succeeded", type: "DONE" },
      ]);

      try {
        const result = await runTestConnector({
          // This test mints its owner token for subject 'owner_local' (see the
          // comment above), not `runTestConnector`'s 'test_user' admission
          // default, so it must override admission to materialize the SAME
          // subject the dashboard-visibility assertions below depend on.
          admitRunConnection: fakeAdmitRunConnection("owner_local"),
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          onProgress: () => undefined,
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "succeeded");
        assert.equal(result.records_emitted, 1);

        const { body: connectorDetail } = await fetchJson(
          `${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}`
        );
        assert.ok(connectorDetail, "connector detail must be accessible");
        assert.equal(
          connectorDetail.connection_resolution,
          "resolved",
          "a real record materializes a genuine connector_instances row — the connection resolves, not unresolved"
        );
        const health = connectorDetail.connection_health;
        assert.ok(health, "connection_health is present for a resolved connection");
        assert.deepEqual(
          health.collection_rate,
          {
            ceiling_interval_ms: collectionRate.ceiling_interval_ms,
            ceiling_rate_per_min: collectionRate.ceiling_rate_per_min,
            current_interval_ms: collectionRate.current_interval_ms,
            effective_rate_per_min: collectionRate.effective_rate_per_min,
            last_backoff: collectionRate.last_backoff,
          },
          "connection_health.collection_rate reflects the latest rate-change event for a genuinely resolved connection"
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test("runtime rejects malformed PROGRESS envelopes as protocol violations", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      { message: 42, stream: "items", type: "PROGRESS" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      let capturedError: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        }),
        (err) => {
          capturedError = asRuntimeError(err);
          assert.equal(capturedError.failure_reason, "connector_protocol_violation");
          assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
          assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
          assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
          assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
          return true;
        }
      );

      assert.ok(capturedError?.run_id, "protocol-violation errors should expose run_id for reference inspection");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
      );
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.progress_reported"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted for malformed PROGRESS envelopes");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime rejects malformed PROGRESS counters as protocol violations", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      { count: -1, message: "Fetching page", stream: "items", total: 3, type: "PROGRESS" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      let capturedError: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        }),
        (err) => {
          capturedError = asRuntimeError(err);
          assert.equal(capturedError.failure_reason, "connector_protocol_violation");
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          assert.match(capturedError.message, /invalid PROGRESS\.count/);
          assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
          assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
          assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
          assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
          return true;
        }
      );

      assert.ok(capturedError?.run_id, "protocol-violation errors should expose run_id for reference inspection");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
      );
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.progress_reported"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted for malformed PROGRESS counters");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime rejects malformed PROGRESS total counters as protocol violations", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      { count: 1, message: "Fetching page", stream: "items", total: -3, type: "PROGRESS" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      let capturedError: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        }),
        (err) => {
          capturedError = asRuntimeError(err);
          assert.equal(capturedError.failure_reason, "connector_protocol_violation");
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          assert.match(capturedError.message, /invalid PROGRESS\.total/);
          assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
          assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
          assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
          assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
          return true;
        }
      );

      assert.ok(capturedError?.run_id, "protocol-violation errors should expose run_id for reference inspection");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
      );
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.progress_reported"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted for malformed PROGRESS totals");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime rejects PROGRESS for undeclared streams as a protocol violation", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      { message: "wrong stream should fail", stream: "undeclared_items", type: "PROGRESS" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      let capturedError: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        }),
        (err) => {
          capturedError = asRuntimeError(err);
          assert.equal(capturedError.failure_reason, "connector_protocol_violation");
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          assert.match(capturedError.message, /PROGRESS for undeclared stream/);
          assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
          assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
          assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
          return true;
        }
      );

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
      );
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.progress_reported"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted for undeclared-stream PROGRESS envelopes");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");

      // Structured violation shape (vertical slice: progress_for_undeclared_stream).
      // These assertions make the "what exactly violated" answer machine-readable
      // and persisted in the timeline artifact, not just an opaque reason.
      assert.ok(failedEvent.data.violation, "run.failed should carry a structured data.violation");
      const violation = asRecord(failedEvent.data.violation);
      assert.equal(violation.subtype, "progress_for_undeclared_stream");
      assert.equal(violation.message_type, "PROGRESS");
      assert.equal(violation.stream, "undeclared_items");
      assert.equal(violation.received, "undeclared_items");
      assert.ok(Array.isArray(violation.expected), "violation.expected should be a list");
      const violationExpected = asArray(violation.expected);
      assert.ok(
        violationExpected.includes("items"),
        `violation.expected should list declared streams; got ${JSON.stringify(violationExpected)}`
      );
      assert.ok(
        !violationExpected.includes("undeclared_items"),
        "violation.expected must not include the offending stream"
      );
      // Anchor: the violation happened immediately after run.started (no other
      // events preceded it in this fixture).
      assert.equal(violation.last_valid_event_type, "run.started");
      assert.ok(
        typeof violation.last_valid_event_id === "string" && violation.last_valid_event_id.startsWith("evt_"),
        `violation.last_valid_event_id should be a spine event id; got ${String(violation.last_valid_event_id)}`
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime rejects unknown connector message types as protocol violations", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      { detail: "not part of the Collection Profile", type: "UNKNOWN_EVENT" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      let capturedError: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        }),
        (err) => {
          capturedError = asRuntimeError(err);
          assert.equal(capturedError.failure_reason, "connector_protocol_violation");
          assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
          assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
          assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
          assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
          assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 0);
          assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
          return true;
        }
      );

      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      assert.equal(bodyRecords.length, 0, "unknown messages should fail the run before any durable write");

      assert.ok(capturedError?.run_id, "protocol-violation errors should expose run_id for reference inspection");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
      );
      const runTypes = (runTimeline.data || []).map((event) => event.event_type);
      assert.ok(!runTypes.includes("run.completed"));
      assert.ok(runTypes.includes("run.failed"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted for unknown connector messages");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.state_streams_staged, 0);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime rejects invalid connector JSONL as a protocol violation", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-invalid-jsonl-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write('this is not valid jsonl\\n');
  rl.close();
  process.exit(0);
});
`,
      "utf-8"
    );

    try {
      let capturedError: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        }),
        (err) => {
          capturedError = asRuntimeError(err);
          assert.equal(capturedError.failure_reason, "connector_protocol_violation");
          assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
          assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
          assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
          assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
          assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 0);
          assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
          return true;
        }
      );

      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      assert.equal(bodyRecords.length, 0, "invalid JSONL should fail the run before any durable write");

      assert.ok(capturedError?.run_id, "invalid-JSONL errors should expose run_id for reference inspection");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
      );
      const runTypes = (runTimeline.data || []).map((event) => event.event_type);
      assert.ok(!runTypes.includes("run.completed"));
      assert.ok(runTypes.includes("run.failed"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted for invalid connector JSONL");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.state_streams_staged, 0);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });
});
