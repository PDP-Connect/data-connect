// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { personScopeFromBearer } from "../server/person-scope.ts";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { postgresFoldRunSummariesByIds } from "../lib/postgres-spine.ts";
import {
  emitSpineEvent,
  getRunRecordOutcomes,
  getRunStartedEvent,
  getRunTerminalEvent,
  getRunTerminalStatus,
  listRunSummariesByConnectorIds,
  listSpineCorrelations,
  listSpineEventsPage,
  searchSpine,
} from "../lib/spine.ts";
import { getConnectorFreshnessEvidence } from "../server/connector-schema-builder.ts";
import { readSchemaRecordTimes } from "../server/stores/schema-record-times.ts";
import { getDb } from "../server/db.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { runRunHistoryBackfillRound } from "../server/stores/run-history-backfill-stage.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { focusedProofFaults } from "./helpers/people/focused-proofs.ts";
import { sameRefusal } from "./helpers/people/server-isolation.ts";
import { assertResourceServerTripwire, runIsolationRow } from "./helpers/people/server-isolation-cases.ts";
import {
  assertReviewedFindings,
  backend,
  focusedProofs,
  freshWorld,
  ISOLATION_PARTS,
  postgresUrl,
  publicRsRoutes,
  serverKeys,
  serverKeysOfPart,
  unprovenControls,
} from "./helpers/people/server-isolation-sweep.ts";

