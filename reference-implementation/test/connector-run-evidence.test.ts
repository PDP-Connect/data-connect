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
import { personScopeFromBearer } from "../server/person-scope.ts";
import test from "node:test";

import { emitSpineEvent, listSpineCorrelations, type SpineCorrelationPage } from "../lib/spine.ts";
import {
  getConnectorRunEvidenceConnectorId,
  getLatestConnectorRunSummary,
  getLatestRunSummaryAcrossConnections,
  getManifestRefreshPolicy,
  getMaximumStalenessSeconds,
  getSavingStop,
  type NewestRunReader,
  RUN_PAGE_READS_AT_ONCE,
  sharedRunPages,
} from "../server/connector-run-evidence.ts";
import { getConnectorFreshnessEvidence } from "../server/connector-schema-builder.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";

const ownerScope = personScopeFromBearer({ subject_id: "owner_local" });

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

    const summary = await getLatestConnectorRunSummary("amazon", ownerScope, "succeeded", "cin_amazon_a");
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

    const b = await getLatestConnectorRunSummary("amazon", ownerScope, null, "cin_amazon_b");
    assert.deepEqual(b, { last_at: "2026-08-01T00:00:00.000Z", status: "failed" });
    assert.equal(await getLatestConnectorRunSummary("amazon", ownerScope, null, null), null);
    const any = await getLatestRunSummaryAcrossConnections("amazon", ownerScope);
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
      person: ownerScope,
      storageBinding,
    });
    assert.deepEqual(scoped.lastRun, { last_at: "2026-08-01T00:00:00.000Z", status: "failed" });
    assert.equal(scoped.lastSuccessfulRun, null);

    const none = await getConnectorFreshnessEvidence({ connectionIds: [], manifest: null, person: ownerScope, storageBinding });
    assert.equal(none.lastRun, null);

    // A bound instance never widens the given set: it counts only if the set holds it.
    const boundOutside = await getConnectorFreshnessEvidence({
      connectionIds: ["cin_amazon_b"],
      manifest: null,
      person: ownerScope,
      storageBinding: { connector_id: "amazon", connector_instance_id: "cin_amazon_a" },
    });
    assert.equal(boundOutside.lastRun, null);

    // Owner-wide surfaces (no set) still see the newest run of any connection.
    const owner = await getConnectorFreshnessEvidence({ manifest: null, person: ownerScope, storageBinding });
    assert.equal(owner.lastRun?.last_at, "2026-08-03T00:00:00.000Z");
  });
});

/** The newest run of a connection inside one person's own runs: what the callers of getSavingStop supply. */
function runsOf(person: string): NewestRunReader {
  return async (sourceId, instanceId) =>
    (await listSpineCorrelations("run", { connectorInstanceId: instanceId, limit: 1, sourceId, sourceKind: "connector", subjectId: person })).summaries[0];
}

async function emitRun(runId: string, instanceId: string, at: string, terminal: { event_type: string; status: string; reason?: string; resumeTry?: number } | null, subjectId?: string) {
  const base = { object_id: runId, object_type: "run", run_id: runId, source_id: "chatgpt", source_kind: "connector", ...(subjectId ? { subject_id: subjectId } : {}) };
  await emitSpineEvent({ ...base, data: { boot_epoch: "11111111-1111-4111-8111-111111111111", connector_instance_id: instanceId, seq: 1, ...(terminal?.resumeTry ? { saving_resume_try: terminal.resumeTry } : {}) }, event_type: "run.started", occurred_at: at, status: "started" });
  if (terminal) {
    await emitSpineEvent({
      ...base,
      data: {
        connector_instance_id: instanceId,
        ...(terminal.reason ? { reason: terminal.reason } : {}),
      },
      event_type: terminal.event_type,
      occurred_at: new Date(Date.parse(at) + 60_000).toISOString(),
      status: terminal.status,
    });
  }
}

const STALLED = { event_type: "run.failed", reason: "ingest_storage_stalled", status: "failed" } as const;
const OTHER_FAILURE = { event_type: "run.failed", reason: "session_expired", status: "failed" } as const;

