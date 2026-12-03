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

import { emitSpineEvent, listSpineCorrelations } from "../lib/spine.ts";
import { executeRefSpineCorrelationsList } from "../operations/ref-spine-correlations-list/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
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

const LEASE_ARGS = (runId: string, instanceId: string) => [instanceId, SOURCE, runId, "trace", "scn", stamp(0)];

const BACKENDS: readonly Backend[] = [
  {
    close: async () => closeDb(),
    lease: (runId, instanceId) => {
      getDb()
        .prepare(
          `INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(...LEASE_ARGS(runId, instanceId));
      return Promise.resolve();
    },
    name: "sqlite",
    open: () => {
      initDb();
      return Promise.resolve();
    },
  },
  {
    close: async () => {
      await postgresQuery("DELETE FROM controller_active_runs WHERE connector_id = $1", [SOURCE]).catch(
        () => undefined
      );
      await postgresQuery("DELETE FROM spine_events WHERE source_id = $1", [SOURCE]).catch(() => undefined);
      await closePostgresStorage();
    },
    lease: async (runId, instanceId) => {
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
      await postgresQuery("DELETE FROM controller_active_runs WHERE connector_id = $1", [SOURCE]);
      await postgresQuery("DELETE FROM spine_events WHERE source_id = $1", [SOURCE]);
    },
  },
];

function stamp(minutesAgo: number): string {
  return new Date(Date.UTC(2026, 5, 1, 12, 0, 0) - minutesAgo * 60_000).toISOString();
}

/**
 * finished   a run that ended (run.completed, status succeeded)
 * failed     a run that ended (run.failed, status failed)
 * live       started and holding a lease: running now
 * orphan     started, no lease, no end: not running
 * stale      started and leased but already ended: not running
 */
type RunShape = "failed" | "finished" | "live" | "orphan" | "stale";

// Runs are listed newest first; ids are `<shape>_<index>`.
async function seedRuns(backend: Backend, shapes: readonly RunShape[]): Promise<string[]> {
  let minutesAgo = 0;
  const ids: string[] = [];
  const emit = async (id: string, eventType: string, status: string, startedBy?: string) => {
    await emitSpineEvent({
      data: startedBy ? { boot_epoch: BOOT_EPOCH, connector_instance_id: startedBy, seq: 1 } : {},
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
    if (shape === "finished" || shape === "failed") {
      // biome-ignore lint/performance/noAwaitInLoops: fixture events keep their order.
      await emit(
        id,
        shape === "finished" ? "run.completed" : "run.failed",
        shape === "finished" ? "succeeded" : "failed"
      );
      continue;
    }
    const instanceId = `cin_${id}`;
    await emit(id, "run.started", "started", instanceId);
    if (shape !== "orphan") {
      await backend.lease(id, instanceId);
    }
    if (shape === "stale") {
      minutesAgo -= 1;
      await emit(id, "run.completed", "succeeded");
      minutesAgo += 1;
    }
  }
  return ids;
}

function listRuns(filters: Record<string, unknown>) {
  return executeRefSpineCorrelationsList(
    { filters: { sourceId: SOURCE, sourceKind: "connector", ...filters }, kind: "run" },
    { listSpineCorrelations }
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