test("spine reads use the same result for foreign and unknown runs", async (t) => {
  await freshWorld(async (world) => {
    const { A, B } = world.people;
    const personA = personScopeFromBearer({ subject_id: A.subject });
    const personB = personScopeFromBearer({ subject_id: B.subject });
    const runId = A.runs.finished;
    const unknownId = "run_missing_isolation_test";
    await emitSpineEvent({
      data: { connector_instance_id: A.connectionId, records_permanently_rejected: 2 },
      event_type: "run.batch_ingested",
      object_id: runId,
      object_type: "run",
      run_id: runId,
    });

    const correlation = async (id: string, subjectId: string) =>
      (await listSpineCorrelations("run", { q: id, subjectId })).summaries;
    const reads = [
      { name: "event page", read: (id: string, subjectId: string) => listSpineEventsPage("run", id, { limit: 25, subjectId }) },
      { name: "start", read: getRunStartedEvent },
      { name: "terminal event", read: getRunTerminalEvent },
      { name: "terminal status", read: getRunTerminalStatus },
      { name: "record outcomes", read: (id: string, subjectId: string) =>
        getRunRecordOutcomes({ connectionId: A.connectionId, runId: id }, subjectId) },
      { name: "correlation search", read: correlation },
      { name: "search", read: searchSpine },
      ...(postgresUrl ? [{ name: "batched run fold", read: (id: string, subjectId: string) =>
        postgresFoldRunSummariesByIds([id], subjectId) }] : []),
    ];
    for (const { name, read } of reads) {
      // biome-ignore lint/performance/noAwaitInLoops: Each assertion finishes before the next test uses this fixture.
      await t.test(name, async () => {
        assert.deepEqual(await read(runId, B.subject), await read(unknownId, B.subject));
        assert.notDeepEqual(await read(runId, A.subject), await read(unknownId, A.subject));
      });
    }

    await t.test("connector batch excludes other people's runs and counts", async () => {
      const forA = await listRunSummariesByConnectorIds([A.connectorId], personA);
      const forB = await listRunSummariesByConnectorIds([A.connectorId], personB);
      const summariesA = forA.get(A.connectorId) ?? [];
      const summariesB = forB.get(A.connectorId) ?? [];
      assert.ok(summariesA.some((summary) => summary?.run_id === runId));
      assert.ok(summariesB.some((summary) => summary?.run_id === B.runs.finished));
      assert.deepEqual(summariesB.filter((summary) => summary?.run_id === runId),
        summariesB.filter((summary) => summary?.run_id === unknownId));
    });

    await t.test("schema reads only the viewer's update times and runs even for a mixed batch", async () => {
      const targets = [A, B].map(({ connectionId }) => ({ connector_instance_id: connectionId, stream: "messages" }));
      const times = await readSchemaRecordTimes(personB, targets);
      assert.ok(times.get(B.connectionId)?.get("messages"));
      assert.equal(times.has(A.connectionId), false);
      const recent = await listRunSummariesByConnectorIds([A.connectorId], personB, null, { schemaFreshness: true });
      const runs = recent.get(A.connectorId)?.map((summary) => summary.run_id);
      assert.ok(runs && runs.includes(B.runs.finished));
      assert.ok(!runs.includes(runId));
    });

    await t.test("recent run listing only counts the person's events", async () => {
      const { summaries } = await listSpineCorrelations("run", { limit: 25, subjectId: B.subject });
      assert.ok(summaries.some((summary) => summary.run_id === B.runs.finished));
      assert.ok(summaries.every((summary) => summary.run_id !== runId));

      await emitSpineEvent({
        data: { connector_instance_id: A.connectionId },
        event_type: "run.failed",
        object_id: B.runs.finished,
        object_type: "run",
        run_id: B.runs.finished,
        status: "failed",
      });
      const after = await listSpineCorrelations("run", { limit: 25, subjectId: B.subject });
      assert.deepEqual(after.summaries, summaries);
    });

    await t.test("connector freshness uses the person's run dates", async () => {
      const evidenceFor = (ownerSubjectId: string) => getConnectorFreshnessEvidence({
        manifest: null,
        person: personScopeFromBearer({ subject_id: ownerSubjectId }),
        storageBinding: { connector_id: A.connectorId },
      });
      const beforeB = await evidenceFor(B.subject);
      assert.ok(beforeB.lastSuccessfulRun, "B has a successful run");
      const futureDate = "2099-01-01T00:00:00.000Z";
      await emitSpineEvent({
        data: { connector_instance_id: A.connectionId },
        event_type: "run.completed",
        object_id: runId,
        object_type: "run",
        occurred_at: futureDate,
        run_id: runId,
        source_id: A.connectorId,
        source_kind: "connector",
        status: "succeeded",
      });
      assert.deepEqual(await evidenceFor(B.subject), beforeB);
      assert.equal((await evidenceFor(A.subject)).lastSuccessfulRun?.last_at, futureDate);
    });

    await t.test("streaming mint refuses a foreign run like an unknown run", async (caseTest) => {
      const { controller } = world.server;
      assert.ok(controller);
      caseTest.mock.method(controller, "getPendingInteraction", (id: string) => {
        if (id !== A.runs.running) {
          return null;
        }
        return {
          connector_id: A.connectorId,
          interaction_id: "interaction_owner_fixture",
          kind: "otp",
          run_id: id,
          stream: null,
        };
      });
      const mint = (person: "A" | "B", id: string) => actAs(world, personActor(world, person)).as(
        `/_ref/runs/${encodeURIComponent(id)}/run-interaction-stream`,
        { body: { interaction_id: "interaction_bad_fixture" }, method: "POST" }
      );
      const owner = await mint("A", A.runs.running);
      assert.equal(owner.status, 409);
      assert.ok(owner.text.includes('"interaction_id_mismatch"'), "A can reach their pending interaction");
      const foreign = await mint("B", A.runs.running);
      const unknown = await mint("B", unknownId);
      assert.equal(unknown.status, 409);
      assert.ok(sameRefusal(foreign, unknown, [A.runs.running], [unknownId]));
    });

    await t.test("a foreign lease is equivalent to no lease for the same run correlation", async () => {
      const insertLease = `INSERT INTO controller_active_runs
        (connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at)`;
      const values = [A.connectionId, A.connectorId, A.runs.running, "trace_test_lease", "scenario_test", new Date().toISOString()];
      if (postgresUrl) {
        await postgresQuery(`${insertLease} VALUES ($1, $2, $3, $4, $5, $6)`, values);
      } else {
        getDb().prepare(`${insertLease} VALUES (?, ?, ?, ?, ?, ?)`).run(...values);
      }
      assert.equal((await correlation(A.runs.running, A.subject))[0]?.status, "in_progress");
      assert.deepEqual(await correlation(A.runs.running, B.subject), await correlation(unknownId, B.subject));

      // Imported history can contain the same run id on different connections.
      // Even in that case, the other person's lease must not decide our run status.
      for (const id of [A.runs.running, unknownId]) {
        // biome-ignore lint/performance/noAwaitInLoops: Use a stable event order for the two imported runs.
        await emitSpineEvent({
          data: {
            boot_epoch: "00000000-0000-4000-8000-000000000099",
            connector_instance_id: B.connectionId,
            seq: 1,
          },
          event_type: "run.started",
          object_id: id,
          object_type: "run",
          run_id: id,
          status: "started",
        });
      }
      assert.equal((await correlation(A.runs.running, B.subject))[0]?.status,
        (await correlation(unknownId, B.subject))[0]?.status);
      assert.equal((await correlation(unknownId, B.subject))[0]?.status, "failed");

      if (postgresUrl) {
        await postgresQuery(
          "DELETE FROM run_history WHERE run_id = $1 AND connector_instance_id = $2",
          [A.runs.running, A.connectionId]
        );
      } else {
        getDb().prepare("DELETE FROM run_history WHERE run_id = ? AND connector_instance_id = ?")
          .run(A.runs.running, A.connectionId);
      }
      const backfill = await runRunHistoryBackfillRound({ afterSeq: 0 });
      assert.equal(backfill.backfilled, 0, "the backfill leaves the leased run to its live writer");
      assert.equal(backfill.incomplete, true, "the backfill can retry once the lease ends");
    });
  });
});