test("getSavingStop names the end of a sync that stopped because DataConnect could not save, on any trigger", async () => {
  await withSpine(async () => {
    await emitRun("run_exh_1", "cin_exh_a", "2026-08-01T00:00:00.000Z", { event_type: "run.failed", reason: "ingest_retries_exhausted", status: "failed" });
    await emitRun("run_stall_1", "cin_stall_a", "2026-08-01T00:00:00.000Z", STALLED);
    await emitRun("run_other_1", "cin_busy_b", "2026-08-01T00:00:00.000Z", OTHER_FAILURE);
    const end = Date.parse("2026-08-01T00:01:00.000Z");
    assert.deepEqual(await getSavingStop("chatgpt", "cin_exh_a", runsOf("owner_local")), { endedAt: end, tries: 0 });
    assert.deepEqual(await getSavingStop("chatgpt", "cin_stall_a", runsOf("owner_local")), { endedAt: end, tries: 0 });
    assert.equal(await getSavingStop("chatgpt", "cin_busy_b", runsOf("owner_local")), null);
    assert.equal(await getSavingStop("chatgpt", "cin_busy_none", runsOf("owner_local")), null);
    assert.equal(await getSavingStop("chatgpt", null, runsOf("owner_local")), null);
  });
});

test("getSavingStop reads only the asking person's own runs: another person's saving stop is never theirs", async () => {
  await withSpine(async () => {
    await createPeopleStore().createPerson({ isAdmin: false, name: "Second person", signInName: "second", subjectId: "person_two", verifier: null });
    // Two people share the install, so a run is read for the person its connection belongs to.
    await emitRun("run_own_1", "cin_two_a", "2026-08-01T00:00:00.000Z", STALLED, "person_two");
    const end = Date.parse("2026-08-01T00:01:00.000Z");
    assert.deepEqual(await getSavingStop("chatgpt", "cin_two_a", runsOf("person_two")), { endedAt: end, tries: 0 });
    assert.equal(await getSavingStop("chatgpt", "cin_two_a", runsOf("owner_local")), null, "the first person has no such stop");
  });
});

test("getSavingStop reads the automatic-try ordinal the run carries, never a count of rows", async () => {
  await withSpine(async () => {
    // A stop, then a resume (ordinal 1) that stopped again: the newest run says it was the first try.
    await emitRun("run_c1", "cin_chain", "2026-08-01T00:00:00.000Z", STALLED);
    await emitRun("run_c2", "cin_chain", "2026-08-01T01:00:00.000Z", { ...STALLED, resumeTry: 1 });
    assert.equal((await getSavingStop("chatgpt", "cin_chain", runsOf("owner_local")))?.tries, 1);
    await emitRun("run_c3", "cin_chain", "2026-08-01T02:00:00.000Z", { event_type: "run.failed", reason: "ingest_retries_exhausted", status: "failed", resumeTry: 2 });
    assert.equal((await getSavingStop("chatgpt", "cin_chain", runsOf("owner_local")))?.tries, 2, "different saving reasons are one chain");
    // A person's run in the middle starts a new chain; it adds nothing to the ones before it.
    await emitRun("run_c4", "cin_chain", "2026-08-01T03:00:00.000Z", STALLED);
    assert.equal((await getSavingStop("chatgpt", "cin_chain", runsOf("owner_local")))?.tries, 0);
    await emitRun("run_c5", "cin_chain", "2026-08-01T04:00:00.000Z", OTHER_FAILURE);
    assert.equal(await getSavingStop("chatgpt", "cin_chain", runsOf("owner_local")), null, "the newest run did something else");
  });
});

test("getSavingStop never reads a stored busy stop from before the saving reasons existed, however many there are", async () => {
  await withSpine(async () => {
    for (let n = 0; n < 45; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: Each run is stored after the one before it.
      await emitRun(`run_old_${n}`, "cin_old", new Date(Date.parse("2026-08-01T00:00:00.000Z") + n * 3_600_000).toISOString(), { event_type: "run.failed", reason: "ingest_endpoint_saturated", status: "failed" });
    }
    assert.equal(await getSavingStop("chatgpt", "cin_old", runsOf("owner_local")), null);
  });
});

test("getSavingStop is null while a run is going and once a later run succeeded, so a sync is never resumed over a newer run", async () => {
  await withSpine(async () => {
    await emitRun("run_s1", "cin_busy_c", "2026-08-01T00:00:00.000Z", STALLED);
    await emitRun("run_s2", "cin_busy_c", "2026-08-01T00:10:00.000Z", null);
    assert.equal(await getSavingStop("chatgpt", "cin_busy_c", runsOf("owner_local")), null, "a run still going");
    await emitRun("run_s3", "cin_busy_d", "2026-08-01T00:00:00.000Z", STALLED);
    await emitRun("run_s4", "cin_busy_d", "2026-08-01T00:10:00.000Z", { event_type: "run.completed", status: "succeeded" });
    assert.equal(await getSavingStop("chatgpt", "cin_busy_d", runsOf("owner_local")), null, "a later success");
  });
});

