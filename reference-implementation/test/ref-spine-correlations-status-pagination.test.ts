// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pagination contract of the status-filtered run list behind
 * `GET /_ref/runs?status=...`, exercised through the real
 * `ref.spine.correlations.list` operation and the real spine store.
 *
 * Contract: `status=in_progress` lists every in-progress run, however many
 * newer finished runs sit ahead of it; an envelope with `has_more: true` always
 * carries a `next_cursor`; following that cursor returns the next, distinct
 * runs, and a page that ends the list says `has_more: false`. The console's
 * "running now" read depends on all of it: it pages until `has_more` is false
 * and throws when a page says `has_more` without a cursor.
 *
 * Regression: the PostgreSQL reader cut the page to `limit` runs and only then
 * filtered by status, so in-progress runs behind newer finished runs came back
 * as an empty page with `has_more: true` and no cursor; its aggregate query
 * also never read `cursor`. A first fix that widened the window to `limit * 4`
 * still hid a running sync behind more than `limit * 4` finished runs.
 *
 * The same scenarios run on SQLite always, and on PostgreSQL when
 * PDPP_TEST_POSTGRES_URL names a dedicated test database.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { __testOnlySetRunListHydrationHook } from "../lib/postgres-spine.ts";
import { emitSpineEvent, listSpineCorrelations } from "../lib/spine.ts";
import { executeRefSpineCorrelationsList } from "../operations/ref-spine-correlations-list/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const SOURCE = `pagination_${Date.now().toString(36)}`;
const BOOT_EPOCH = "00000000-0000-4000-8000-000000000009";

interface Backend {
  readonly close: () => Promise<void>;
  readonly lease: (runId: string, instanceId: string) => Promise<void>;
  readonly name: string;
  readonly open: () => Promise<void>;
}

// A lease counts for a person only when its connection is theirs, so each leased run gets a connection row.
async function ownConnection(instanceId: string): Promise<void> {
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId: SOURCE,
    connectorInstanceId: instanceId,
    createdAt: now,
    displayName: instanceId,
    ownerSubjectId: "owner_local",
    sourceBinding: { fixture: "pagination" },
    sourceBindingKey: instanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
}

const LEASE_ARGS = (runId: string, instanceId: string) => [instanceId, SOURCE, runId, "trace", "scn", stamp(0)];

const BACKENDS: readonly Backend[] = [
  {
    close: async () => closeDb(),
    lease: async (runId, instanceId) => {
      // A run is live for a person only while its lease's connection is theirs.
      getDb()
        .prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)")
        .run(SOURCE, stamp(0));
      getDb()
        .prepare(
          `INSERT OR IGNORE INTO connector_instances
             (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key,
              source_binding_json, created_at, updated_at)
           VALUES (?, 'owner_local', ?, ?, 'active', 'account', ?, '{}', ?, ?)`
        )
        .run(instanceId, SOURCE, instanceId, instanceId, stamp(0), stamp(0));
      getDb()
        .prepare(
          `INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(...LEASE_ARGS(runId, instanceId));
    },
    name: "sqlite",
    open: async () => {
      initDb();
      await createPeopleStore().adoptInstallOwner("owner_local");
    },
  },
  {
    close: async () => {
      await postgresQuery("DELETE FROM controller_active_runs WHERE connector_id = $1", [SOURCE]).catch(
        () => undefined
      );
      await postgresQuery("DELETE FROM connector_instances WHERE connector_id = $1", [SOURCE]).catch(() => undefined);
      await postgresQuery("DELETE FROM spine_events WHERE source_id = $1", [SOURCE]).catch(() => undefined);
      await postgresQuery("DELETE FROM connector_instances WHERE connector_id = $1", [SOURCE]).catch(() => undefined);
      await postgresQuery("DELETE FROM connectors WHERE connector_id = $1", [SOURCE]).catch(() => undefined);
      await closePostgresStorage();
    },
    lease: async (runId, instanceId) => {
      await ownConnection(instanceId);
      await postgresQuery(
        `INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, '{}'::jsonb, $2) ON CONFLICT DO NOTHING`,
        [SOURCE, stamp(0)]
      );
      await postgresQuery(
        `INSERT INTO connector_instances
           (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key,
            source_binding_json, created_at, updated_at)
         VALUES ($1, 'owner_local', $2, $1, 'active', 'account', $1, '{}'::jsonb, $3, $3)
         ON CONFLICT DO NOTHING`,
        [instanceId, SOURCE, stamp(0)]
      );
      await postgresQuery(
        `INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        LEASE_ARGS(runId, instanceId)
      );
    },
    name: "postgres",
    open: async () => {
      assert.ok(POSTGRES_URL, "PDPP_TEST_POSTGRES_URL is configured when this backend runs");
      await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
      await createPeopleStore().adoptInstallOwner("owner_local");
      await postgresQuery("DELETE FROM controller_active_runs WHERE connector_id = $1", [SOURCE]);
      await postgresQuery("DELETE FROM connector_instances WHERE connector_id = $1", [SOURCE]);
      await postgresQuery("DELETE FROM spine_events WHERE source_id = $1", [SOURCE]);
      await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ($1, '{}') ON CONFLICT DO NOTHING", [SOURCE]);
    },
  },
];

