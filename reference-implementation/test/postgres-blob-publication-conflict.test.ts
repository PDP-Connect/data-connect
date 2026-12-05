// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { closeDb, initDb } from "../server/db.ts";
import { postgresPersistContentAddressedBlob } from "../server/postgres-records.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { deleteConnectionRecordRowsPostgres } from "../server/records.ts";
import { codeToStatus } from "../server/routes/ref-error-status.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
// Arbitrary advisory-lock namespace, unique to this file's scheduling seam.
const LOCK_KEY = 590_912;

interface LockActivity {
  blocking_pids: number[];
  pid: number;
  query: string;
  wait_event: string | null;
  wait_event_type: string | null;
}

async function waitForBlockingStatement(
  observer: pg.Client,
  blockerPid: number,
  queryPattern: string,
  isSettled: () => boolean,
  expectedWaitEvent?: string
): Promise<{ blocked: LockActivity | undefined; lastObserved: LockActivity[] }> {
  const deadline = Date.now() + 10_000;
  let blocked: LockActivity | undefined;
  let lastObserved: LockActivity[] = [];
  while (!(blocked || isSettled()) && Date.now() < deadline) {
    // biome-ignore lint/performance/noAwaitInLoops: each catalog snapshot must follow the previous one.
    const activity = await observer.query<LockActivity>(
      `SELECT pid, query, wait_event_type, wait_event, pg_blocking_pids(pid) AS blocking_pids
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND state = 'active'
          AND $1::int = ANY(pg_blocking_pids(pid))
          AND query ILIKE $2`,
      [blockerPid, queryPattern]
    );
    lastObserved = activity.rows;
    blocked = activity.rows.find(
      (row) =>
        row.wait_event_type === "Lock" &&
        row.blocking_pids.includes(blockerPid) &&
        (!expectedWaitEvent || row.wait_event === expectedWaitEvent)
    );
    if (!(blocked || isSettled())) {
      // PostgreSQL exposes lock state through catalog snapshots; brief real polling observes the runtime lock under test.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }
  return { blocked, lastObserved };
}

test("blob publication conflict maps to HTTP 409 in the shared error envelope", () => {
  assert.equal(codeToStatus.blob_publication_conflict, 409);
});

/**
 * The test below pauses publication at the `blob_bindings` INSERT, where the FK
 * violation surfaces. There is an EARLIER window: the `blobs` INSERT is
 * `ON CONFLICT DO NOTHING`, so when the row already exists it no-ops, and
 * reclamation can commit its delete before the following SELECT reads the row
 * back. That path never reaches the binding INSERT, so the FK handler never
 * sees it. It is the same reclaimed-during-publication race and equally
 * retryable, so it must report the same retryable conflict rather than a
 * generic server fault that tells callers not to retry.
 *
 * The statement trigger is a scheduling seam only: the production INSERT runs
 * in full, then parks before the production SELECT can start. Every other
 * statement — the publication, the reclamation and the retry — is real.
 */
test("blob publication reports a retryable conflict when reclamation wins the pre-binding window", {
  skip: !POSTGRES_URL,
}, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_blob_publish_prebind_${Date.now().toString(36)}`,
    },
    async (url) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const gate = new pg.Client({ connectionString: url });
      const cleanup = new pg.Client({ connectionString: url });
      let publication: ReturnType<typeof postgresPersistContentAddressedBlob> | undefined;
      try {
        await gate.connect();
        await cleanup.connect();
        const args = {
          connectorId: "https://registry.pdpp.test/connectors/blob_publication_prebind",
          connectorInstanceId: "cin_blob_prebind_doomed",
          data: Buffer.from("shared bytes reclaimed before the binding insert"),
          mimeType: "application/octet-stream",
          recordKey: "attachment-1",
          stream: "attachments",
        };
        const original = await postgresPersistContentAddressedBlob(args);
        const gatePid = (await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
        if (gatePid === undefined) throw new Error("the advisory-lock holder did not expose its backend pid");
        await gate.query("SELECT pg_advisory_lock($1, 1)", [LOCK_KEY]);
        await postgresQuery(
          `CREATE FUNCTION pdpp_pause_blob_insert() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN PERFORM pg_advisory_xact_lock(${LOCK_KEY}, 1); RETURN NULL; END $$`
        );
        await postgresQuery(
          "CREATE TRIGGER pdpp_pause_blob_insert AFTER INSERT ON blobs FOR EACH STATEMENT EXECUTE FUNCTION pdpp_pause_blob_insert()"
        );

        const observer = new pg.Client({ connectionString: url });
        await observer.connect();
        const previousLockWait = process.env.PDPP_INGEST_LOCK_WAIT_MS;
        process.env.PDPP_INGEST_LOCK_WAIT_MS = "15000";
        let publicationSettled = false;
        try {
          publication = postgresPersistContentAddressedBlob({
            ...args,
            connectorInstanceId: "cin_blob_prebind_survivor",
          });
          publication.then(
            () => { publicationSettled = true; },
            () => { publicationSettled = true; }
          );
          const { blocked, lastObserved } = await waitForBlockingStatement(
            observer,
            gatePid,
            "%INSERT INTO blobs%",
            () => publicationSettled
          );
          assert.ok(
            blocked,
            `publication must park after its blobs INSERT, before the read-back; last activity: ${JSON.stringify(lastObserved)}`
          );
        } finally {
          if (previousLockWait === undefined) {
            delete process.env.PDPP_INGEST_LOCK_WAIT_MS;
          } else {
            process.env.PDPP_INGEST_LOCK_WAIT_MS = previousLockWait;
          }
          await observer.end();
        }

        // Real production reclamation, not a hand-written DELETE.
        await cleanup.query("BEGIN");
        await cleanup.query("SET LOCAL lock_timeout = '2000ms'");
        await deleteConnectionRecordRowsPostgres(cleanup, "cin_blob_prebind_doomed");
        await cleanup.query("COMMIT");
        assert.equal(
          (await postgresQuery("SELECT blob_id FROM blobs WHERE blob_id = $1", [original.blob_id])).rows.length,
          0,
          "reclamation committed the delete while publication was parked"
        );

        await gate.query("SELECT pg_advisory_unlock($1, 1)", [LOCK_KEY]);
        await assert.rejects(publication, {
          code: "blob_publication_conflict",
          message: "Blob was reclaimed during publication; retry the upload.",
          statusCode: 409,
        });

        await postgresQuery("DROP TRIGGER pdpp_pause_blob_insert ON blobs");
        const retry = await postgresPersistContentAddressedBlob({
          ...args,
          connectorInstanceId: "cin_blob_prebind_survivor",
        });
        assert.equal(retry.blob_id, original.blob_id);
        assert.equal(retry.binding_inserted, true);
        const restored = await postgresQuery<{ data: Buffer }>("SELECT data FROM blobs WHERE blob_id = $1", [
          original.blob_id,
        ]);
        assert.ok(
          restored.rows[0]?.data.equals(args.data),
          "the advertised retry restores the exact payload, so the 409 is actionable"
        );
      } finally {
        await cleanup.query("ROLLBACK").catch(() => undefined);
        await gate.query("SELECT pg_advisory_unlock($1, 1)", [LOCK_KEY]).catch(() => undefined);
        await publication?.catch(() => undefined);
        await gate.end().catch(() => undefined);
        await cleanup.end().catch(() => undefined);
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});

test("blob publication reports a retryable conflict when reclamation wins its FK lock", {
  skip: !POSTGRES_URL,
}, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_blob_publish_conflict_${Date.now().toString(36)}`,
    },
    async (url) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const cleanup = new pg.Client({ connectionString: url });
      let publication: ReturnType<typeof postgresPersistContentAddressedBlob> | undefined;
      try {
        await cleanup.connect();
        const args = {
          connectorId: "https://registry.pdpp.test/connectors/blob_publication_conflict",
          connectorInstanceId: "cin_blob_publication_doomed",
          data: Buffer.from("shared bytes for concurrent reclamation"),
          mimeType: "application/octet-stream",
          recordKey: "attachment-1",
          stream: "attachments",
        };
        const original = await postgresPersistContentAddressedBlob(args);
        await cleanup.query("BEGIN");
        const pid = await cleanup.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        const holderPid = pid.rows[0]?.pid;
        if (holderPid === undefined) {
          throw new Error("the FK-lock holder did not expose its backend pid");
        }
        await cleanup.query("SELECT blob_id FROM blobs WHERE blob_id = $1 FOR UPDATE", [original.blob_id]);
        const observer = new pg.Client({ connectionString: url });
        await observer.connect();
        const previousLockWait = process.env.PDPP_INGEST_LOCK_WAIT_MS;
        process.env.PDPP_INGEST_LOCK_WAIT_MS = "15000";
        let publicationSettled = false;
        let blocked: LockActivity | undefined;
        let lastObserved: LockActivity[] = [];
        try {
          publication = postgresPersistContentAddressedBlob({
            ...args,
            connectorInstanceId: "cin_blob_publication_survivor",
          });
          publication.then(
            () => { publicationSettled = true; },
            () => { publicationSettled = true; }
          );
          ({ blocked, lastObserved } = await waitForBlockingStatement(
            observer,
            holderPid,
            "%INSERT INTO blob_bindings%",
            () => publicationSettled,
            "transactionid"
          ));
        } finally {
          if (previousLockWait === undefined) {
            delete process.env.PDPP_INGEST_LOCK_WAIT_MS;
          } else {
            process.env.PDPP_INGEST_LOCK_WAIT_MS = previousLockWait;
          }
          await observer.end();
        }
        assert.ok(
          blocked,
          `publication must wait on the reclaimed blob's FK lock; last activity: ${JSON.stringify(lastObserved)}`
        );
        await cleanup.query("DELETE FROM blob_bindings WHERE blob_id = $1", [original.blob_id]);
        await cleanup.query("DELETE FROM blobs WHERE blob_id = $1", [original.blob_id]);
        await cleanup.query("COMMIT");
        await assert.rejects(publication, {
          code: "blob_publication_conflict",
          message: "Blob was reclaimed during publication; retry the upload.",
          statusCode: 409,
        });
        const retry = await postgresPersistContentAddressedBlob({
          ...args,
          connectorInstanceId: "cin_blob_publication_survivor",
        });
        assert.equal(retry.blob_id, original.blob_id);
        assert.equal(retry.binding_inserted, true);
      } finally {
        await cleanup.query("ROLLBACK").catch(() => undefined);
        await publication?.catch(() => undefined);
        await cleanup.end();
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});
