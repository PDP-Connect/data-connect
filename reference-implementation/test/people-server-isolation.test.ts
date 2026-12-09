// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
import { getDb } from "../server/db.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { runRunHistoryBackfillRound } from "../server/stores/run-history-backfill-stage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { redDrift, sameRefusal } from "./helpers/people/server-isolation.ts";
import {
  assertResourceServerTripwire,
  datasetControl,
  type IsolationRow,
  RS_REASON,
  routeFamily,
  runIsolationRow,
} from "./helpers/people/server-isolation-cases.ts";
import { type PeopleWorld, type PeopleWorldOptions, startPeopleWorld } from "./helpers/people/world.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const manifest = JSON.parse(
  readFileSync(new URL("./fixtures/people/access-manifest.json", import.meta.url), "utf8")
) as {
  entries: Record<string, unknown>;
};
const serverKeys = Object.keys(manifest.entries)
  .filter((key) => key.startsWith("AS ") || key.startsWith("RS "))
  .sort();
const ownerBearerPersonRoutes = new Set(
  Object.entries(manifest.entries)
    .filter(([key, entry]) => {
      const route = entry as { class?: string; evidence?: string; result?: string };
      return key.startsWith("RS ") && route.class === "person" &&
        (route.result === "claimed_not_tested" || (route.result === "green_guard" && route.evidence === "isolation"));
    })
    .map(([key]) => key),
);
interface ExpectedFinding {
  key: string;
  kind: "content" | "existence";
  evidence: string;
}
type Backend = "sqlite" | "postgres";
type BackendExpectations<T> = Record<Backend | "both", T>;

const expectedRed = JSON.parse(
  readFileSync(new URL("./fixtures/people/server-expected-red.json", import.meta.url), "utf8")
) as BackendExpectations<ExpectedFinding[]>;
const expectedGreen = JSON.parse(
  readFileSync(new URL("./fixtures/people/server-expected-green.json", import.meta.url), "utf8")
) as BackendExpectations<ExpectedFinding[]>;
const unprovenControls = JSON.parse(
  readFileSync(new URL("./fixtures/people/server-unproven-controls.json", import.meta.url), "utf8")
) as BackendExpectations<Record<string, string>>;
// A route the sweep cannot drive (its fixture world has no runnable connector, provider or pending request) is proven by a
// focused test instead: key -> test file, whose source must hold a test titled with the route key. Never also listed above.
const focusedProofs = JSON.parse(
  readFileSync(new URL("./fixtures/people/server-focused-proofs.json", import.meta.url), "utf8")
) as Record<string, string>;
const postgresUrl = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const backend: Backend = postgresUrl ? "postgres" : "sqlite";
const expectedRows = [...expectedRed.both, ...expectedRed[backend]];
const expectedGreenRows = [...expectedGreen.both, ...expectedGreen[backend]];
// A route the green list names is driven here even when the access manifest's replay already covers it.
const driveWithOwnerBearer = new Set([
  ...ownerBearerPersonRoutes,
  ...expectedGreenRows.map(({ key }) => key).filter((key) => key.startsWith("RS ")),
]);
const expected = expectedRows.map(({ key }) => key);
const allowedUnproven = { ...unprovenControls.both, ...unprovenControls[backend] };
// The generic sweep still reports these rows "unproven"; the focused test is what proves them.
const sweepUnproven = [...Object.keys(allowedUnproven), ...Object.keys(focusedProofs)];

let databaseUrl: string | undefined;

async function freshWorld(body: (world: PeopleWorld) => Promise<void>, options?: PeopleWorldOptions): Promise<void> {
  async function run() {
    const world = await startPeopleWorld(databaseUrl ? { ...options, databaseUrl } : options);
    try {
      await body(world);
    } finally {
      await world.close();
    }
  }
  if (!postgresUrl) {
    return run();
  }
  await withTemporaryPostgresDatabase(
    { connectionString: postgresUrl, databaseName: `pdpp_test_isolation_${randomBytes(4).toString("hex")}_1` },
    async (url) => {
      databaseUrl = url;
      try {
        await run();
      } finally {
        databaseUrl = undefined;
      }
    }
  );
}