function stamp(minutesAgo: number): string {
  return new Date(Date.UTC(2026, 5, 1, 12, 0, 0) - minutesAgo * 60_000).toISOString();
}

/**
 * Controller kinds start with run.started and hold a lease from admission until the
 * end event (run-executor / controller / scheduler-store); every one of them is
 * "running now" while leased:
 *   live       a scheduled run
 *   manual     a run started by the owner ("run now")
 *   webhook    a run started by a source webhook
 *   upload     a manual-upload import run
 *   browser    a browser run past surface acquisition
 *   starting   leased, run.started not written yet (only run.progress_reported so far)
 * Device exporter runs hold no lease and write no run.started: the server issues a run
 * sequence at run start and writes its only spine event, run.completed, at the terminal
 * commit (operations/local-device-terminal-collection.ts), so an in-flight device run
 * has no spine events at all:
 *   device     a finished device run (run.completed, actor local_device)
 * Runs that are not running:
 *   finished   ended (run.completed, succeeded)
 *   failed     ended (run.failed)
 *   orphan     started, no lease, no end
 *   stale      started and leased but already ended
 *   partial    run.progress_reported "in_progress", no run.started, no lease
 */
type RunShape =
  | "browser"
  | "device"
  | "failed"
  | "finished"
  | "live"
  | "manual"
  | "orphan"
  | "partial"
  | "stale"
  | "starting"
  | "upload"
  | "webhook";

const RUNNING_SHAPES: readonly RunShape[] = ["browser", "live", "manual", "starting", "upload", "webhook"];
const TRIGGER_KIND: Partial<Record<RunShape, string>> = {
  live: "scheduled",
  manual: "manual",
  upload: "manual_upload",
  webhook: "source_webhook",
};

