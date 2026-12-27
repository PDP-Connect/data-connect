// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";

// biome-ignore lint/correctness/noUnresolvedImports: the test runner resolves this runtime fixture import outside Biome static resolution.
import pg from "pg";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { POSTGRES_SEMANTIC_CANDIDATE_WINDOW_SQL, postgresSemanticScopedSql, postgresSemanticSearch } from "../server/postgres-search.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  isPostgresSemanticInstanceHnswUsable,
  postgresQuery,
  runPostgresSemanticHnswMaintenance,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import { loopbackPort } from "./helpers/loopback-port.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const RE_HNSW_FAILURE = /semantic_search_blob|relation|does not exist/i;
const RE_HNSW_TIMEOUT = /statement timeout|canceling statement|attempt deadline exceeded/i;
const RE_BOOTSTRAP_TIMEOUT = /Timed out waiting for PostgreSQL bootstrap serialization lock/;
const RE_INCOMPATIBLE_SCHEMA = /foreign key constraint.*cannot be implemented|incompatible/i;
let databaseCounter = 0;

function databaseName(prefix: string): string {
  databaseCounter += 1;
  return `pdpp_hnsw_postlisten_${prefix}_${process.pid}_${databaseCounter}`;
}

async function withTempDatabase(
  fn: (url: string) => Promise<void>,
  assertSafeToDrop: () => void = () => {}
): Promise<void> {
  if (!POSTGRES_URL) {
    throw new Error("withTempDatabase requires PDPP_TEST_POSTGRES_URL");
  }
  await withTemporaryPostgresDatabase(
    {
      assertSafeToDrop,
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: databaseName("test"),
    },
    fn
  );
}

interface HnswChildMessage {
  type: string;
  [key: string]: unknown;
}

interface HnswChild {
  process: ChildProcess;
  waitFor: (types: readonly string[], timeoutMs: number) => Promise<HnswChildMessage>;
  send: (type: "probe" | "start" | "stop") => void;
  exit: Promise<[number | null, NodeJS.Signals | null]>;
}

function startHnswChild(url: string, mode: "normal" | "reject" | "late", asPort: number, rsPort: number): HnswChild {
  const childPath = fileURLToPath(new URL("./helpers/postgres-hnsw-postlisten-child.ts", import.meta.url));
  const referenceRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const child = spawn(process.execPath, ["--import", "tsx", childPath], {
    cwd: referenceRoot,
    env: {
      ...process.env,
      PDPP_HNSW_CHILD_AS_PORT: String(asPort),
      PDPP_HNSW_CHILD_DATABASE_URL: url,
      PDPP_HNSW_CHILD_MODE: mode,
      PDPP_HNSW_CHILD_RS_PORT: String(rsPort),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const output = createInterface({ input: child.stdout as NodeJS.ReadableStream });
  const queued: HnswChildMessage[] = [];
  const waiters: Array<{
    types: readonly string[];
    resolve: (message: HnswChildMessage) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-2000);
  });
  output.on("line", (line) => {
    let message: HnswChildMessage;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || typeof (parsed as { type?: unknown }).type !== "string") {
        return;
      }
      message = parsed as HnswChildMessage;
    } catch {
      return;
    }
    const index = waiters.findIndex((waiter) => waiter.types.includes(message.type));
    const waiter = index === -1 ? undefined : waiters.splice(index, 1)[0];
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      queued.push(message);
    }
  });
  const exit = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  child.on("error", (error) => {
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  });
  child.on("close", (code, signal) => {
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`HNSW startup child exited before ${waiter.types.join("/")} (code=${code}, signal=${signal}; ${stderr})`));
    }
  });
  return {
    process: child,
    exit,
    send(type) {
      child.stdin?.write(`${JSON.stringify({ type })}\n`);
    },
    waitFor(types, timeoutMs) {
      const queuedIndex = queued.findIndex((message) => types.includes(message.type));
      if (queuedIndex !== -1) return Promise.resolve(queued.splice(queuedIndex, 1)[0] as HnswChildMessage);
      return new Promise((resolve, reject) => {
        const waiter = {
          types,
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index !== -1) waiters.splice(index, 1);
            reject(new Error(`timed out waiting for HNSW startup child ${types.join("/")} after ${timeoutMs}ms`));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    },
  };
}

async function portIsListening(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const probe = createConnection({ host: "127.0.0.1", port });
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => {
      probe.destroy();
      resolve(false);
    });
  });
}