test("a leaking fixture remains red when its own control fails", async () => {
  await freshWorld(async (world) => {
    let loginResponses = 0;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/owner/login") {
        loginResponses += 1;
        res.end(`signin form with fresh nonce ${loginResponses}`);
        return;
      }
      if (url.pathname === "/_ref/records/version-stats") {
        const exists = url.searchParams.get("connector_instance_id") === world.people.B.connectionId;
        res.statusCode = exists ? 403 : 404;
        res.end(exists ? "foreign" : "missing");
        return;
      }
      if (url.searchParams.get("connector_instance_id") === world.people.B.connectionId) {
        res.end(world.people.B.recordKey);
      } else {
        res.statusCode = 404;
        res.end("missing");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const fixture = { ...world, asUrl: `http://127.0.0.1:${address.port}` };
      const row = await runIsolationRow(fixture, "AS GET /_ref/dataset/size");
      assert.equal(row.result, "red", "B's marker is a leak even when A's control fails");
      assert.equal(row.leak, "content");
      const existence = await runIsolationRow(fixture, "AS GET /_ref/records/version-stats");
      assert.equal(existence.leak, "existence", "403 for B and 404 for unknown proves B exists even without A's control");
      const login = await runIsolationRow(fixture, "AS GET /owner/login");
      assert.equal(login.result, "unproven", "fresh form nonces cannot show that B exists");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

test("person session cannot reach protected resource server routes without their required proof", async (t) => {
  assert.ok(Object.keys(publicRsRoutes).every((key) => serverKeys.includes(key)), "public route allowlist must match the manifest");
  await freshWorld(async (world) => {
    const person = actAs(world, personActor(world, "A"));
    const b = world.people.B;
    const ids: Record<string, string> = {
      connectionId: b.connectionId, connectorInstanceId: b.connectionId, connectorId: b.connectorId,
      subscription_id: b.webhook.subscriptionId, stream: "messages", id: b.recordKey,
    };
    const protectedRoutes = serverKeys.filter((key) => key.startsWith("RS ") && !publicRsRoutes[key]);
    for (const key of protectedRoutes) {
      // biome-ignore lint/performance/noAwaitInLoops: The tripwires share one world. An admitted mutation must not race another probe.
      await t.test(key, async () => {
        const [, method, template] = key.split(" ") as [string, string, string];
        // Authentication precedes input validation; placeholders select the route when no fixture exists.
        const path = template.replace(/:([A-Za-z_]+)/g, (_, name: string) => encodeURIComponent(ids[name] ?? "people-tripwire"));
        // Single-record routes name the source with `instance_id`; they refuse `connector_instance_id` with a 400 before auth.
        const selector = /\/records\/:id(\/field-window)?$/.test(template) ? "instance_id" : "connector_instance_id";
        const reply = await person.rs(`${path}?${selector}=${b.connectionId}`, { method });
        if (key === "RS POST /v1/owner/recovery-kit/export" || key === "RS POST /v1/owner/recovery-key/export") {
          assert.equal(reply.status, 403, "recovery export requires CSRF proof for a session");
        } else {
          assertResourceServerTripwire(reply);
        }
      });
    }
  });
});

test("every focused proof names a real route and runs: a passed test for it, on the configured store", () => {
  const faults = focusedProofFaults({
    registry: focusedProofs,
    routeKeys: serverKeys,
    unproven: [unprovenControls.both, unprovenControls.sqlite],
    postgresUnproven: unprovenControls.postgres,
    testDir: new URL("./", import.meta.url),
    postgresConfigured: backend === "postgres",
    progress: (message) => process.stderr.write(message),
  });
  assert.deepEqual(faults, []);
});

test("every server manifest entry has a person-isolation outcome and red can only shrink", async () => {
  assertReviewedFindings();
  const parts = Array.from({ length: ISOLATION_PARTS }, (_, index) => index + 1);
  assert.deepEqual(parts.flatMap(serverKeysOfPart).sort(), serverKeys, "every server route is swept in exactly one part");
  const testDir = new URL("./", import.meta.url);
  const files = readdirSync(testDir).filter((name) => name.startsWith("people-server-isolation-routes-"));
  assert.deepEqual(files.sort(), parts.map((part) => `people-server-isolation-routes-${part}.test.ts`));
  for (const part of parts) {
    const source = readFileSync(new URL(`people-server-isolation-routes-${part}.test.ts`, testDir), "utf8");
    assert.ok(source.includes(`(t) => sweepServerRoutes(t, ${part}));`), `the file of part ${part} sweeps part ${part}`);
  }
});
