// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A run that stopped keeps what started it and how many records the server saved, so the console can say whether
// a stopped sync comes back by itself and how much it copied. The count of records the connector handed over is
// not that number: some of those may still sit unsent when a run fails.

import { systemScope } from "../server/person-scope.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { productRunHistoryToConnectorRunSummary } from "../server/ref-control.ts";
import { type RunHistorySpineEvent, writeSqliteRunHistoryForSpineEvent } from "../server/stores/run-history-writer.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const AT = "2026-12-03T10:00:00.000Z";

function event(eventType: string, data: Record<string, unknown>, status: string): RunHistorySpineEvent {
  return {
    actorType: "runtime",
    connectorId: "github",
    connectorInstanceId: "cin_busy",
    data,
    eventType,
    occurredAt: AT,
    runId: "run-busy",
    status,
  };
}

function stoppedRun(extra: Record<string, unknown>) {
  initDb(makeTemporaryDbPath("pdpp-busy-facts-"));
  writeSqliteRunHistoryForSpineEvent(systemScope("test run-history write"), event("run.started", { trigger_kind: "manual" }, "running"));
  writeSqliteRunHistoryForSpineEvent(
    systemScope("test run-history write"),
    event(
      "run.failed",
      {
        reason: "ingest_endpoint_saturated",
        failure_message: "ingest_endpoint_saturated",
        records_emitted: 5000,
        ...extra,
      },
      "failed"
    )
  );
  const row = getDb().prepare("SELECT * FROM run_history WHERE run_id = 'run-busy'").get() as Record<string, unknown>;
  const facts = JSON.parse(String(row.facts_json)) as Record<string, unknown>;
  return {
    facts,
    summary: productRunHistoryToConnectorRunSummary(
      {
        completedAt: AT,
        startedAt: AT,
        status: "failed",
        factsJson: facts,
        failureReason: "ingest_endpoint_saturated",
        knownGaps: [],
        recordsEmitted: 5000,
        runId: "run-busy",
        connectorId: "github",
        attempt: 1,
        checkpointSummary: null,
        source: {},
      },
      null
    ),
  };
}

test("a stopped run keeps its trigger and the records the server saved, apart from the records emitted", () => {
  try {
    const { facts, summary } = stoppedRun({ records_accepted: 1200, trigger_kind: "scheduled" });
    assert.equal(facts.trigger_kind, "scheduled");
    assert.equal(facts.records_accepted, 1200);
    assert.equal(summary?.trigger_kind, "scheduled");
    assert.equal(summary?.records_accepted, 1200);
    assert.equal(summary?.records_emitted, 5000);
  } finally {
    closeDb();
  }
});

test("a stored records_accepted that is not a non-negative safe integer is not projected", () => {
  for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "12"]) {
    try {
      const { summary } = stoppedRun({ records_accepted: bad, trigger_kind: "scheduled" });
      assert.equal("records_accepted" in (summary ?? {}), false, String(bad));
      assert.equal(summary?.trigger_kind, "scheduled");
    } finally {
      closeDb();
    }
  }
});

test("a run recorded without them projects without them", () => {
  try {
    const { summary } = stoppedRun({});
    assert.equal("trigger_kind" in (summary ?? {}), false);
    assert.equal("records_accepted" in (summary ?? {}), false);
  } finally {
    closeDb();
  }
});
