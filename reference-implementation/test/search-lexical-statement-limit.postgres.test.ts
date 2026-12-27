// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The word search build goes on when PostgreSQL's statement limit cancels one statement of it (the same place is
// tried again with a smaller page, and a single record after a pause), and when a lock is held past its limit. Only one pass runs in each test, so a pass
// that finishes never started again from the first record.

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import {
  __setConnectorInstanceWritePhaseHookForTest,
  ConnectorInstanceAdmissionError,
  connectorInstanceAdvisoryLockKey,
} from "../server/connector-instance-write-coordinator.ts";
import { closeDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { deleteAllRecords } from "../server/records.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { __setLexicalPageRetryWaitForTest } from "../server/search-priority.ts";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import { CONNECTOR_ID, expectedIndexDump, INSTANCE_ID, lexicalPass, manifest } from "./helpers/lexical-catch-up-cost.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
let databaseCount = 0;

async function withStorage(body: () => Promise<void>): Promise<void> {
  databaseCount += 1;
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL as string,
      databaseName: `pdpp_test_lexical_budget_${process.pid.toString(16).padStart(8, "0").slice(-8)}_${databaseCount}`,
    },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      configureSemanticBackend(null);
      try {
        await registerConnector(manifest());
        // The connection row carries the record-reset generation a stream reset advances.
        await postgresQuery(
          `INSERT INTO connector_instances(
             connector_instance_id, owner_subject_id, connector_id, display_name, status,
             source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
           ) VALUES($1, $2, $3, 'fixture', 'active', 'account', $1, '{}'::jsonb, $4, $4, NULL)`,
          [INSTANCE_ID, OWNER_AUTH_DEFAULT_SUBJECT_ID, CONNECTOR_ID, "2026-07-16T00:00:00.000Z"]
        );
        await body();
      } finally {
        __setLexicalBackfillPhaseHookForTest(null);
        configureSemanticBackend(null);
        await closePostgresStorage();
        closeDb();
      }
    }
  );
}

/** Records k{from}..k{to - 1} with versions from + 1..to, in one statement: a pass reads the records table only. */
async function ingest(from: number, to: number): Promise<void> {
  await postgresQuery(
    `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, primary_key_text)
     SELECT $1, $2, 'items', 'k' || i, jsonb_build_object('id', 'k' || i, 'subject', 'subject ' || i),
            '2026-07-16T00:00:00.000Z', i + 1, FALSE, 'k' || i
       FROM generate_series($3::int, $4::int - 1) AS i`,
    [CONNECTOR_ID, INSTANCE_ID, from, to]
  );
}

/**
 * Make PostgreSQL cancel statements on `table` as its statement limit does: the statement fails with
 * the same code and its transaction rolls back. `when` is SQL over `changed`, the rows the
 * statement inserted or deleted. `times` ends the cancelling (a sequence survives the rollback).
 */
async function cancelStatements(
  event: "DELETE" | "INSERT" | "UPDATE",
  when: string,
  times = 1_000_000,
  table = "lexical_search_index"
): Promise<void> {
  await postgresQuery("CREATE SEQUENCE word_cancels");
  await postgresQuery(`CREATE FUNCTION word_cancel() RETURNS trigger AS $$
    BEGIN
      IF (SELECT ${when} FROM changed) THEN
        IF nextval('word_cancels') <= ${times} THEN
          RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = '57014';
        END IF;
      END IF;
      RETURN NULL;
    END; $$ LANGUAGE plpgsql`);
  await postgresQuery(`CREATE TRIGGER word_cancel AFTER ${event} ON ${table}
    REFERENCING ${event === "INSERT" ? "NEW" : "OLD"} TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION word_cancel()`);
}

async function cancelsSeen(): Promise<number> {
  const { rows } = await postgresQuery<{ n: string }>(
    "SELECT CASE WHEN is_called THEN last_value ELSE 0 END::text AS n FROM word_cancels"
  );
  return Number(rows[0]?.n);
}

const holds = (key: string) => `COALESCE(bool_or(record_key = '${key}'), FALSE)`;
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index);

async function indexDump(): Promise<string[]> {
  const { rows } = await postgresQuery<{ row: string }>(
    "SELECT record_key || '|' || field || '|' || value AS row FROM lexical_search_index WHERE connector_instance_id = $1",
    [INSTANCE_ID]
  );
  return rows.map(({ row }) => row).sort();
}

async function savedPosition(): Promise<number> {
  return Number(
    (
      await postgresQuery<{ position: string }>(
        "SELECT indexed_through_version::text AS position FROM lexical_search_meta WHERE connector_instance_id = $1 AND stream = 'items'",
        [INSTANCE_ID]
      )
    ).rows[0]?.position
  );
}

