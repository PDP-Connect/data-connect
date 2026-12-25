// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { synthesizeConnectorVerdict } from "../runtime/connector-verdict-input.ts";
import type { RunRecord } from "../runtime/scheduler-domain-types.ts";
import { createPreRunGate } from "../runtime/scheduler/pre-run-gate.ts";
import { unresolvedOwnerActionEvidenceFromSummary } from "../server/owner-action-gate.ts";
import {
  productRunHistoryToConnectorRunSummary,
  projectConnectorSummaryConnectionHealth,
} from "../server/ref-control.ts";
import { createSchedulerStore, type SchedulerRunHistoryRecord } from "../server/stores/scheduler-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const CONNECTOR_ID = "test-connector";
const CONNECTION_ID = "cin_test";
const PREVIOUS_SUCCESS = "2026-05-19T11:00:00.000Z";
const STARTED = "2026-05-19T11:59:00.000Z";
const FINISHED = "2026-05-19T12:00:00.000Z";
const REAUTH_KEY =
  "owner_action:cin_test:reauth:stored_credential:credential_present_and_unrejected:credential_rejected";
const PRIOR_SKIP_ERROR = `attention_unresolved: credential_rejected (${REAUTH_KEY})`;
const priorSuccess: SchedulerRunHistoryRecord = {
  attempt: 1,
  checkpointSummary: null,
  completedAt: PREVIOUS_SUCCESS,
  connectorId: CONNECTOR_ID,
  connectorInstanceId: CONNECTION_ID,
  knownGaps: [],
  recordsEmitted: 1,
  runId: "run_success",
  source: { id: CONNECTOR_ID, kind: "connector" },
  startedAt: PREVIOUS_SUCCESS,
  status: "succeeded",
};

async function projectLatestWith(incoming: SchedulerRunHistoryRecord, scheduleErrorCode: string) {
  const store = createSchedulerStore();
  await store.appendRunHistory(priorSuccess);
  await store.appendRunHistory(incoming);
  const latest = await store.getLatestSettledRunHistoryForProductByConnectionId?.(CONNECTION_ID);
  const success = await store.getLatestRunHistoryForProductByConnectionId?.(CONNECTION_ID, "succeeded");
  assert.ok(latest, "the latest scheduler row is visible to the product store");
  assert.ok(success, "the previous successful run is visible to the product store");
  assert.equal(latest.status, incoming.status);
  assert.equal(latest.attempt, incoming.attempt);
  assert.equal(latest.error, incoming.error);
  const lastRun = productRunHistoryToConnectorRunSummary(latest, null);
  const lastSuccessfulRun = productRunHistoryToConnectorRunSummary(success, null);
  assert.equal(lastRun?.failure_reason, incoming.failureReason ?? incoming.error);
  const connectionHealth = projectConnectorSummaryConnectionHealth({
    attentionRecords: [],
    credential: { capable: true, present: true, rejected: false },
    freshness: { captured_at: PREVIOUS_SUCCESS, status: "current" },
    lastRun,
    lastSuccessfulRun,
    latestSettledRun: lastRun,
    nowIso: FINISHED,
    schedule: { enabled: true, human_attention_needed: false, last_error_code: scheduleErrorCode },
  });
  return {
    connection_health: connectionHealth,
    connection_id: CONNECTION_ID,
    rendered_verdict: synthesizeConnectorVerdict({
      manifestStreams: [],
      progress: null,
      refresh: null,
      report: [],
      runtimeOk: true,
      scheduleEvidence: { hasPriorSuccess: true, mode: "scheduled-active" },
      snapshot: connectionHealth,
    }),
  };
}

function makeGate(summary: Awaited<ReturnType<typeof projectLatestWith>>) {
  const recorded: RunRecord[] = [];
  const runtime = {
    notifiedAttentionSkips: new Map<string, string>(),
    notifiedNeedsHumanSkips: new Set<string>(),
    notifiedNotReadySkips: new Map<string, string>(),
  };
  const gate = createPreRunGate({
    getSourceHold: () => assert.fail("the attention gate must not read the source's runs"),
    hasMarkedRunInProgress: () => assert.fail("the attention gate must not read other runs"),
    hasUnresolvedAttention: () => unresolvedOwnerActionEvidenceFromSummary(summary),
    isRunActive: () => false,
    readinessChecker: () => ({ ready: true }),
    recordAndNotify: (record) => {
      recorded.push(record);
      return record;
    },
    runtime,
    tellPerson: () => assert.fail("the attention gate must not tell the person"),
    wasToldBefore: () => assert.fail("the attention gate must not read what was told"),
  });
  return { gate, recorded, runtime };
}

eachBackend("the scheduler's own settled attention skip cannot keep a repaired connection blocked", async () => {
  const summary = await projectLatestWith(
    {
      ...priorSuccess,
      attempt: 0,
      completedAt: FINISHED,
      error: PRIOR_SKIP_ERROR,
      recordsEmitted: 0,
      runId: null,
      startedAt: FINISHED,
      status: "skipped",
    },
    "scheduler_error"
  );
  assert.equal(unresolvedOwnerActionEvidenceFromSummary(summary), null);
  const { gate, recorded, runtime } = makeGate(summary);
  runtime.notifiedAttentionSkips.set(CONNECTION_ID, REAUTH_KEY);
  const decision = await gate.gateAttention(CONNECTOR_ID, CONNECTION_ID, CONNECTION_ID);
  assert.equal(decision.kind, "proceed");
  decision.commit?.();
  assert.equal(runtime.notifiedAttentionSkips.has(CONNECTION_ID), false);
  assert.deepEqual(recorded, [], "the prior skip must not record another skip");
});

eachBackend("a dispatched credential rejection still stops the next automatic run", async () => {
  const summary = await projectLatestWith(
    {
      ...priorSuccess,
      completedAt: FINISHED,
      error: "credential_rejected",
      failureReason: "credential_rejected",
      recordsEmitted: 0,
      runId: "run_rejected",
      startedAt: STARTED,
      status: "failed",
      terminalReason: "authentication_error",
    },
    "authentication_error"
  );
  assert.deepEqual(unresolvedOwnerActionEvidenceFromSummary(summary), {
    key: REAUTH_KEY,
    reason: "credential_rejected",
  });
  const { gate, recorded } = makeGate(summary);
  const decision = await gate.gateAttention(CONNECTOR_ID, CONNECTION_ID, CONNECTION_ID);
  assert.ok(decision.kind === "skip", "the stored credential rejection must block unattended collection");
  assert.deepEqual(recorded, [], "the gate is only a decision before commit");
  const resultingSkip = decision.commit();
  assert.equal(resultingSkip.status, "skipped");
  assert.equal(resultingSkip.error, PRIOR_SKIP_ERROR);
  assert.deepEqual(recorded, [resultingSkip]);
});

eachBackend("the newest settled entry leaves out those from before the clock was set back, when asked", async () => {
  const store = createSchedulerStore();
  const now = "2026-05-19T12:00:00.000Z";
  const newest = async (endedBy?: string) =>
    (await store.getLatestSettledRunHistoryForProductByConnectionId?.(CONNECTION_ID, endedBy))?.runId ?? null;
  await store.appendRunHistory({ ...priorSuccess, completedAt: "2026-05-29T12:00:00.000Z", runId: "run_future" });
  assert.equal(await newest(now), null);
  await store.appendRunHistory({ ...priorSuccess, completedAt: now, runId: "run_now" });
  assert.equal(await newest(now), "run_now");
  assert.equal(await newest(), "run_future");
});
