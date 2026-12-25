// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// PostgreSQL side of search-index-repeated-rebuild.test.ts, with its locks.

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { lockConnectorManifestPublication } from "../server/connector-manifest-write-fence.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  postgresQuery,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { reconcileSearchIndexDirtyScope } from "../server/search-index-reconcile.ts";
import {
  __setSemanticRepairPhaseHookForTest,
  configureSemanticBackend,
  makeStubBackend,
} from "../server/search-semantic.ts";
import { listDirtySearchIndexScopes, markSearchIndexDirtyPostgres } from "../server/stores/search-index-dirty-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const CONNECTOR = "repeated-rebuild-pg";
const INSTANCE = "cin_repeated_rebuild_pg";
const SOURCE = `https://sources.example/${CONNECTOR}`;

function manifest(streams: Record<string, readonly string[]>) {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: CONNECTOR,
      display_name: CONNECTOR,
      manifest_uri: SOURCE,
      protocol_version: "0.1.0",
      streams: Object.entries(streams).map(([name, semanticFields]) => ({
        name,
        primary_key: ["id"],
        query: { search: { semantic_fields: [...semanticFields] } },
        schema: {
          properties: { id: { type: "string" }, prose: { type: "string" }, subject: { type: "string" } },
          required: ["id", "subject"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      })),
      version: "0.1.0",
    },
    { sourceId: SOURCE }
  );
}

async function save(stream: string, key: string) {
  const outcome = await ingestRecord(
    { connector_id: CONNECTOR, connector_instance_id: INSTANCE },
    {
      data: { id: key, prose: `prose ${key}`, subject: `subject ${key}` },
      emitted_at: "2026-12-24T00:00:00.000Z",
      key,
      stream,
    },
    { deferIndexes: true }
  );
  assert.equal(outcome.accepted, true);
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** With a full check, the pass reads every record; without one, a finished source has nothing to read. */
const mark = (stream: string, needsFullCheck = false) =>
  withPostgresTransaction((client) =>
    markSearchIndexDirtyPostgres(
      client,
      { connectorId: CONNECTOR, connectorInstanceId: INSTANCE, stream },
      new Date().toISOString(),
      needsFullCheck
    )
  );

const waiting = async (stream: string) =>
  (await listDirtySearchIndexScopes(100)).find((candidate) => candidate.stream === stream);

async function repair(stream: string) {
  const scope = await waiting(stream);
  assert.ok(scope, `${stream} waits for its repair`);
  return (await reconcileSearchIndexDirtyScope(scope)).outcome;
}

async function withLargeStream(name: string, run: () => Promise<void>) {
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL as string,
      databaseName: `pdpp_repeated_${name}_${process.pid.toString(16)}`,
    },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
      try {
        await registerConnector(manifest({ diagnostics: ["subject"], large: ["subject"] }), {
          backfillRetrievalIndexes: false,
        });
        await save("large", "one");
        await save("diagnostics", "old");
        assert.equal(await repair("large"), "converged");
        assert.equal(await repair("diagnostics"), "converged");
        await run();
      } finally {
        __setSemanticRepairPhaseHookForTest(null);
        configureSemanticBackend(null);
        closeDb();
      }
    }
  );
}

if (POSTGRES_URL) {
  test("a pass does not wait for a manifest publication while it reads", { concurrency: false }, async () => {
    await withLargeStream("lock", async () => {
      await mark("large", true);
      const { opened: letGo, open: release } = gate();
      let publication: Promise<void> | null = null;
      __setSemanticRepairPhaseHookForTest(async (phase) => {
        if (phase === "before-backfill-index-init") {
          const { opened: locked, open: hasLock } = gate();
          publication = withPostgresTransaction(async (client) => {
            await lockConnectorManifestPublication(client, CONNECTOR);
            hasLock();
            await letGo;
          });
          await Promise.race([locked, publication]);
        }
        // All pages are read; the end of the pass takes the lock itself.
        if (phase === "after-verification") {
          release();
          await publication;
        }
      });
      try {
        assert.equal(await repair("large"), "converged");
      } finally {
        release();
        await publication;
      }
    });
  });

  test("a pass whose manifest was replaced stops and leaves its stream waiting", { concurrency: false }, async () => {
    await withLargeStream("replaced", async () => {
      await mark("large");
      let readToItsEnd = false;
      __setSemanticRepairPhaseHookForTest(async (phase) => {
        if (phase === "before-backfill-index-init") {
          await registerConnector(manifest({ large: ["prose"] }), { backfillRetrievalIndexes: false });
        }
        if (phase === "after-verification") readToItsEnd = true;
      });
      assert.equal(await repair("large"), "failed");
      assert.equal(readToItsEnd, false);
      const { rows } = await postgresQuery<{ dirty: number }>(
        "SELECT dirty FROM search_index_dirty WHERE connector_instance_id = $1 AND stream = 'large'",
        [INSTANCE]
      );
      assert.deepEqual(rows, [{ dirty: 1 }]);
    });
  });

  test("a dropped stream leaves no entry, and the other streams keep theirs unread", { concurrency: false }, async () => {
    await withLargeStream("dropped", async () => {
      await registerConnector(manifest({ large: ["subject"] }), { backfillRetrievalIndexes: false });
      await mark("diagnostics");
      const read: string[] = [];
      __setSemanticRepairPhaseHookForTest((phase, scope) => {
        if (phase === "after-verification") read.push(scope.stream);
      });
      assert.equal(await repair("diagnostics"), "converged");
      assert.deepEqual(read, []);
      const { rows } = await postgresQuery<{ scope_key: string }>("SELECT scope_key FROM semantic_search_blob");
      assert.deepEqual(rows, [{ scope_key: '["large","subject"]' }]);
      assert.equal(await waiting("diagnostics"), undefined);
    });
  });
}
