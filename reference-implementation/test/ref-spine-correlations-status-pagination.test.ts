// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pagination contract of the status-filtered run list behind
 * `GET /_ref/runs?status=...`, exercised through the real
 * `ref.spine.correlations.list` operation and the real spine store.
 *
 * Contract: an envelope with `has_more: true` always carries a `next_cursor`,
 * and following that cursor returns the next, distinct matches. The console's
 * "running now" read depends on both: it pages until `has_more` is false and
 * throws when a page says `has_more` without a cursor.
 *
 * Regression: the PostgreSQL reader cut the page to `limit` aggregates and only
 * then filtered by status. With in-progress runs behind `limit` newer finished
 * runs, the page came back empty with `has_more: true` and no cursor, and the
 * aggregate query never read `cursor`, so a cursor could not advance.
 *
 * The same scenarios run on SQLite always, and on PostgreSQL when
 * PDPP_TEST_POSTGRES_URL names a dedicated test database.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { emitSpineEvent, listSpineCorrelations } from "../lib/spine.ts";
import { executeRefSpineCorrelationsList } from "../operations/ref-spine-correlations-list/index.ts";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const SOURCE = `pagination_${Date.now().toString(36)}`;
const BOOT_EPOCH = "00000000-0000-4000-8000-000000000009";

interface Backend {
  readonly close: () => Promise<void>;
  readonly name: string;
  readonly open: () => Promise<void>;
}

const BACKENDS: readonly Backend[] = [
  {
    close: async () => closeDb(),
    name: "sqlite",
    open: async () => {
      initDb();
    },
  },
  {
    close: async () => {
      await postgresQuery("DELETE FROM spine_events WHERE source_id = $1", [SOURCE]).catch(() => undefined);
      await closePostgresStorage();
    },
    name: "postgres",
    open: async () => {
      assert.ok(POSTGRES_URL, "PDPP_TEST_POSTGRES_URL is configured when this backend runs");
      await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
      await postgresQuery("DELETE FROM spine_events WHERE source_id = $1", [SOURCE]);
    },
  },
];

function stamp(minutesAgo: number): string {
  return new Date(Date.UTC(2026, 5, 1, 12, 0, 0) - minutesAgo * 60_000).toISOString();
}

// `newestFinished` finished runs are the most recent, then `inProgress`
// in-progress runs, then `olderFinished` finished runs.
async function seedRuns(shape: { newestFinished: number; inProgress: number; olderFinished: number }): Promise<void> {
  let minutesAgo = 0;
  const emit = async (id: string, eventType: string, status: string) => {
    minutesAgo += 1;
    await emitSpineEvent({
      data: { boot_epoch: BOOT_EPOCH, connector_instance_id: "cin_pagination", seq: 1 },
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
  for (let i = 0; i < shape.newestFinished; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: fixture events keep their order.
    await emit(`${SOURCE}_new_${String(i).padStart(3, "0")}`, "run.completed", "succeeded");
  }
  for (let i = 0; i < shape.inProgress; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: fixture events keep their order.
    await emit(`${SOURCE}_live_${String(i).padStart(3, "0")}`, "run.progress", "in_progress");
  }
  for (let i = 0; i < shape.olderFinished; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: fixture events keep their order.
    await emit(`${SOURCE}_old_${String(i).padStart(3, "0")}`, "run.completed", "succeeded");
  }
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

for (const backend of BACKENDS) {
  const skip =
    backend.name === "postgres" && !POSTGRES_URL ? "PDPP_TEST_POSTGRES_URL is required for PostgreSQL" : false;

  test(`${backend.name}: in-progress runs behind newer finished runs are returned, not hidden behind has_more`, {
    skip,
  }, async () => {
    await backend.open();
    try {
      // 30 newer finished runs, then 2 in-progress runs, then 30 older finished runs.
      await seedRuns({ inProgress: 2, newestFinished: 30, olderFinished: 30 });
      const envelope = await listRuns({ limit: 10, status: "in_progress" });
      assert.deepEqual(runIds(envelope), [`${SOURCE}_live_000`, `${SOURCE}_live_001`]);
      assert.equal(envelope.has_more, false, "no further in-progress run exists");
      assert.equal(envelope.next_cursor, undefined);
    } finally {
      await backend.close();
    }
  });

  test(`${backend.name}: has_more always carries a cursor that advances to distinct matches`, { skip }, async () => {
    await backend.open();
    try {
      await seedRuns({ inProgress: 25, newestFinished: 5, olderFinished: 40 });
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        // biome-ignore lint/performance/noAwaitInLoops: each cursor depends on the preceding page.
        const envelope = await listRuns({ limit: 10, status: "in_progress", ...(cursor ? { cursor } : {}) });
        pages += 1;
        assert.ok(pages <= 5, "paging must terminate");
        if (envelope.has_more) {
          assert.equal(typeof envelope.next_cursor, "string", "has_more requires next_cursor");
        }
        seen.push(...runIds(envelope));
        cursor = envelope.has_more ? envelope.next_cursor : undefined;
      } while (cursor);
      assert.equal(new Set(seen).size, 25, "every in-progress run appears exactly once");
      assert.equal(seen.length, 25);
    } finally {
      await backend.close();
    }
  });

  test(`${backend.name}: an unfiltered cursor returns the next page, not the first again`, { skip }, async () => {
    await backend.open();
    try {
      await seedRuns({ inProgress: 0, newestFinished: 25, olderFinished: 0 });
      const first = await listRuns({ limit: 10 });
      assert.equal(first.has_more, true);
      assert.equal(typeof first.next_cursor, "string");
      const second = await listRuns({ cursor: first.next_cursor, limit: 10 });
      const overlap = runIds(second).filter((id) => runIds(first).includes(id));
      assert.deepEqual(overlap, [], "second page repeats nothing from the first");
      assert.equal(second.data.length, 10);
    } finally {
      await backend.close();
    }
  });
}