// Exception: child exit is an OS event, so this deadline catches a process that ignores both shutdown signals.
function childExitWithin(child: HnswChild, timeoutMs: number): Promise<[number | null, NodeJS.Signals | null] | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    void child.exit.then(
      (exit) => {
        clearTimeout(timer);
        resolve(exit);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function stopHnswChild(child: HnswChild, force = false): Promise<{ closed: boolean; code: number | null; signal: NodeJS.Signals | null }> {
  child.send("stop");
  let closed = false;
  let exited: [number | null, NodeJS.Signals | null] | undefined;
  if (!force) {
    try {
      await child.waitFor(["closed"], 5000);
      closed = true;
      exited = await childExitWithin(child, 5000);
    } catch {
      // A stuck startup cannot retain the temporary database: the isolated child is killed below.
    }
  }
  if (!exited) {
    if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill("SIGKILL");
    exited = await childExitWithin(child, 5000);
  }
  if (!exited) throw new Error("HNSW startup child did not exit after SIGKILL; refusing temporary database teardown");
  const [code, signal] = exited;
  return { closed, code, signal };
}

async function closeStartedServer(server: Awaited<ReturnType<typeof startServer>>): Promise<void> {
  await Promise.allSettled(
    [server.asServer, server.rsServer].map((httpServer) =>
      new Promise<void>((resolve, reject) => {
        if (!httpServer.listening) return resolve();
        httpServer.close((error) => (error ? reject(error) : resolve()));
        httpServer.closeAllConnections?.();
      })
    )
  );
  closeDb();
  await closePostgresStorage();
}

if (POSTGRES_URL) {
  test("Postgres listeners stay ready during HNSW maintenance and startup cleanup is bounded", async () => {
    const childrenExited = { late: true, normal: true, reject: true };
    await withTempDatabase(async (url) => {
      const [asPort, rsPort] = [await loopbackPort(), await loopbackPort()];
      const normalChild = startHnswChild(url, "normal", asPort as number, rsPort as number);
      childrenExited.normal = false;
      let forceKill = false;
      try {
        const outcome = await normalChild.waitFor(["started", "rejected"], 30_000);
        if (outcome.type === "rejected") {
          forceKill = true;
          throw new Error(`PostgreSQL startServer() rejected in child (${String(outcome.name)})`);
        }
        assert.equal(outcome.builderStarted, true, "the optional builder is scheduled during post-listen startup");
        assert.equal(outcome.asPort, asPort);
        assert.equal(outcome.rsPort, rsPort);
        assert.equal(outcome.asStatus, 200, "AS is ready before HNSW maintenance completes");
        assert.equal(outcome.rsStatus, 200, "RS is ready before HNSW maintenance completes");
      } finally {
        const stopped = await stopHnswChild(normalChild, forceKill);
        childrenExited.normal = true;
        assert.equal(stopped.closed, !forceKill, "the child closes the server before it exits when startup succeeds");
        assert.equal(await portIsListening(asPort as number), false, "AS listener is closed before database teardown");
        assert.equal(await portIsListening(rsPort as number), false, "RS listener is closed before database teardown");
        if (!forceKill) {
          assert.equal(stopped.code, 0);
          assert.equal(stopped.signal, null);
        }
      }

      const rejectAsPort = await loopbackPort();
      const rejectChild = startHnswChild(url, "reject", rejectAsPort as number, 0);
      childrenExited.reject = false;
      try {
        const rejected = await rejectChild.waitFor(["rejected"], 30_000);
        // The failed start's own receipt names the listeners it closed: the AS had bound this port before the invalid RS
        // port rejected the start, and the start closed it before it rejected. Then the port is observed closed.
        const closed = (rejected.closed ?? {}) as { as?: unknown; rs?: unknown };
        assert.equal(closed.as, rejectAsPort, "the AS bound this port before the invalid RS port rejected startup");
        assert.equal(closed.rs, undefined, "the RS never bound");
        assert.equal(await portIsListening(rejectAsPort as number), false, "the failed start closed the AS listener before it rejected");
      } finally {
        const stopped = await stopHnswChild(rejectChild, true);
        childrenExited.reject = true;
        assert.equal(stopped.signal, "SIGKILL");
        assert.equal(await portIsListening(rejectAsPort as number), false, "the rejected startup's AS listener is gone");
      }

      const [lateAsPort, lateRsPort] = [await loopbackPort(), await loopbackPort()];
      assert.ok(lateAsPort !== undefined, "a free AS port was allocated");
      assert.ok(lateRsPort !== undefined, "a free RS port was allocated");
      const lateChild = startHnswChild(url, "late", lateAsPort, lateRsPort);
      childrenExited.late = false;
      try {
        await lateChild.waitFor(["waiting"], 5000);
        lateChild.send("probe");
        const initialState = await lateChild.waitFor(["probe"], 5000);
        assert.equal(initialState.startRequested, false, "late startup waits for the explicit start message");
        lateChild.send("stop");
        lateChild.send("start");
        const late = await lateChild.waitFor(["late-started"], 30_000);
        assert.equal(late.asPort, lateAsPort);
        assert.equal(late.rsPort, lateRsPort);
        await lateChild.waitFor(["closed"], 5000);
        const exited = await childExitWithin(lateChild, 5000);
        assert.ok(exited, "late server closes and child exits within the cleanup bound");
        childrenExited.late = true;
        assert.equal(exited[0], 0);
        assert.equal(exited[1], null);
        assert.equal(await portIsListening(lateAsPort), false);
        assert.equal(await portIsListening(lateRsPort), false);
      } finally {
        if (!childrenExited.late) {
          const stopped = await stopHnswChild(lateChild, true);
          childrenExited.late = true;
          assert.ok(stopped.code !== null || stopped.signal !== null);
        }
      }
    }, () => assert.deepEqual(childrenExited, { late: true, normal: true, reject: true }, "all startup children exit before the temporary database is dropped"));
  });

  test("an optional post-listen builder rejection does not unbind either listener", async () => {
    await withTempDatabase(async (url) => {
      let failBuilder!: (error: Error) => void;
      const builder = new Promise<void>((_resolve, reject) => { failBuilder = reject; });
      let starts = 0;
      const server = await startServer({
        asPort: 0,
        autoEnrollEligibleSchedules: false,
        databaseUrl: url,
        postgresSemanticHnswMaintenanceImpl: () => { starts += 1; return builder; },
        reconcilePolyfillManifests: false,
        rsPort: 0,
        storageBackend: "postgres",
      });
      const maintenance = Promise.allSettled([server.postgresSemanticHnswMaintenanceDone]);
      try {
        assert.equal(starts, 1);
        failBuilder(new Error("synthetic optional maintenance failure"));
        await maintenance;
        const [asResponse, rsResponse] = await Promise.all([
          fetch(`http://127.0.0.1:${server.asPort}/.well-known/oauth-authorization-server`),
          fetch(`http://127.0.0.1:${server.rsPort}/.well-known/oauth-protected-resource`),
        ]);
        assert.equal(asResponse.status, 200);
        assert.equal(rsResponse.status, 200);
      } finally {
        failBuilder(new Error("synthetic fixture shutdown"));
        await maintenance;
        await Promise.allSettled([
          server.manifestReconciliationDone,
          server.startupBackfillDone,
          server.startupRunHistoryBackfillDone,
          server.startupSummaryEvidenceSweepDone,
        ]);
        await closeStartedServer(server);
      }
    });
  });

  test("the durable HNSW builder is single-owner, restart-safe, and idempotent", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const admin = new pg.Pool({ connectionString: url });
      const holder = await admin.connect();
      try {
        await holder.query("SELECT pg_advisory_lock($1, $2)", [482_571, 152]);
        const ownerLogs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => ownerLogs.push(line) });
        assert.ok(ownerLogs.some((line) => line.includes("already owned by another process")));
      } finally {
        await holder.query("SELECT pg_advisory_unlock($1, $2)", [482_571, 152]).catch(() => undefined);
        holder.release();
        await admin.end();
      }
      await Promise.all([runPostgresSemanticHnswMaintenance(), runPostgresSemanticHnswMaintenance()]);
      const first = await postgresQuery<{ oid: string }>(
        `SELECT idx.oid::text AS oid
           FROM pg_class idx
           JOIN pg_namespace ns ON ns.oid = idx.relnamespace
          WHERE ns.nspname = current_schema()
            AND idx.relname = 'idx_pg_semantic_search_embedding_hnsw'`
      );
      assert.equal(first.rowCount, 0, "concurrent maintenance never builds a global index on a fresh database");

      await postgresQuery(
        "UPDATE semantic_hnsw_index_build SET state = 'running', completed_at = NULL, last_error = NULL WHERE build_key = 'semantic_hnsw'"
      );
      await postgresQuery("DROP INDEX IF EXISTS idx_pg_semantic_search_embedding_hnsw");
      await postgresQuery("CREATE INDEX idx_pg_semantic_search_embedding_hnsw ON semantic_search_blob(record_key)");
      const logs: string[] = [];
      await runPostgresSemanticHnswMaintenance({ log: (line) => logs.push(line) });
      const retry = await postgresQuery<{ state: string; last_error: string | null }>(
        "SELECT state, last_error FROM semantic_hnsw_index_build WHERE build_key = 'semantic_hnsw'"
      );
      assert.equal(retry.rows[0]?.state, "ready", "a stale running row retries after a crash/restart");
      assert.equal(retry.rows[0]?.last_error, null);
      assert.ok(logs.some((line) => line.includes("HNSW builder completed")));

      const second = await postgresQuery<{ oid: string }>(
        `SELECT idx.oid::text AS oid
           FROM pg_class idx
           JOIN pg_namespace ns ON ns.oid = idx.relnamespace
          WHERE ns.nspname = current_schema()
            AND idx.relname = 'idx_pg_semantic_search_embedding_hnsw'`
      );
      assert.equal(second.rowCount, 0, "retry removed the obsolete global index");
      await runPostgresSemanticHnswMaintenance();
      const third = await postgresQuery<{ oid: string }>(
        `SELECT idx.oid::text AS oid
           FROM pg_class idx
           JOIN pg_namespace ns ON ns.oid = idx.relnamespace
          WHERE ns.nspname = current_schema()
            AND idx.relname = 'idx_pg_semantic_search_embedding_hnsw'`
      );
      assert.equal(third.rowCount, 0, "restart does not recreate the global index");
    });
  });

  // A same-name index that is `indisvalid`/`indisready` and really is an HNSW
  // index can still accelerate nothing: the wrong dimension, operator class,
  // or partial predicate all leave the production query unindexed while the
  // catalog looks healthy. Each case below is a *valid* index, so a repair
  // check that only tests validity plus the substring "hnsw" accepts it and
  // reports a build that never happened.
  const WRONG_GLOBAL_DEFINITIONS = [
    {
      label: "wrong dimension",
      sql: `CREATE INDEX idx_pg_semantic_search_embedding_hnsw ON semantic_search_blob
              USING hnsw ((embedding::vector(3)) vector_cosine_ops)
              WHERE (vector_dims(embedding) = 3)`,
    },
    {
      label: "wrong operator class",
      sql: `CREATE INDEX idx_pg_semantic_search_embedding_hnsw ON semantic_search_blob
              USING hnsw ((embedding::vector(384)) vector_l2_ops)
              WHERE (vector_dims(embedding) = 384)`,
    },
    {
      label: "missing partial predicate",
      sql: `CREATE INDEX idx_pg_semantic_search_embedding_hnsw ON semantic_search_blob
              USING hnsw ((embedding::vector(384)) vector_cosine_ops)`,
    },
    {
      label: "wrong partial predicate",
      sql: `CREATE INDEX idx_pg_semantic_search_embedding_hnsw ON semantic_search_blob
              USING hnsw ((embedding::vector(384)) vector_cosine_ops)
              WHERE (vector_dims(embedding) = 384 AND record_key <> '')`,
    },
  ];

  for (const wrong of WRONG_GLOBAL_DEFINITIONS) {
    test(`a legacy global HNSW index is retired rather than rebuilt (${wrong.label})`, async () => {
      await withTempDatabase(async (url) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl: url });
        await postgresQuery("DROP INDEX IF EXISTS idx_pg_semantic_search_embedding_hnsw");
        await postgresQuery(wrong.sql);
        const planted = await postgresQuery<{ valid: boolean; definition: string }>(
          `SELECT ix.indisvalid AS valid, pg_get_indexdef(idx.oid) AS definition
             FROM pg_class idx
             JOIN pg_namespace ns ON ns.oid = idx.relnamespace
             JOIN pg_index ix ON ix.indexrelid = idx.oid
            WHERE ns.nspname = current_schema()
              AND idx.relname = 'idx_pg_semantic_search_embedding_hnsw'`
        );
        // Guard the test's own premise: the planted index must be the hard
        // case (valid, and genuinely HNSW), not an easy invalid/non-HNSW one.
        assert.equal(planted.rows[0]?.valid, true, "the planted wrong index is valid");
        assert.ok(planted.rows[0]?.definition.includes("hnsw"), "the planted wrong index is genuinely an HNSW index");

        const logs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => logs.push(line) });

        const retired = await postgresQuery("SELECT to_regclass('idx_pg_semantic_search_embedding_hnsw') AS name");
        assert.equal(retired.rows[0]?.name, null, "no legacy global index remains once coverage is established");
        assert.ok(logs.some((line) => line.includes("retired the global index")));
        const state = await postgresQuery<{ state: string }>(
          "SELECT state FROM semantic_hnsw_index_build WHERE build_key = 'semantic_hnsw'"
        );
        assert.equal(state.rows[0]?.state, "ready", "the durable state reports a verified retirement");
      });
    });
  }

  test("a tuned global HNSW index stays if retention hints miss an eligible vector connection", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const minimum = process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
      process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = "1";
      try {
        const vector = JSON.stringify(Array.from({ length: 384 }, (_, n) => (n % 7) / 7));
        await postgresQuery(
          `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          ["vector-only", "cin_vector_only", '["messages","body"]', "row", vector]
        );
        // Deliberately no retained_size_stream estimate for this fixture, so
        // only the retirer's exact inventory sees this connection. Block the
        // partial's name with an unrelated index so the retire-step build
        // cannot succeed and the tuned global index must stay.
        const partialName = await postgresQuery<{ idx: string }>(
          "SELECT 'idx_pg_semantic_hnsw_hot_' || left(md5($1), 16) AS idx",
          ["cin_vector_only"]
        );
        await postgresQuery("CREATE TABLE hnsw_partial_name_blocker (n integer)");
        await postgresQuery(`CREATE INDEX ${partialName.rows[0]?.idx} ON hnsw_partial_name_blocker (n)`);
        await postgresQuery(
          `CREATE INDEX idx_pg_semantic_search_embedding_hnsw ON semantic_search_blob
             USING hnsw ((embedding::vector(384)) vector_cosine_ops) WITH (m = 32)
             WHERE (vector_dims(embedding) = 384)`
        );
        const read = () => postgresQuery<{ oid: string; definition: string }>(
          `SELECT idx.oid::text AS oid, pg_get_indexdef(idx.oid) AS definition
             FROM pg_class idx JOIN pg_namespace ns ON ns.oid = idx.relnamespace
            WHERE ns.nspname = current_schema() AND idx.relname = 'idx_pg_semantic_search_embedding_hnsw'`
        );
        const before = await read();
        const logs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => logs.push(line) });
        const after = await read();
        assert.equal(after.rows[0]?.oid, before.rows[0]?.oid, "missing vector coverage preserves the original index");
        assert.ok(after.rows[0]?.definition.includes("m='32'"));
        const state = await postgresQuery("SELECT state, last_error FROM semantic_hnsw_index_build WHERE build_key = 'semantic_hnsw'");
        assert.equal(state.rows[0]?.state, "failed");
        assert.match(String(state.rows[0]?.last_error), /lacks a verified partial/);
        assert.ok(
          String(state.rows[0]?.last_error).includes("cin_vector_only"),
          "the kept-global error names the connection still missing a partial"
        );
        assert.ok(
          logs.some((line) => line.includes("kept global index") && line.includes("cin_vector_only")),
          "the kept-global log names the connection still missing a partial"
        );
      } finally {
        if (minimum === undefined) delete process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
        else process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = minimum;
      }
    });
  });

  // The measured dead end: a connection with plenty of 384-dim vectors whose
  // retained_size_stream record_count is 0 for every stream. The candidate
  // loop's estimate skips it, so only the retirer's exact inventory sees it;
  // the retire step must build its partial itself and then drop the global.
  test("the retire step builds a partial for a connection whose retained size is zero, then drops the global index", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const minimum = process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
      process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = "2";
      try {
        const instance = "cin_zero_retained_size";
        const vector = JSON.stringify(Array.from({ length: 384 }, (_, n) => (n % 7) / 7));
        await postgresQuery(
          `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding)
           SELECT $1, $2, $3, n::text, $4::vector FROM generate_series(1, 2) n`,
          ["zero-size", instance, '["messages","body"]', vector]
        );
        await postgresQuery(
          `INSERT INTO retained_size_stream (connector_instance_id, connector_id, stream, record_count, dirty)
           VALUES ($1, $2, 'messages', 0, 0), ($1, $2, 'files', 0, 0)`,
          [instance, "zero-size"]
        );
        await postgresQuery(
          `CREATE INDEX idx_pg_semantic_search_embedding_hnsw ON semantic_search_blob
             USING hnsw ((embedding::vector(384)) vector_cosine_ops)
             WHERE (vector_dims(embedding) = 384)`
        );

        const logs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => logs.push(line) });

        assert.equal(await isPostgresSemanticInstanceHnswUsable(instance), true, "the retire step built the missing partial");
        const retired = await postgresQuery("SELECT to_regclass('idx_pg_semantic_search_embedding_hnsw') AS name");
        assert.equal(retired.rows[0]?.name, null, "the global index is dropped once the partial verifies");
        assert.ok(
          logs.some((line) => line.includes("building missing per-connection indexes") && line.includes(instance)),
          "the log names the connection whose partial the retire step built"
        );
        assert.ok(logs.some((line) => line.includes("retired the global index")));
        const state = await postgresQuery<{ state: string; last_error: string | null }>(
          "SELECT state, last_error FROM semantic_hnsw_index_build WHERE build_key = 'semantic_hnsw'"
        );
        assert.equal(state.rows[0]?.state, "ready");
        assert.equal(state.rows[0]?.last_error, null);
      } finally {
        if (minimum === undefined) delete process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
        else process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = minimum;
      }
    });
  });

  test("optional HNSW failure is durable and observable while required bootstrap remains fail-closed", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await postgresQuery("DROP TABLE semantic_search_blob CASCADE");
      const logs: string[] = [];
      await runPostgresSemanticHnswMaintenance({ log: (line) => logs.push(line) });
      const failure = await postgresQuery<{ state: string; last_error: string | null }>(
        "SELECT state, last_error FROM semantic_hnsw_index_build WHERE build_key = 'semantic_hnsw'"
      );
      assert.equal(failure.rows[0]?.state, "failed");
      assert.match(failure.rows[0]?.last_error ?? "", RE_HNSW_FAILURE);
      assert.ok(logs.some((line) => line.includes("HNSW builder failed (retryable)")));
    });
  });

  test("repeated optional failures keep one failed receipt and the primary pool usable", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await postgresQuery("DROP TABLE semantic_search_blob CASCADE");
      await runPostgresSemanticHnswMaintenance();
      await runPostgresSemanticHnswMaintenance();
      const failures = await postgresQuery<{ state: string; last_error: string | null }>(
        "SELECT state, last_error FROM semantic_hnsw_index_build WHERE build_key = 'semantic_hnsw'"
      );
      assert.equal(failures.rowCount, 1);
      assert.equal(failures.rows[0]?.state, "failed");
      assert.match(failures.rows[0]?.last_error ?? "", RE_HNSW_FAILURE);
      const live = await postgresQuery<{ value: number }>("SELECT 1 AS value");
      assert.equal(live.rows[0]?.value, 1);
    });
  });

  test("a blocked HNSW build is canceled at the attempt deadline", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const admin = new pg.Pool({ connectionString: url });
      const holder = await admin.connect();
      await postgresQuery(
        `INSERT INTO retained_size_stream (connector_instance_id, connector_id, stream, record_count, dirty)
         VALUES ('cin_timeout_fixture', 'timeout-fixture', 'messages', 1000000, 0)`
      );
      const previousTimeout = process.env.PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS;
      // Exception: this PostgreSQL case verifies that the server cancels a genuinely blocked statement at its deadline.
      process.env.PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS = "100";
      try {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE semantic_search_blob IN ACCESS EXCLUSIVE MODE");
        const startedAt = Date.now();
        await runPostgresSemanticHnswMaintenance();
        assert.ok(Date.now() - startedAt < 5000, "a blocked optional build does not run past its deadline");
        const failure = await postgresQuery<{ state: string; last_error: string | null }>(
          "SELECT state, last_error FROM semantic_hnsw_index_build WHERE build_key = 'semantic_hnsw'"
        );
        assert.equal(failure.rows[0]?.state, "failed");
        assert.match(failure.rows[0]?.last_error ?? "", RE_HNSW_TIMEOUT);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
        await admin.end();
        if (previousTimeout === undefined) {
          delete process.env.PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS;
        } else {
          process.env.PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS = previousTimeout;
        }
      }
    });
  });

  test("required PostgreSQL bootstrap errors reject instead of claiming readiness", async () => {
    await withTempDatabase(async (url) => {
      const admin = new pg.Pool({ connectionString: url });
      const holder = await admin.connect();
      try {
        await holder.query("SELECT pg_advisory_lock($1, $2)", [482_571, 150]);
        await assert.rejects(
          initPostgresStorage({ backend: "postgres", databaseUrl: url }, { bootstrapLockTimeoutMs: 1 }),
          RE_BOOTSTRAP_TIMEOUT
        );
      } finally {
        await holder.query("SELECT pg_advisory_unlock($1, $2)", [482_571, 150]).catch(() => undefined);
        holder.release();
        await admin.end();
      }
    });
  });

  test("required PostgreSQL schema migrations fail closed on an incompatible existing table", async () => {
    await withTempDatabase(async (url) => {
      const admin = new pg.Pool({ connectionString: url });
      try {
        await admin.query("CREATE TABLE connectors (connector_id INTEGER PRIMARY KEY)");
      } finally {
        await admin.end();
      }
      await assert.rejects(initPostgresStorage({ backend: "postgres", databaseUrl: url }), RE_INCOMPATIBLE_SCHEMA);
    });
  });

  // A hot-source index is per-connection: its whole value is the partial
  // predicate pinning it to ONE connector_instance_id. An index built for a
  // different connection is valid, is genuinely HNSW, and carries the right
  // dimension and operator class — so every check except the identity
  // comparison accepts it, while the queries it is supposed to accelerate scan
  // unindexed. This is the "wrong hot-source identity" case the R1 review asked
  // for and the R2 review recorded as still untested (P2-1).
  test("a hot-source HNSW index built for the wrong connector identity is dropped and rebuilt", async () => {
    await withTempDatabase(async (url) => {
      // Make one connection "hot" without seeding 10k rows.
      const previousMinRows = process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
      process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = "1";
      try {
        await initPostgresStorage({ backend: "postgres", databaseUrl: url });

        const HOT_CONNECTOR = "hotconn";
        const HOT_INSTANCE = "cin_hot0001";
        const OTHER_INSTANCE = "cin_other999";
        const embedding = JSON.stringify(Array.from({ length: 384 }, (_, i) => (i % 7) / 7));

        // After the pgvector migration `embedding` is a `vector`, not JSONB.
        await postgresQuery(
          `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [HOT_CONNECTOR, HOT_INSTANCE, '["messages","body"]', "rec_hot_1", embedding]
        );
        await postgresQuery(
          `INSERT INTO retained_size_stream (connector_instance_id, connector_id, stream, record_count, dirty)
           VALUES ($1, $2, $3, $4, 0)`,
          [HOT_INSTANCE, HOT_CONNECTOR, "messages", 1]
        );

        // Learn the exact index name from a clean maintenance pass rather than
        // reimplementing semanticHotHnswIndexName's slug/truncation rules here;
        // a hand-derived name that silently missed would make this test pass
        // vacuously against no index at all.
        await runPostgresSemanticHnswMaintenance();
        const created = await postgresQuery<{ name: string }>(
          `SELECT idx.relname AS name
             FROM pg_class idx
             JOIN pg_namespace ns ON ns.oid = idx.relnamespace
            WHERE ns.nspname = current_schema()
              AND idx.relname LIKE 'idx_pg_semantic_hnsw_hot_%'`
        );
        assert.equal(created.rowCount, 1, "the hot path built exactly one index for the hot connection");
        const indexName = created.rows[0]?.name ?? "";

        // Replace it with an index that is correct in every respect EXCEPT the
        // identity it is pinned to.
        await postgresQuery(`DROP INDEX ${indexName}`);
        await postgresQuery(
          `CREATE INDEX ${indexName} ON semantic_search_blob
             USING hnsw ((embedding::vector(384)) vector_cosine_ops)
             WHERE connector_instance_id = '${OTHER_INSTANCE}'
               AND vector_dims(embedding) = 384`
        );

        const planted = await postgresQuery<{ valid: boolean; definition: string }>(
          `SELECT ix.indisvalid AS valid, pg_get_indexdef(idx.oid) AS definition
             FROM pg_class idx
             JOIN pg_namespace ns ON ns.oid = idx.relnamespace
             JOIN pg_index ix ON ix.indexrelid = idx.oid
            WHERE ns.nspname = current_schema()
              AND idx.relname = $1`,
          [indexName]
        );
        // Guard the test's own premise: this must be the hard case — a valid,
        // genuinely-HNSW, correctly-dimensioned index that is wrong ONLY in
        // whose rows it covers.
        assert.equal(planted.rows[0]?.valid, true, "the planted wrong-identity index is valid");
        const plantedDefinition = planted.rows[0]?.definition ?? "";
        assert.ok(plantedDefinition.includes("hnsw"), `planted index is genuinely HNSW: ${plantedDefinition}`);
        assert.ok(plantedDefinition.includes("vector(384)"), `planted index is 384-dimensional: ${plantedDefinition}`);
        assert.ok(
          plantedDefinition.includes("vector_cosine_ops"),
          `planted index uses cosine ops: ${plantedDefinition}`
        );
        assert.ok(
          plantedDefinition.includes(OTHER_INSTANCE),
          `planted index is pinned to the WRONG connection: ${plantedDefinition}`
        );

        const logs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => logs.push(line) });

        // THE DISCRIMINATING ORACLE. The rebuild's CREATE INDEX derives its
        // predicate straight from `row.connector_instance_id`, independently of
        // `semanticHotHnswPredicate` — so asserting only that the final index
        // looks right passes even when the identity comparison is removed
        // entirely (verified: that mutant survives a rebuilt-shape-only
        // assertion). What a broken identity check actually changes is whether
        // the wrong index is RECOGNISED as unusable, so assert on the drop
        // decision and its stated reason.
        assert.ok(
          logs.some((line) => line.includes("dropping unusable hot-source index") && line.includes(indexName)),
          `the wrong-identity index was recognised as unusable and dropped: ${logs.join(" | ")}`
        );
        assert.ok(
          logs.some((line) => line.includes(OTHER_INSTANCE) || line.includes("predicate")),
          `the drop names the predicate mismatch as the reason, not something else: ${logs.join(" | ")}`
        );

        const repaired = await postgresQuery<{ definition: string }>(
          `SELECT pg_get_indexdef(idx.oid) AS definition
             FROM pg_class idx
             JOIN pg_namespace ns ON ns.oid = idx.relnamespace
            WHERE ns.nspname = current_schema()
              AND idx.relname = $1`,
          [indexName]
        );
        assert.equal(repaired.rowCount, 1, "exactly one hot-source index remains after repair");
        const definition = repaired.rows[0]?.definition ?? "";
        assert.ok(definition.includes(HOT_INSTANCE), `repaired index is pinned to the hot connection: ${definition}`);
        assert.ok(
          !definition.includes(OTHER_INSTANCE),
          `the wrong-identity predicate is gone, not merely appended to: ${definition}`
        );
        assert.ok(definition.includes("vector(384)"), `repaired index is 384-dimensional: ${definition}`);
        assert.ok(definition.includes("vector_cosine_ops"), `repaired index uses cosine ops: ${definition}`);

        // A later pass over the now-correct index must be a no-op. This is the
        // half a removed identity comparison actually breaks: with the
        // comparison gone, the expected predicate no longer matches the
        // correctly-rebuilt index either, so maintenance drops and rebuilds it
        // on every startup instead of leaving it alone.
        const secondPassLogs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => secondPassLogs.push(line) });
        assert.ok(
          !secondPassLogs.some((line) => line.includes("dropping unusable hot-source index")),
          `a correct hot-source index is left alone on the next pass: ${secondPassLogs.join(" | ")}`
        );
      } finally {
        if (previousMinRows === undefined) {
          delete process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
        } else {
          process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = previousMinRows;
        }
      }
    });
  });
  test("a verified per-connection HNSW partial works without the global index", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const index = "idx_pg_semantic_hnsw_hot_partial_plan_fixture";
      const instance = "cin_hnsw_partial_plan";
      const vector = JSON.stringify(Array.from({ length: 384 }, (_, n) => (n % 7) / 7));
      const global = await postgresQuery("SELECT to_regclass('idx_pg_semantic_search_embedding_hnsw') AS name");
      assert.equal(global.rows[0]?.name, null, "the test must not be accelerated by the global index");
      assert.equal(await isPostgresSemanticInstanceHnswUsable(instance), false);
      await postgresQuery(
        `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding)
         VALUES ($1, $2, $3, $4, $5::vector)`,
        ["hnsw-test", instance, '["messages","body"]', "nearest", vector]
      );
      // The predicate and index identifier are fixed synthetic fixture strings.
      await postgresQuery(`CREATE INDEX ${index} ON semantic_search_blob
        USING hnsw ((embedding::vector(384)) vector_cosine_ops)
        WHERE connector_instance_id = 'cin_hnsw_partial_plan' AND vector_dims(embedding) = 384`);
      assert.equal(await isPostgresSemanticInstanceHnswUsable(instance), true);
      assert.equal(await isPostgresSemanticInstanceHnswUsable("cin_hnsw_other"), false);
      await withPostgresTransaction(async (client) => {
        // This tiny fixture proves index eligibility, not the planner's cost decision on a production table.
        await client.query("SET LOCAL enable_seqscan = off");
        await client.query("SET LOCAL enable_sort = off");
        await client.query("SET LOCAL plan_cache_mode = force_custom_plan");
        const explain = await client.query(
          `EXPLAIN (COSTS OFF) ${POSTGRES_SEMANTIC_CANDIDATE_WINDOW_SQL}`,
          [instance, ['["messages","body"]'], vector, 8, 4]
        );
        assert.ok(explain.rows.some((row) => String(row["QUERY PLAN"]).includes(index)));
      });
    });
  });
  test("an index of an earlier version answers until a denser one replaces it", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const min = process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
      process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = "2";
      const instance = "cin_thin_index";
      const vector = JSON.stringify(Array.from({ length: 384 }, (_, n) => (n % 7) / 7));
      const indexes = async () =>
        (
          await postgresQuery<{ name: string; options: string[] | null }>(
            `SELECT relname AS name, reloptions AS options FROM pg_class
              WHERE relnamespace = current_schema()::regnamespace AND relname LIKE 'idx_pg_semantic_hnsw_hot_%' ORDER BY relname`
          )
        ).rows;
      const maintain = async () => {
        const logs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => logs.push(line) });
        return logs;
      };
      const position = (logs: string[], text: string) => logs.findIndex((line) => line.includes(text));
      try {
        await postgresQuery(
          `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding)
           SELECT 'service', $1, '["messages","body"]', n::text, $2::vector FROM generate_series(1, 3) n`,
          [instance, vector]
        );
        await postgresQuery(
          `INSERT INTO retained_size_stream (connector_instance_id, connector_id, stream, record_count, dirty)
           VALUES ($1, 'service', 'messages', 3, 0)`,
          [instance]
        );
        const { rows } = await postgresQuery<{ name: string }>(
          "SELECT 'idx_pg_semantic_hnsw_hot_' || left(md5($1), 16) AS name",
          [instance]
        );
        const name = String(rows[0]?.name);
        const thin = `CREATE INDEX ${name} ON semantic_search_blob
          USING hnsw ((embedding::vector(384)) vector_cosine_ops)
          WHERE connector_instance_id = '${instance}' AND vector_dims(embedding) = 384`;
        const dense = [{ name: `${name}_dense`, options: ["m=48", "ef_construction=128"] }];
        await postgresQuery(thin);
        assert.equal(await isPostgresSemanticInstanceHnswUsable(instance), true, "the earlier index still answers");
        const first = await maintain();
        assert.deepEqual(await indexes(), dense);
        const built = position(first, `building hot-source index ${name}_dense`);
        assert.ok(
          built >= 0 && built < position(first, `dropping hot-source index ${name}, a denser`),
          `the earlier index goes only after the build: ${first.join(" | ")}`
        );
        // The server stopped after the build and before the drop.
        await postgresQuery(thin);
        const second = await maintain();
        assert.deepEqual(await indexes(), dense);
        assert.equal(position(second, "building hot-source index"), -1, "nothing is built again");
        assert.equal(position(await maintain(), "hot-source index"), -1, "a later start changes nothing");

        // The builder reads the size of a source from this table, so no test needs a million entries.
        const setSize = (entries: number) =>
          postgresQuery("UPDATE retained_size_stream SET record_count = $2 WHERE connector_instance_id = $1", [instance, entries]);
        await setSize(1_000_001);
        assert.equal(position(await maintain(), "hot-source index"), -1, "a dense index stays when its source grows");
        await postgresQuery(`DROP INDEX ${name}_dense`);
        await postgresQuery(thin);
        assert.equal(position(await maintain(), "hot-source index"), -1, "over the limit a usable index is left alone");
        assert.deepEqual(await indexes(), [{ name, options: null }]);
        await postgresQuery(`DROP INDEX ${name}`);
        await maintain();
        assert.deepEqual(await indexes(), [{ name, options: ["m=16", "ef_construction=64"] }], "a new one gets the ordinary values");
        await setSize(1_000_000);
        await maintain();
        assert.deepEqual(await indexes(), dense, "at the limit it is replaced by a dense one");
      } finally {
        if (min === undefined) delete process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
        else process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = min;
      }
    });
  });
  test("a comparison of every entry never goes through the index", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const vector = JSON.stringify(Array.from({ length: 384 }, (_, n) => (n % 7) / 7));
      await postgresQuery(`CREATE INDEX idx_pg_semantic_hnsw_hot_exact_fixture ON semantic_search_blob
        USING hnsw ((embedding::vector(384)) vector_cosine_ops)
        WHERE connector_instance_id = 'cin_exact_plan' AND vector_dims(embedding) = 384`);
      const usesIndex = (sql: string) =>
        withPostgresTransaction(async (client) => {
          // PostgreSQL then takes the index wherever it can.
          await client.query("SET LOCAL enable_seqscan = off");
          await client.query("SET LOCAL enable_sort = off");
          await client.query("SET LOCAL plan_cache_mode = force_custom_plan");
          const explain = await client.query(`EXPLAIN (COSTS OFF) ${sql}`, [
            "cin_exact_plan", ['["messages","body"]'], vector, 4,
          ]);
          return explain.rows.some((row) => String(row["QUERY PLAN"]).includes("hnsw_hot_exact_fixture"));
        });
      assert.equal(await usesIndex(postgresSemanticScopedSql({ dims: 384, mayUseIndex: true })), true);
      assert.equal(await usesIndex(postgresSemanticScopedSql({ dims: 384 })), false);
    });
  });
  test("hot builder covers every eligible connection, preserves a legacy name and retries a blocked candidate", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const min = process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
      const oldCap = process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MAX_CONNECTIONS;
      const ceiling = process.env.PDPP_PG_SEMANTIC_INDEX_MAINTENANCE_WORK_MEM;
      const exactMax = process.env.PDPP_RS_SEARCH_POSTGRES_SEMANTIC_EXACT_MAX_ROWS;
      process.env.PDPP_RS_SEARCH_POSTGRES_SEMANTIC_EXACT_MAX_ROWS = "1";
      process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = "2";
      process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MAX_CONNECTIONS = "1"; // A former positive cap must no longer truncate inventory.
      process.env.PDPP_PG_SEMANTIC_INDEX_MAINTENANCE_WORK_MEM = "256MB";
      const a = "cin_samepref_a";
      const b = "cin_samepref_b";
      const legacy = "cin_keep_legacy";
      const small = "cin_small_fixture";
      const legacyName = "idx_pg_semantic_hnsw_hot_legacy_fixture";
      const vector = JSON.stringify(Array.from({ length: 384 }, (_, n) => (n % 7) / 7));
      try {
        for (const [instance, count] of [[a, 2], [b, 3], [legacy, 2], [small, 1]] as const) {
          // biome-ignore lint/performance/noAwaitInLoops: declare a finite independent fixture.
          await postgresQuery(
            `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding)
             SELECT $1, $2, $3, n::text, $4::vector FROM generate_series(1, $5::integer) n`,
            ["same-service", instance, '["messages","body"]', vector, count]
          );
          // biome-ignore lint/performance/noAwaitInLoops: declare a finite independent fixture.
          await postgresQuery(
            `INSERT INTO retained_size_stream (connector_instance_id, connector_id, stream, record_count, dirty)
             VALUES ($1, $2, $3, $4, 0)`,
            [instance, "same-service", "messages", count]
          );
        }
        const scopeKey = '["messages","body"]';
        const queryVector = JSON.parse(vector) as number[];
        const hits = (instance: string) => postgresSemanticSearch({
          connectorId: "same-service", connectorInstanceId: instance, stream: "messages",
          scopeKeys: [scopeKey], queryVector, limit: 10,
        });
        await postgresQuery(`CREATE INDEX idx_pg_semantic_search_embedding_hnsw ON semantic_search_blob
          USING hnsw ((embedding::vector(384)) vector_cosine_ops) WHERE (vector_dims(embedding) = 384)`);
        const names = await postgresQuery<{ idx: string }>(
          "SELECT 'idx_pg_semantic_hnsw_hot_' || left(md5(instance), 16) AS idx FROM unnest($1::text[]) AS items(instance)",
          [[a, b, legacy]]
        );
        const [nameA, nameB, newLegacyName] = names.rows.map((row) => row.idx);
        assert.ok(nameA && nameB && newLegacyName);
        assert.notEqual(nameA, nameB, "sharing the first eight characters does not collide");
        await postgresQuery(`CREATE INDEX ${legacyName} ON semantic_search_blob
          USING hnsw ((embedding::vector(384)) vector_cosine_ops) WITH (m = 48, ef_construction = 128)
          WHERE connector_instance_id = 'cin_keep_legacy' AND vector_dims(embedding) = 384`);
        const legacyOID = await postgresQuery("SELECT to_regclass($1)::oid AS oid", [legacyName]);
        // Block the largest candidate's name with an unrelated index on a disposable table.
        await postgresQuery("CREATE TABLE hot_name_fixture (n integer)");
        await postgresQuery(`CREATE INDEX ${nameB} ON hot_name_fixture (n)`);
        const logs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => logs.push(line) });
        assert.equal(await isPostgresSemanticInstanceHnswUsable(a), true, "another candidate survives the failure");
        assert.equal(await isPostgresSemanticInstanceHnswUsable(b), false);
        assert.equal(await isPostgresSemanticInstanceHnswUsable(small), false);
        assert.equal(await isPostgresSemanticInstanceHnswUsable(legacy), true);
        assert.ok(logs.some((line) => line.includes("maintenance_work_mem=262144kB")));
        const stillUnrelated = await postgresQuery("SELECT to_regclass($1)::oid AS oid", [nameB]);
        assert.notEqual(stillUnrelated.rows[0]?.oid, null, "an unrelated index was not dropped");
        const beforeDrop = await Promise.all([hits(a), hits(small)]);
        const kept = await postgresQuery("SELECT to_regclass('idx_pg_semantic_search_embedding_hnsw') AS name");
        assert.ok(kept.rows[0]?.name, "the global index remains while one candidate failed");
        await postgresQuery(`DROP INDEX ${nameB}`);
        await runPostgresSemanticHnswMaintenance();
        assert.equal(await isPostgresSemanticInstanceHnswUsable(a), true);
        assert.equal(await isPostgresSemanticInstanceHnswUsable(b), true);
        assert.equal(await isPostgresSemanticInstanceHnswUsable(small), false);
        assert.equal((await postgresQuery("SELECT to_regclass($1)::oid AS oid", [newLegacyName])).rows[0]?.oid, null);
        assert.equal((await postgresQuery("SELECT to_regclass($1)::oid AS oid", [legacyName])).rows[0]?.oid, legacyOID.rows[0]?.oid);
        const retired = await postgresQuery("SELECT to_regclass('idx_pg_semantic_search_embedding_hnsw') AS name");
        assert.equal(retired.rows[0]?.name, null, "both eligible partials verify before global retirement");
        assert.deepEqual(await Promise.all([hits(a), hits(small)]), beforeDrop, "large partial and small exact reads are unchanged");
      } finally {
        if (min === undefined) delete process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
        else process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = min;
        if (oldCap === undefined) delete process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MAX_CONNECTIONS;
        else process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MAX_CONNECTIONS = oldCap;
        if (ceiling === undefined) delete process.env.PDPP_PG_SEMANTIC_INDEX_MAINTENANCE_WORK_MEM;
        else process.env.PDPP_PG_SEMANTIC_INDEX_MAINTENANCE_WORK_MEM = ceiling;
        if (exactMax === undefined) delete process.env.PDPP_RS_SEARCH_POSTGRES_SEMANTIC_EXACT_MAX_ROWS;
        else process.env.PDPP_RS_SEARCH_POSTGRES_SEMANTIC_EXACT_MAX_ROWS = exactMax;
      }
    });
  });
  test("a connection the size estimate misses still gets its index when no global index remains", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const min = process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
      process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = "2";
      const instance = "cin_estimate_miss";
      const vector = JSON.stringify(Array.from({ length: 384 }, (_, n) => (n % 7) / 7));
      try {
        await postgresQuery("DROP INDEX IF EXISTS idx_pg_semantic_search_embedding_hnsw");
        await postgresQuery(
          `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding)
           SELECT $1, $2, $3, n::text, $4::vector FROM generate_series(1, 3) n`,
          ["estimate-miss", instance, '["messages","body"]', vector]
        );
        // The retained-size hint says this connection is empty. With no global
        // index left to retire, nothing exact ever looks at the real rows, so
        // the builder reports ready and search stays on the exact scan.
        await postgresQuery(
          `INSERT INTO retained_size_stream (connector_instance_id, connector_id, stream, record_count, dirty)
           VALUES ($1, $2, $3, 0, 0)`,
          [instance, "estimate-miss", "messages"]
        );
        await runPostgresSemanticHnswMaintenance();
        assert.equal(
          await isPostgresSemanticInstanceHnswUsable(instance),
          true,
          "an eligible connection is indexed even when the size estimate misses it"
        );
      } finally {
        if (min === undefined) delete process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
        else process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = min;
      }
    });
  });

  test("a build that timed out is not retried at the same budget on the next start", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const admin = new pg.Pool({ connectionString: url });
      const holder = await admin.connect();
      await postgresQuery(
        `INSERT INTO retained_size_stream (connector_instance_id, connector_id, stream, record_count, dirty)
         VALUES ('cin_retry_budget', 'retry-budget', 'messages', 1000000, 0)`
      );
      const previousTimeout = process.env.PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS;
      process.env.PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS = "100";
      // The disk check must not decide this test: point it at a path that
      // cannot be measured, so it logs that and the build proceeds.
      const previousDiskPath = process.env.PDPP_PG_DISK_PATH;
      process.env.PDPP_PG_DISK_PATH = "/nonexistent-pdpp-disk-path";
      try {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE semantic_search_blob IN ACCESS EXCLUSIVE MODE");
        const firstLogs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => firstLogs.push(line) });
        assert.ok(
          firstLogs.some((line) => line.includes("building hot-source index")),
          "the first start attempts the build"
        );
        assert.ok(
          firstLogs.some((line) => line.includes("ran out of time") && line.includes("next try at")),
          "the log names the time limit as the cause and says when it is tried again"
        );
        // Nothing about the failure was learned before: the measured rate is
        // only recorded after a success, and there was no per-candidate
        // backoff, so every later start spent the same budget on the same
        // doomed build.
        const secondLogs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => secondLogs.push(line) });
        assert.equal(
          secondLogs.some((line) => line.includes("building hot-source index")),
          false,
          "the next start backs off or grows the budget instead of repeating the timed-out build"
        );
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
        await admin.end();
        if (previousTimeout === undefined) {
          delete process.env.PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS;
        } else {
          process.env.PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS = previousTimeout;
        }
        if (previousDiskPath === undefined) {
          delete process.env.PDPP_PG_DISK_PATH;
        } else {
          process.env.PDPP_PG_DISK_PATH = previousDiskPath;
        }
      }
    });
  });

  test("a hot index whose connection is gone is removed", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const min = process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
      process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = "2";
      const instance = "cin_orphan_index";
      const vector = JSON.stringify(Array.from({ length: 384 }, (_, n) => (n % 7) / 7));
      try {
        await postgresQuery(
          `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding)
           SELECT $1, $2, $3, n::text, $4::vector FROM generate_series(1, 2) n`,
          ["orphan-index", instance, '["messages","body"]', vector]
        );
        await postgresQuery(
          `INSERT INTO retained_size_stream (connector_instance_id, connector_id, stream, record_count, dirty)
           VALUES ($1, $2, $3, 2, 0)`,
          [instance, "orphan-index", "messages"]
        );
        await runPostgresSemanticHnswMaintenance();
        assert.equal(await isPostgresSemanticInstanceHnswUsable(instance), true);
        const named = await postgresQuery<{ idx: string }>(
          "SELECT 'idx_pg_semantic_hnsw_hot_' || left(md5($1), 16) AS idx",
          [instance]
        );
        const indexName = named.rows[0]?.idx;
        assert.ok(indexName);
        // The connection and its rows go away. The builder only visits current
        // candidates, so its index (valid or invalid) is never looked at again.
        await postgresQuery("DELETE FROM retained_size_stream WHERE connector_instance_id = $1", [instance]);
        await postgresQuery("DELETE FROM semantic_search_blob WHERE connector_instance_id = $1", [instance]);
        await runPostgresSemanticHnswMaintenance();
        const left = await postgresQuery("SELECT to_regclass($1) AS name", [indexName]);
        assert.equal(left.rows[0]?.name, null, "an orphan hot index does not keep its disk");
      } finally {
        if (min === undefined) delete process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS;
        else process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS = min;
      }
    });
  });

  test("a build with no room on the data volume is put off and the log says why", async () => {
    await withTempDatabase(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      // An estimate no real volume can hold beside the old index.
      await postgresQuery(
        `INSERT INTO retained_size_stream (connector_instance_id, connector_id, stream, record_count, dirty)
         VALUES ('cin_disk_room', 'disk-room', 'messages', 1000000000000, 0)`
      );
      const previousDiskPath = process.env.PDPP_PG_DISK_PATH;
      process.env.PDPP_PG_DISK_PATH = process.cwd();
      try {
        const logs: string[] = [];
        await runPostgresSemanticHnswMaintenance({ log: (line) => logs.push(line) });
        assert.equal(
          logs.some((line) => line.includes("building hot-source index")),
          false,
          "the build does not start without room for the new index beside the old one"
        );
        assert.ok(
          logs.some((line) => line.includes("build put off") && line.includes("free on the data volume")),
          "the log says why the build was put off"
        );
        assert.equal(await isPostgresSemanticInstanceHnswUsable("cin_disk_room"), false);
      } finally {
        if (previousDiskPath === undefined) {
          delete process.env.PDPP_PG_DISK_PATH;
        } else {
          process.env.PDPP_PG_DISK_PATH = previousDiskPath;
        }
      }
    });
  });
} else {
  test("Postgres HNSW post-listen tests (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => {
    // skip
  });
}