test("spine reads use the same result for foreign and unknown runs", async (t) => {
  await freshWorld(async (world) => {
    const { A, B } = world.people;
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
      const forA = await listRunSummariesByConnectorIds([A.connectorId], A.subject);
      const forB = await listRunSummariesByConnectorIds([A.connectorId], B.subject);
      const summariesA = forA.get(A.connectorId) ?? [];
      const summariesB = forB.get(A.connectorId) ?? [];
      assert.ok(summariesA.some((summary) => summary?.run_id === runId));
      assert.ok(summariesB.some((summary) => summary?.run_id === B.runs.finished));
      assert.deepEqual(summariesB.filter((summary) => summary?.run_id === runId),
        summariesB.filter((summary) => summary?.run_id === unknownId));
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
        ownerSubjectId,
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

const publicRsRoutes: Record<string, string> = {
  "RS GET /": "public landing and discovery",
  "RS GET /.well-known/oauth-protected-resource": "public OAuth discovery",
  "RS GET /.well-known/oauth-protected-resource/mcp": "public OAuth discovery",
  "RS GET /__pdpp/fonts/InterVariable-Italic.d6f1f6a172d9e588.ttf": "public static font",
  "RS GET /__pdpp/fonts/InterVariable.4989b125924991b9.ttf": "public static font",
  "RS GET /__pdpp/hosted-ui.css": "public landing stylesheet",
  "RS POST /_ref/source-webhooks/:sourceId": "webhooks authenticate with a signature, not a bearer",
};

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

/** Runs one focused test file on the active backend and returns the titles of the tests that passed (none skipped). */
function passedTestTitles(file: string): Set<string> {
  const run = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=tap", fileURLToPath(new URL(`./${file.replace(/^test\//, "")}`, import.meta.url))], {
    encoding: "utf8",
    env: process.env,
    timeout: 600_000,
  });
  assert.equal(run.status, 0, `${file} must pass:\n${run.stdout.slice(-2000)}${run.stderr.slice(-500)}`);
  const titles = new Set<string>();
  for (const line of run.stdout.split("\n")) {
    const ok = /^\s*ok \d+ - (.*?)(?: # (SKIP|TODO).*)?$/.exec(line);
    if (ok?.[1] && !ok[2]) titles.add(ok[1].trim());
  }
  return titles;
}

test("every focused proof names a real route and runs: a passed test titled with it, on this backend", () => {
  const files = new Map<string, string[]>();
  for (const [key, file] of Object.entries(focusedProofs)) {
    assert.ok(serverKeys.includes(key), `${key}: a focused proof names a route the access manifest no longer lists`);
    for (const list of [unprovenControls.both, unprovenControls.sqlite, unprovenControls.postgres]) {
      assert.equal(Object.hasOwn(list, key), false, `${key}: proven by ${file}, so it leaves every unproven list`);
    }
    const source = readFileSync(new URL(`./${file.replace(/^test\//, "")}`, import.meta.url), "utf8");
    // A passing title is not enough. The file must set up two people and use the shared assertions that compare them.
    // That the test would fail if the route stopped checking the person is a review question, not a string check.
    assert.ok(/startPeopleWorld|eachBackend|personActor|mintReadAuthority/.test(source), `${file}: set up two people with the shared people helpers`);
    assert.ok(/sameRefusal|hashPersonRows|mintReadAuthority|redDrift/.test(source), `${file}: assert with sameRefusal, hashPersonRows or mintReadAuthority`);
    assert.equal(/backend\s*[:=]+\s*"(sqlite|postgres)"/.test(source), false, `${file}: do not pin one backend; the runner supplies both`);
    files.set(file, [...(files.get(file) ?? []), key]);
  }
  for (const [file, keys] of files) {
    const passed = passedTestTitles(file);
    for (const key of keys) {
      assert.ok(passed.has(key), `${file}: no passed, unskipped test titled "${key}" on ${backend}`);
    }
  }
});

test("every server manifest entry has a person-isolation outcome and red can only shrink", async (t) => {
  assert.deepEqual(Object.keys(expectedRed).sort(), ["both", "postgres", "sqlite"]);
  assert.deepEqual(Object.keys(expectedGreen).sort(), ["both", "postgres", "sqlite"]);
  assert.deepEqual(Object.keys(unprovenControls).sort(), ["both", "postgres", "sqlite"]);
  assert.ok(Object.values(allowedUnproven).every((reason) => reason.trim()), "every unproven control needs a reason");
  const findings = [...expectedRows, ...expectedGreenRows];
  assert.ok(findings.every(({ evidence, kind }) => evidence.trim() && (kind === "content" || kind === "existence")));
  assert.equal(findings.length, 81, "keep every reviewed finding for this backend");
  assert.equal(new Set(findings.map(({ key }) => key)).size, findings.length, "no duplicate findings");
  const rows: IsolationRow[] = [];
  for (const key of serverKeys) {
    // biome-ignore lint/performance/noAwaitInLoops: The backend and storage modules are process-wide; independent worlds must run sequentially.
    await t.test(key, async (routeTest) => {
      if (key.startsWith("RS ") && !driveWithOwnerBearer.has(key)) {
        const reason = key === "RS POST /v1/owner/recovery-kit/export" || key === "RS POST /v1/owner/recovery-key/export"
          ? "recovery export accepts an active admin session with CSRF proof or an admin bearer; covered by the focused recovery test"
          : publicRsRoutes[key] ?? RS_REASON;
        rows.push({ family: routeFamily(key), key, reason, result: "not-reachable" });
      } else {
        let ownRecordCount: number | null | undefined;
        const beforeSecondPersonData = datasetControl(key, (count) => {
          ownRecordCount = count;
        });
        await freshWorld(
          async (world) => {
            if (key === "AS GET /_ref/explore/records") {
              routeTest.mock.timers.enable({ apis: ["Date"], now: Date.now() });
            }
            const row = await runIsolationRow(world, key, ownRecordCount);
            if (driveWithOwnerBearer.has(key)) {
              assert.equal(row.result, "green", `${key}: a person's owner bearer sees only that person's data`);
            }
            const exception = row.result === "unproven" && allowedUnproven[key];
            rows.push(exception ? { ...row, reason: `${row.reason}; ${exception}` } : row);
          },
          {
            ...(beforeSecondPersonData ? { beforeSecondPersonData } : {}),
            credentialCaptureTest: key.endsWith("/static-secret-credential"),
          }
        );
      }
    });
  }
  const counts: Record<string, { green: number; red: number; unproven: number; "not-reachable": number }> = {};
  for (const row of rows) {
    const count = counts[row.family] ?? { green: 0, "not-reachable": 0, red: 0, unproven: 0 };
    count[row.result] += 1;
    counts[row.family] = count;
  }
  const report = {
    backend,
    console: Object.keys(manifest.entries).filter((key) => key.startsWith("console ")).length,
    counts,
    jobs: Object.keys(manifest.entries).filter((key) => key.startsWith("job ")).length,
    rows,
  };
  console.log("PEOPLE_SERVER_ISOLATION", JSON.stringify(report));
  if (process.env.PEOPLE_ISOLATION_REPORT) {
    writeFileSync(process.env.PEOPLE_ISOLATION_REPORT, `${JSON.stringify(report, null, 2)}\n`);
  }
  assert.deepEqual(
    rows.map((row) => row.key).sort(),
    serverKeys,
    "server routes without a row fail; fixture failures never become not-reachable"
  );
  const unproven = rows.filter((row) => row.result === "unproven").map((row) => row.key);
  const red = rows.filter((row) => row.result === "red").map((row) => row.key);
  assert.deepEqual(
    { red: redDrift(expected, red), unproven: redDrift(sweepUnproven, unproven) },
    { red: { newRed: [], noLongerRed: [] }, unproven: { newRed: [], noLongerRed: [] } },
    "unexpected or stale red findings and unproven controls must be reviewed"
  );
  for (const expectedRow of expectedGreenRows) {
    const observed = rows.find((row) => row.key === expectedRow.key);
    assert.equal(observed?.result, "green", `${expectedRow.key}: the ownership regression must stay green`);
  }
  for (const expectedRow of expectedRows) {
    const observed = rows.find((row) => row.key === expectedRow.key);
    assert.equal(observed?.result, "red", `${expectedRow.key}: expected-red row must remain proven RED`);
    assert.equal(observed?.leak, expectedRow.kind, `${expectedRow.key}: observed RED kind changed`);
  }
});