// Runs are listed newest first; ids are `<shape>_<index>`.
async function seedRuns(backend: Backend, shapes: readonly RunShape[]): Promise<string[]> {
  let minutesAgo = 0;
  const ids: string[] = [];
  const emit = async (
    id: string,
    eventType: string,
    status: string,
    options: { actorType?: string; instanceId?: string; triggerKind?: string } = {}
  ) => {
    await emitSpineEvent({
      ...(options.actorType ? { actor_type: options.actorType } : {}),
      data: options.instanceId
        ? {
            boot_epoch: BOOT_EPOCH,
            connector_instance_id: options.instanceId,
            seq: 1,
            ...(options.triggerKind ? { trigger_kind: options.triggerKind } : {}),
          }
        : {},
      event_type: eventType,
      object_id: id,
      object_type: "run",
      occurred_at: stamp(minutesAgo),
      run_id: id,
      source_id: SOURCE,
      source_kind: "connector",
      status,
    });
  };
  for (const [index, shape] of shapes.entries()) {
    minutesAgo += 2;
    const id = `${SOURCE}_${shape}_${String(index).padStart(3, "0")}`;
    ids.push(id);
    const instanceId = `cin_${id}`;
    if (shape === "finished" || shape === "failed") {
      // biome-ignore lint/performance/noAwaitInLoops: fixture events keep their order.
      await emit(
        id,
        shape === "finished" ? "run.completed" : "run.failed",
        shape === "finished" ? "succeeded" : "failed"
      );
    } else if (shape === "device") {
      await emit(id, "run.completed", "succeeded", { actorType: "local_device" });
    } else if (shape === "partial" || shape === "starting") {
      await emit(id, "run.progress_reported", "in_progress");
      if (shape === "starting") {
        await backend.lease(id, instanceId);
      }
    } else {
      const triggerKind = TRIGGER_KIND[shape];
      await emit(id, "run.started", "started", triggerKind ? { instanceId, triggerKind } : { instanceId });
      if (shape === "browser") {
        minutesAgo -= 1;
        await emit(id, "run.browser_surface_ready", "ready");
        minutesAgo += 1;
      }
      if (shape !== "orphan") {
        await backend.lease(id, instanceId);
      }
      if (shape === "stale") {
        minutesAgo -= 1;
        await emit(id, "run.completed", "succeeded");
        minutesAgo += 1;
      }
    }
  }
  return ids;
}

function listRuns(filters: Record<string, unknown>) {
  return executeRefSpineCorrelationsList(
    { filters: { sourceId: SOURCE, sourceKind: "connector", ...filters }, kind: "run" },
    { listSpineCorrelations: (kind, filters) => listSpineCorrelations(kind, { ...filters, subjectId: "owner_local" }) }
  );
}

function runIds(envelope: Awaited<ReturnType<typeof listRuns>>): string[] {
  return envelope.data.map((entry) => ("run_id" in entry ? String(entry.run_id) : ""));
}

async function pageThrough(filters: Record<string, unknown>, maxPages: number) {
  const pages: Awaited<ReturnType<typeof listRuns>>[] = [];
  let cursor: string | undefined;
  do {
    // biome-ignore lint/performance/noAwaitInLoops: each cursor depends on the preceding page.
    const envelope = await listRuns({ ...filters, ...(cursor ? { cursor } : {}) });
    pages.push(envelope);
    assert.ok(pages.length <= maxPages, "paging must terminate");
    if (envelope.has_more) {
      assert.equal(typeof envelope.next_cursor, "string", "has_more requires next_cursor");
    } else {
      assert.equal(envelope.next_cursor, undefined, "the last page carries no cursor");
    }
    cursor = envelope.has_more ? envelope.next_cursor : undefined;
  } while (cursor);
  return pages;
}