async function maxRecordVersion(): Promise<number> {
  return Number(
    (
      await postgresQuery<{ v: string }>(
        "SELECT MAX(version)::text AS v FROM records WHERE connector_instance_id = $1 AND stream = 'items'",
        [INSTANCE_ID]
      )
    ).rows[0]?.v
  );
}

if (POSTGRES_URL) {
  const options = { concurrency: false, timeout: 120_000 };
  const withQuickRetries = async (body: () => Promise<void>) => {
    __setLexicalPageRetryWaitForTest(1);
    try {
      await withStorage(body);
    } finally {
      __setLexicalPageRetryWaitForTest(null);
    }
  };

  test("a full pass goes on after the statement limit cancelled one page", options, async () => {
    await withQuickRetries(async () => {
      await ingest(0, 1100);
      await cancelStatements("INSERT", holds("k700"), 1);
      await lexicalPass();
      assert.ok((await cancelsSeen()) >= 1);
      assert.deepEqual(await indexDump(), expectedIndexDump(range(0, 1100)));
      assert.equal(await savedPosition(), await maxRecordVersion());
    });
  });

  test("a full pass finishes when large pages are always cancelled", options, async () => {
    await withQuickRetries(async () => {
      await ingest(0, 1100);
      await cancelStatements("INSERT", "COUNT(*) > 100");
      await lexicalPass();
      assert.ok((await cancelsSeen()) >= 1);
      assert.deepEqual(await indexDump(), expectedIndexDump(range(0, 1100)));
      assert.equal(await savedPosition(), await maxRecordVersion());
    });
  });

  test("a full pass waits and tries again when a single record is cancelled", options, async () => {
    await withQuickRetries(async () => {
      await ingest(0, 20);
      // Enough to reach a page of one record (nine sizes from 500) and to cancel that one three times.
      await cancelStatements("INSERT", holds("k0"), 11);
      await lexicalPass();
      assert.ok((await cancelsSeen()) >= 11);
      assert.deepEqual(await indexDump(), expectedIndexDump(range(0, 20)));
    });
  });

  test("a catch-up that fails for good saves no position past what it wrote", options, async () => {
    await withQuickRetries(async () => {
      await ingest(0, 10);
      await lexicalPass();
      const before = await savedPosition();
      await ingest(10, 200);
      await cancelStatements("INSERT", holds("k60"));
      await assert.rejects(lexicalPass(), /statement_timeout/);
      const position = await savedPosition();
      const { rows } = await postgresQuery<{ indexed: boolean; version: string }>(
        `SELECT r.version::text AS version, EXISTS (
           SELECT 1 FROM lexical_search_index l
            WHERE l.connector_instance_id = r.connector_instance_id AND l.stream = r.stream AND l.record_key = r.record_key
         ) AS indexed
           FROM records r WHERE r.connector_instance_id = $1 AND r.stream = 'items' AND r.version <= $2`,
        [INSTANCE_ID, position]
      );
      assert.ok(position > before, "the pieces before the bad record keep their progress");
      assert.ok(rows.every((row) => row.indexed), "every record up to the saved position is in the index");
      await postgresQuery("DROP TRIGGER word_cancel ON lexical_search_index");
      await lexicalPass();
      assert.deepEqual(await indexDump(), expectedIndexDump(range(0, 200)));
    });
  });

  test("a cancelled read costs a smaller read", options, async () => {
    await withQuickRetries(async () => {
      await ingest(0, 600);
      await lexicalPass({
        onPhase: (phase, pages) => {
          if (phase === "after-page-fetch" && pages === 2) {
            throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
          }
        },
      });
      assert.deepEqual(await indexDump(), expectedIndexDump(range(0, 600)));
    });
  });

  test("removing the rows of deleted records goes on in smaller pieces", options, async () => {
    await withQuickRetries(async () => {
      await ingest(0, 600);
      await lexicalPass();
      await cancelStatements("DELETE", "COUNT(*) > 100");
      // Tombstones: the page's own prune removes these rows.
      await postgresQuery(
        "UPDATE records SET deleted = TRUE, version = version + 600 WHERE connector_instance_id = $1 AND version <= 250",
        [INSTANCE_ID]
      );
      await lexicalPass();
      const afterPrune = await cancelsSeen();
      assert.ok(afterPrune >= 1);
      assert.deepEqual(await indexDump(), expectedIndexDump(range(250, 600)));
      // No tombstones: only the sweep finds these rows.
      await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1 AND version BETWEEN 251 AND 550", [INSTANCE_ID]);
      await postgresQuery("UPDATE lexical_search_meta SET indexed_through_version = NULL WHERE connector_instance_id = $1", [
        INSTANCE_ID,
      ]);
      await lexicalPass();
      assert.ok((await cancelsSeen()) > afterPrune);
      assert.deepEqual(await indexDump(), expectedIndexDump(range(550, 600)));
    });
  });

  // Real locks, held by a second connection past a short limit, until the pass asks for its next write.
  const manifestLock = "SELECT pg_advisory_xact_lock(hashtext('connector_activation'), hashtext($1))";
  const instanceLock = "SELECT pg_advisory_xact_lock($1::bigint)";
  for (const [name, sql, key] of [
    ["the source's description", manifestLock, CONNECTOR_ID],
    ["the source's records", instanceLock, connectorInstanceAdvisoryLockKey(INSTANCE_ID)],
  ] as const) {
    test(`a full pass goes on after ${name} stayed locked during a page and during the publication`, options, async () => {
      await withQuickRetries(async () => {
        await ingest(0, 700);
        const limitBefore = process.env.PDPP_INGEST_LOCK_WAIT_MS;
        process.env.PDPP_INGEST_LOCK_WAIT_MS = "25";
        const holder = await getPostgresPool().connect();
        let held = false;
        let writesAsked = 0;
        const refusedAt: string[] = [];
        const hold = async (where: string) => {
          await holder.query("BEGIN");
          await holder.query(sql, [key]);
          held = true;
          writesAsked = 0;
          refusedAt.push(where);
        };
        const release = async () => {
          if (held) await holder.query("ROLLBACK");
          held = false;
        };
        __setConnectorInstanceWritePhaseHookForTest(async (stage) => {
          if (stage !== "before_key_acquire") return;
          writesAsked += 1;
          // The first write meets the lock; it is gone for the second try.
          if (held && writesAsked === 2) await release();
        });
        let sweepPieces = 0;
        try {
          const { pages } = await lexicalPass({
            onPhase: async (phase, page) => {
              if (phase === "after-page-fetch" && page === 2) await hold("page");
              // 700 rows: two pieces with rows, then the empty one. Only the publication follows.
              if (phase === "orphan-sweep-piece") {
                sweepPieces += 1;
                if (sweepPieces === 3) await hold("publication");
              }
            },
          });
          assert.equal(pages, 3, "500 records, then the other 200 twice: a lock does not make the page smaller");
          assert.deepEqual(refusedAt, ["page", "publication"]);
          assert.equal(held, false, "the publication was tried a second time");
        } finally {
          __setConnectorInstanceWritePhaseHookForTest(null);
          await release();
          holder.release();
          if (limitBefore === undefined) delete process.env.PDPP_INGEST_LOCK_WAIT_MS;
          else process.env.PDPP_INGEST_LOCK_WAIT_MS = limitBefore;
        }
        assert.deepEqual(await indexDump(), expectedIndexDump(range(0, 700)));
        assert.equal(await savedPosition(), await maxRecordVersion());
      });
    });
  }

  // The first write of a new stream inserts its row (the unfinished mark); the publication updates that row.
  for (const [name, event] of [
    ["the unfinished mark", "INSERT"],
    ["the publication", "UPDATE"],
  ] as const) {
    test(`a full pass is published after the statement limit cancelled ${name}`, options, async () => {
      await withQuickRetries(async () => {
        await ingest(0, 20);
        await cancelStatements(event, "TRUE", 1, "lexical_search_meta");
        await lexicalPass();
        assert.equal(await cancelsSeen(), 2, "cancelled once, then written");
        assert.deepEqual(await indexDump(), expectedIndexDump(range(0, 20)));
        assert.equal(await savedPosition(), await maxRecordVersion());
      });
    });
  }

  const cancelled = () =>
    Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });

  for (const [name, differs] of [
    ["matching", false],
    ["differing", true],
  ] as const) {
    test(`the check of a ${name} index goes on from the same place after one page was cancelled`, options, async () => {
      await withQuickRetries(async () => {
        await ingest(0, 1100);
        await lexicalPass();
        if (differs) {
          await postgresQuery(
            "UPDATE lexical_search_index SET value = 'wrong' WHERE connector_instance_id = $1 AND record_key = 'k1099'",
            [INSTANCE_ID]
          );
        }
        let checks = 0;
        const { pages } = await lexicalPass({
          onPhase: (phase) => {
            if (phase !== "content-check-page") return;
            checks += 1;
            if (checks === 2) throw cancelled();
          },
          repair: true,
        });
        // 500 records, the cancelled 500, then 250, 250 and 100: a second read of the first page would add to them.
        assert.equal(checks, differs ? 5 : 6, "a matching index ends with one empty page");
        assert.equal(pages > 0, differs, "only a differing index is built again");
        assert.deepEqual(await indexDump(), expectedIndexDump(range(0, 1100)));
      });
    });
  }

  test("a busy source does not throw away the check that came before the first write", options, async () => {
    await withQuickRetries(async () => {
      await ingest(0, 600);
      await lexicalPass();
      await postgresQuery(
        "UPDATE lexical_search_index SET value = 'wrong' WHERE connector_instance_id = $1 AND record_key = 'k599'",
        [INSTANCE_ID]
      );
      let refused = 0;
      let checks = 0;
      __setConnectorInstanceWritePhaseHookForTest((stage) => {
        if (stage === "before_key_acquire" && refused < 2) {
          refused += 1;
          throw new ConnectorInstanceAdmissionError();
        }
      });
      try {
        await lexicalPass({
          onPhase: (phase) => {
            if (phase === "content-check-page") checks += 1;
          },
          repair: true,
        });
      } finally {
        __setConnectorInstanceWritePhaseHookForTest(null);
      }
      assert.equal(refused, 2);
      assert.equal(checks, 2, "600 records are compared once");
      assert.deepEqual(await indexDump(), expectedIndexDump(range(0, 600)));
    });
  });

  test("shutdown ends the check while it waits to try a page again", options, async () => {
    await withStorage(async () => {
      await ingest(0, 20);
      await lexicalPass();
      // Longer than this test may take, so only the shutdown can end the wait.
      __setLexicalPageRetryWaitForTest(20 * 60_000);
      const waiting = new AbortController();
      let checks = 0;
      try {
        await assert.rejects(
          lexicalPass({
            onPhase: (phase) => {
              if (phase !== "content-check-page") return;
              checks += 1;
              // 500, 250, 125, 62, 31, 15, 7, 3, 1: the ninth read is one record, and only that one waits.
              if (checks === 9) setTimeout(() => waiting.abort(new Error("shutdown in the check")), 40);
              throw cancelled();
            },
            repair: true,
            signal: waiting.signal,
          }),
          /shutdown in the check/
        );
        assert.equal(checks, 9);
      } finally {
        __setLexicalPageRetryWaitForTest(null);
      }
    });
  });

  test("shutdown stops a pass between two pieces and while it waits to try again", options, async () => {
    await withStorage(async () => {
      await ingest(0, 600);
      await cancelStatements("INSERT", "COUNT(*) > 100");
      const between = new AbortController();
      await assert.rejects(
        lexicalPass({
          onPhase: (phase) => {
            if (phase === "after-page-upsert") between.abort(new Error("shutdown between pieces"));
          },
          signal: between.signal,
        }),
        /shutdown between pieces/
      );
      const written = (await indexDump()).length;
      assert.ok(written > 0 && written <= 100, "the first piece is kept, no second one is written");

      await postgresQuery("DROP TRIGGER word_cancel ON lexical_search_index");
      await postgresQuery("DROP FUNCTION word_cancel");
      await postgresQuery("DROP SEQUENCE word_cancels");
      await postgresQuery("DELETE FROM lexical_search_index");
      await cancelStatements("INSERT", holds("k0"));
      // Longer than this test may take, so only the shutdown can end the wait.
      __setLexicalPageRetryWaitForTest(20 * 60_000);
      const waiting = new AbortController();
      try {
        await assert.rejects(
          lexicalPass({
            onPhase: (phase, pages) => {
              // 500, 250, 125, 62, 31, 15, 7, 3, 1: the ninth read is one record.
              if (phase === "after-page-fetch" && pages === 9) {
                setTimeout(() => waiting.abort(new Error("shutdown in the wait")), 40);
              }
            },
            signal: waiting.signal,
          }),
          /shutdown in the wait/
        );
      } finally {
        __setLexicalPageRetryWaitForTest(null);
      }
    });
  });

  test("a reset of the stream stops a pass that is trying a page again", options, async () => {
    await withQuickRetries(async () => {
      await ingest(0, 300);
      await cancelStatements("INSERT", "COUNT(*) > 100");
      await assert.rejects(
        lexicalPass({
          onPhase: async (phase, pages) => {
            if (phase === "after-page-fetch" && pages === 2) {
              await deleteAllRecords({ connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID }, "items");
            }
          },
        }),
        /superseded/
      );
      assert.deepEqual(await indexDump(), []);
    });
  });
}