test("a read of one stream gets its turns while a long list of streams is still being read", async () => {
  const started: string[] = [];
  let running = 0;
  let most = 0;
  const answer = (name: string) => {
    const pages = sharedRunPages(async () => {
      started.push(name);
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return { hasMore: false, nextCursor: null, summaries: [] };
    });
    return (count: number) =>
      Promise.all(Array.from({ length: count }, (_, index) => pages("run", { cursor: String(index), subjectId: "owner_local" })));
  };
  const list = answer("list")(200);
  while (started.length < 50) await new Promise((resolve) => setImmediate(resolve));
  const before = started.length;
  // One stream asks for its last success, failure, cancelled and abandoned sync.
  await answer("one stream")(4);
  const listPagesMeanwhile = started.slice(before).filter((name) => name === "list").length;
  assert.ok(listPagesMeanwhile <= 4 + RUN_PAGE_READS_AT_ONCE, `the list started ${listPagesMeanwhile} pages before the one stream was done`);
  await list;
  assert.equal(started.length, 204);
  assert.equal(most, RUN_PAGE_READS_AT_ONCE);
});

test("the newest finished sync comes from the table of finished syncs, and from the event log where that table has gaps", async () => {
  const { getLatestConnectorRunSummaryBefore } = await import("../server/connector-run-evidence.ts");
  const person = { personId: "fixture-owner" } as Parameters<typeof getLatestConnectorRunSummaryBefore>[1];
  type Reader = NonNullable<Parameters<typeof getLatestConnectorRunSummaryBefore>[6]>;
  type Ended = NonNullable<Awaited<ReturnType<NonNullable<Reader["ended"]>>>>;
  const run = (day: number, name?: string | null): Ended["runs"][number] => ({
    last_at: name === null ? null : new Date(Date.UTC(2026, 0, day)).toISOString(),
    last_seq: day,
    status: "succeeded",
    ...(name ? { run_scope: [{ name }] } : {}),
  });
  const answer = (day: number) => ({ last_at: new Date(Date.UTC(2026, 0, day)).toISOString(), status: "succeeded" });
  const fromLog = { last_at: "2025-12-01T00:00:00.000Z", status: "succeeded" };
  let logReads = 0;
  const windows: number[] = [];
  let runs: Ended["runs"] | null = [];
  let missingUpTo = 0;
  const reader: Reader = async () => {
    logReads += 1;
    return {
      hasMore: false,
      nextCursor: null,
      summaries: [{ ...fromLog, run_scope: [{ name: "messages" }] } as unknown as SpineCorrelationPage["summaries"][number]],
    };
  };
  reader.ended = async (_person, filters, limit) => {
    assert.equal(filters.connectorInstanceId, "fixture-connection");
    windows.push(limit);
    return runs && { missingUpTo, runs: runs.slice(0, limit) };
  };
  const read = (before = Number.POSITIVE_INFINITY) => {
    logReads = 0;
    windows.length = 0;
    return getLatestConnectorRunSummaryBefore("fixture", person, "succeeded", "fixture-connection", before, { name: "messages" }, reader);
  };

  runs = [run(9, "other"), run(8, "messages"), run(7, "messages")];
  assert.deepEqual(await read(), answer(8));
  assert.deepEqual(await read(Date.UTC(2026, 0, 8)), answer(7), "an app's open interval is skipped");
  assert.equal(logReads, 0);

  runs = [run(7, "messages"), run(8, "messages")];
  assert.deepEqual(await read(), answer(8), "the one with the newest event, though it ended first");

  runs = [run(9), run(8, "messages")];
  assert.equal(await read(), null, "a sync that does not say its streams is never passed over");
  runs = [run(9, null), run(8, "messages")];
  assert.equal(await read(), null, "nor is one without any event");
  runs = [];
  assert.equal(await read(), null, "no finished sync, none missing");
  assert.equal(logReads, 0);

  runs = [...Array.from({ length: 60 }, () => run(20, "other")), run(5, "messages")];
  assert.deepEqual(await read(), answer(5), "a stream that rarely changes is found further back");
  assert.deepEqual(windows, [5, 50, 500]);
  runs = Array.from({ length: 700 }, () => run(20, "other"));
  assert.equal(await read(), null, "500 syncs are the most it reads");
  assert.equal(logReads, 0);

  missingUpTo = 6;
  runs = [run(9, "other"), run(8, "messages")];
  assert.deepEqual(await read(), answer(8), "newer than every missing sync");
  assert.equal(logReads, 0);
  runs = [run(9, "other"), run(6, "messages")];
  assert.deepEqual(await read(), fromLog, "a missing sync could be newer than this one");
  runs = [run(9, "other")];
  assert.deepEqual(await read(), fromLog, "the answer can be a missing sync");
  runs = [];
  assert.deepEqual(await read(), fromLog);
  runs = null;
  assert.deepEqual(await read(), fromLog, "the table cannot be used yet");
});