for (const backend of BACKENDS) {
  const skip =
    backend.name === "postgres" && !POSTGRES_URL ? "PDPP_TEST_POSTGRES_URL is required for PostgreSQL" : false;
  const withBackend = (name: string, run: () => Promise<void>) =>
    test(`${backend.name}: ${name}`, { skip }, async () => {
      await backend.open();
      try {
        await run();
      } finally {
        await backend.close();
      }
    });

  withBackend("a running sync behind more than limit * 4 newer finished runs is listed", async () => {
    // limit 5, so the old windows were 5 and 20 runs: 21 newer finished runs hid the live one.
    const ids = await seedRuns(backend, [...Array.from({ length: 21 }, () => "finished" as const), "live"]);
    const envelope = await listRuns({ limit: 5, status: "in_progress" });
    assert.deepEqual(runIds(envelope), [ids.at(-1)]);
    assert.equal(envelope.has_more, false);
    assert.equal(envelope.next_cursor, undefined);
  });

  withBackend("in-progress paging is exact across pages, including a page that ends the list exactly", async () => {
    // 25 live runs spread through 60 other runs.
    const shapes: RunShape[] = [];
    for (let i = 0; i < 60; i += 1) {
      shapes.push(i % 5 === 0 ? "live" : "finished");
    }
    shapes.push(...Array.from({ length: 13 }, () => "live" as const));
    const ids = await seedRuns(backend, shapes);
    const live = ids.filter((id) => id.includes("_live_"));
    assert.equal(live.length, 25);
    const pages = await pageThrough({ limit: 10, status: "in_progress" }, 3);
    assert.deepEqual(
      pages.map((page) => page.data.length),
      [10, 10, 5]
    );
    assert.deepEqual(
      pages.map((page) => page.has_more),
      [true, true, false]
    );
    assert.deepEqual(pages.flatMap(runIds), live);
    // A page that holds exactly the remaining runs ends the list.
    const exact = await pageThrough({ limit: 25, status: "in_progress" }, 1);
    assert.equal(exact[0]?.has_more, false);
    assert.equal(exact[0]?.data.length, 25);
  });

  withBackend("a run that ended or lost its lease is not listed as running", async () => {
    const ids = await seedRuns(backend, ["orphan", "stale", "live", "finished", "failed"]);
    const envelope = await listRuns({ limit: 10, status: "in_progress" });
    assert.deepEqual(runIds(envelope), [ids[2]]);
    assert.equal(envelope.has_more, false);
  });

  withBackend("a status the query cannot answer exactly still ends only when every run was examined", async () => {
    // limit 2, window 8: 12 newer failed runs hide the 3 older succeeded ones from the first window.
    const ids = await seedRuns(backend, [
      ...Array.from({ length: 12 }, () => "failed" as const),
      ...Array.from({ length: 3 }, () => "finished" as const),
    ]);
    const first = await listRuns({ limit: 2, status: "succeeded" });
    assert.deepEqual(runIds(first), []);
    assert.equal(first.has_more, true, "the window ended before the runs did");
    assert.equal(typeof first.next_cursor, "string");
    const pages = await pageThrough({ limit: 2, status: "succeeded" }, 6);
    assert.deepEqual(pages.flatMap(runIds), ids.slice(-3));
  });

  withBackend("a window used up exactly, with no run beyond it, does not offer another page", async () => {
    // limit 2, window 8: exactly 8 runs exist and none matches.
    await seedRuns(
      backend,
      Array.from({ length: 8 }, () => "failed" as const)
    );
    const envelope = await listRuns({ limit: 2, status: "succeeded" });
    assert.deepEqual(runIds(envelope), []);
    assert.equal(envelope.has_more, false);
    assert.equal(envelope.next_cursor, undefined);
  });

  withBackend("the status shown on each run and the in-progress list use one rule, for every run kind", async () => {
    const shapes: RunShape[] = [
      "live",
      "manual",
      "webhook",
      "upload",
      "browser",
      "starting",
      "orphan",
      "stale",
      "partial",
      "device",
      "finished",
      "failed",
    ];
    const ids = await seedRuns(backend, shapes);
    const all = await listRuns({ limit: 50 });
    const projected = all.data
      .filter((entry) => entry.status === "in_progress")
      .map((entry) => ("run_id" in entry ? String(entry.run_id) : ""));
    const listed = runIds(await listRuns({ limit: 50, status: "in_progress" }));
    assert.deepEqual(listed.sort(), projected.sort(), "the list and the shown status agree");
    assert.deepEqual(
      listed.sort(),
      ids.filter((id) => RUNNING_SHAPES.some((shape) => id.includes(`_${shape}_`))).sort(),
      "every controller kind with a lease is running; no lease, or an end event, is not"
    );
    const shown = new Map(all.data.map((entry) => ["run_id" in entry ? String(entry.run_id) : "", entry.status]));
    assert.equal(shown.get(ids[shapes.indexOf("partial")] as string), "failed", "no lease: an orphan, not running");
    assert.equal(shown.get(ids[shapes.indexOf("device")] as string), "succeeded");
  });

  withBackend("an unfiltered cursor returns the next page, not the first again", async () => {
    await seedRuns(
      backend,
      Array.from({ length: 25 }, () => "finished" as const)
    );
    const first = await listRuns({ limit: 10 });
    assert.equal(first.has_more, true);
    assert.equal(typeof first.next_cursor, "string");
    const second = await listRuns({ cursor: first.next_cursor, limit: 10 });
    assert.deepEqual(
      runIds(second).filter((id) => runIds(first).includes(id)),
      [],
      "second page repeats nothing from the first"
    );
    assert.equal(second.data.length, 10);
  });
}

// The PostgreSQL reader reads run ids, then awaits their events. A run that ends in
// between must not come back in the running list with its end status. SQLite reads
// both in one synchronous pass, so this gap exists on PostgreSQL only.
const postgresBackend = BACKENDS.find((backend) => backend.name === "postgres") as Backend;
const postgresSkip = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is required for PostgreSQL";

const racedEnd: readonly { readonly name: string; readonly end: (runId: string) => Promise<void> }[] = [
  {
    end: async (runId) => {
      await emitSpineEvent({
        data: {},
        event_type: "run.completed",
        object_id: runId,
        object_type: "run",
        occurred_at: stamp(0),
        run_id: runId,
        source_id: SOURCE,
        source_kind: "connector",
        status: "succeeded",
      });
      await postgresQuery("DELETE FROM controller_active_runs WHERE run_id = $1", [runId]);
    },
    name: "completes",
  },
  {
    end: async (runId) => {
      await postgresQuery("DELETE FROM controller_active_runs WHERE run_id = $1", [runId]);
    },
    name: "loses its lease",
  },
];

for (const race of racedEnd) {
  test(`postgres: a run that ${race.name} between the id read and hydration is not listed as running`, {
    skip: postgresSkip,
  }, async () => {
    await postgresBackend.open();
    try {
      const ids = await seedRuns(postgresBackend, ["live", "manual"]);
      const [first, second] = ids as [string, string];
      __testOnlySetRunListHydrationHook(async () => {
        __testOnlySetRunListHydrationHook(null);
        await race.end(first);
      });
      const envelope = await listRuns({ limit: 5, status: "in_progress" });
      assert.deepEqual(runIds(envelope), [second]);
      assert.ok(
        envelope.data.every((entry) => entry.status === "in_progress"),
        "every listed run is running"
      );
      assert.equal(envelope.has_more, false);
      assert.equal(envelope.next_cursor, undefined);
    } finally {
      __testOnlySetRunListHydrationHook(null);
      await postgresBackend.close();
    }
  });
}

test("postgres: a run dropped after hydration leaves has_more and the cursor on the id window", {
  skip: postgresSkip,
}, async () => {
  await postgresBackend.open();
  try {
    // limit 2: three leased runs, so the id window holds two and a lookahead. The first ends mid-read.
    const ids = await seedRuns(postgresBackend, ["live", "manual", "webhook"]);
    __testOnlySetRunListHydrationHook(async () => {
      __testOnlySetRunListHydrationHook(null);
      await racedEnd[0]?.end(ids[0] as string);
    });
    const firstPage = await listRuns({ limit: 2, status: "in_progress" });
    assert.deepEqual(runIds(firstPage), [ids[1]], "the ended run is dropped; the page is short");
    assert.equal(firstPage.has_more, true);
    assert.equal(typeof firstPage.next_cursor, "string");
    const secondPage = await listRuns({ cursor: firstPage.next_cursor, limit: 2, status: "in_progress" });
    assert.deepEqual(runIds(secondPage), [ids[2]], "the next page continues after the last run examined");
    assert.equal(secondPage.has_more, false);
  } finally {
    __testOnlySetRunListHydrationHook(null);
    await postgresBackend.close();
  }
});
