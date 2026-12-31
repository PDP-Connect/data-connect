// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A connector whose source id moved before moves covered retained declaration versions keeps a version row on the
// old id. Every grant for that instance then fails its source check, so an app reading through the grant gets no
// instance bindings and every read is refused. These tests pin the repair on both storage backends and show the
// backfill recovers once it runs the repair.

import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { moveSourceIdentityPostgres, moveSourceIdentitySqlite } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  alignPairwiseAuthorityVersionsWithCurrent,
  PairwiseAsIdentityContextSlot,
  readPairwiseAsInstanceAuthority,
  recordPairwiseAsInstanceAuthority,
} from "../server/pairwise-as-context.ts";
import { createPairwiseBindingProducer, type PairwiseBindingInstance } from "../server/pairwise-as-bindings.ts";
import { systemScope } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  getPostgresPool,
  initPostgresStorage,
  postgresQuery,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const OLD = "https://registry.pdpp.dev/connectors/gmail";
const NEW = "https://registry.pdpp.dev/sources/gmail";
const OTHER = "https://registry.pdpp.dev/sources/chase";
// A pre-existing alias that sorts before OLD; NEW is seeded as an alias too and must never survive as one.
const PRE = "https://registry.pdpp.dev/connectors/aaa-gmail";
// An alias only a stale version row carries; it sorts after OLD, so a unioned alias set ends with it.
const EXTRA = "https://registry.pdpp.dev/connectors/zzz-gmail";
const SCOPE = systemScope("pairwise authority repair test");

const gmail: PairwiseBindingInstance = {
  connectorId: "gmail",
  connectorInstanceId: "cin_gmail",
  ownerSubjectId: "owner-a",
  revokedAt: null,
  status: "active",
};

/** The state an earlier move left: current authority on the new id, the version row still on the old one. */
async function seedStaleMove(move: () => Promise<void>) {
  await recordPairwiseAsInstanceAuthority({
    acceptedLegacySourceAliases: [PRE, NEW],
    canonicalSourceId: OLD,
    declarationVersion: "1",
    internalInstanceId: "cin_gmail",
    subjectId: "owner-a",
  });
  await recordPairwiseAsInstanceAuthority({
    canonicalSourceId: OTHER,
    declarationVersion: "1",
    internalInstanceId: "cin_chase",
    subjectId: "owner-a",
  });
  await move();
}

async function assertRepaired() {
  const authority = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1");
  assert.equal(authority?.canonicalSourceId, NEW, "the version row follows the moved source");
  assert.deepEqual(
    authority?.acceptedLegacySourceAliases,
    [PRE, OLD],
    "the version row keeps its pre-existing alias and the id it was accepted under, sorted, without the new id"
  );
  const current = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a");
  assert.equal(current?.canonicalSourceId, NEW, "the current row names the moved source");
  assert.deepEqual(
    current?.acceptedLegacySourceAliases,
    [PRE, OLD],
    "the current row carries the same merged aliases as the version row"
  );
  // Re-recording the repaired authority must succeed, not conflict with the retained rows.
  await recordPairwiseAsInstanceAuthority({
    acceptedLegacySourceAliases: [PRE, OLD],
    canonicalSourceId: NEW,
    declarationVersion: "1",
    internalInstanceId: "cin_gmail",
    subjectId: "owner-a",
  });
  const untouched = await readPairwiseAsInstanceAuthority("cin_chase", "owner-a", "1");
  assert.equal(untouched?.canonicalSourceId, OTHER);
  assert.deepEqual(untouched?.acceptedLegacySourceAliases, []);
}

test("SQLite: the repair points a stale declaration version at the moved source, once", async () => {
  initDb(":memory:");
  try {
    await seedStaleMove(async () => {
      getDb().prepare("UPDATE pairwise_as_instance_authority SET canonical_source_id = ? WHERE canonical_source_id = ?").run(NEW, OLD);
    });
    assert.equal((await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.canonicalSourceId, OLD);
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 2, "current plus version rows changed");
    await assertRepaired();
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "a second run changes nothing");
    await assertRepaired();
  } finally {
    closeDb();
  }
});

test("SQLite: a source move now moves retained declaration versions too", async () => {
  initDb(":memory:");
  try {
    await seedStaleMove(async () => {
      moveSourceIdentitySqlite({ connectorId: "gmail", from: OLD, to: NEW });
    });
    await assertRepaired();
  } finally {
    closeDb();
  }
});

test("the backfill fails on a stale declaration version and recovers once it runs the repair", async () => {
  initDb(":memory:");
  try {
    await seedStaleMove(async () => {
      getDb().prepare("UPDATE pairwise_as_instance_authority SET canonical_source_id = ? WHERE canonical_source_id = ?").run(NEW, OLD);
    });
    const sources = {
      context: {} as never,
      declaredSource: async () => ({ declarationVersion: "1", sourceId: NEW }),
      getInstance: async () => gmail,
      listInstanceOwners: async () => [{ instances: async () => [gmail] }],
      listOwnerInstances: async () => [gmail],
    };
    const errors: string[] = [];
    const onBackfillError = (_scope: unknown, error: unknown) => void errors.push((error as Error).message);
    const without = await createPairwiseBindingProducer(sources, { onBackfillError }).backfill();
    assert.equal(without.failures, 1);
    assert.match(errors[0] ?? "", /conflicts with accepted declaration/);
    const repaired = await createPairwiseBindingProducer(
      { ...sources, alignAuthorityVersions: () => alignPairwiseAuthorityVersionsWithCurrent(SCOPE) },
      { onBackfillError }
    ).backfill();
    assert.equal(repaired.failures, 0);
    assert.equal(errors.length, 1, "no new failure after the repair");
  } finally {
    closeDb();
  }
});

test("introspecting a moved grant before any backfill aligns the stale version and gets its bindings", async () => {
  initDb(":memory:");
  try {
    await seedStaleMove(async () => {
      getDb().prepare("UPDATE pairwise_as_instance_authority SET canonical_source_id = ? WHERE canonical_source_id = ?").run(NEW, OLD);
    });
    const context = new PairwiseAsIdentityContextSlot();
    await context.initializeFromStorage("https://as.example");
    const errors: string[] = [];
    const producer = createPairwiseBindingProducer(
      {
        alignAuthorityVersions: () => alignPairwiseAuthorityVersionsWithCurrent(SCOPE),
        context,
        declaredSource: async () => ({ declarationVersion: "1", sourceId: NEW }),
        getInstance: async () => gmail,
        listInstanceOwners: async () => [{ instances: async () => [gmail] }],
        listOwnerInstances: async () => [gmail],
      },
      { onAttachError: (_info, error) => void errors.push((error as Error).message) }
    );
    const attached = await producer.attach({
      active: true,
      client_id: "client-a",
      grant: {
        client: { client_id: "client-a" },
        grant_id: "grt_moved_source",
        // The move rewrites grants to the new id; only the authority versions stayed on the old one.
        source: { id: NEW },
        source_declaration: { version: "1" },
        streams: [{ instance_ids: ["cin_gmail"], name: "items" }],
        subject: { id: "owner-a" },
      },
      pdpp_token_kind: "client",
      subject_id: "owner-a",
    });
    assert.deepEqual(errors, [], "the repair aligns and retries instead of reporting a conflict");
    const bindings = attached.pdpp_instance_bindings as Array<{ source_id: string }> | undefined;
    assert.equal(bindings?.length, 1, "the moved grant gets its instance binding without a backfill");
    assert.equal(bindings?.[0]?.source_id, NEW);
    await assertRepaired();
  } finally {
    closeDb();
  }
});

test(
  "PostgreSQL: the repair and the move keep the id each version was accepted under as an alias",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 30000 },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl,
        databaseName: `pdpp_test_pairwise_rename_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          await seedStaleMove(async () => {
            await postgresQuery("UPDATE pairwise_as_instance_authority SET canonical_source_id = $2 WHERE canonical_source_id = $1", [OLD, NEW]);
          });
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 2, "current plus version rows changed");
          await assertRepaired();
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0);
          await assertRepaired();
          // Alias sets union across the rows on Postgres too: only the stale version row carries EXTRA.
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json = $1::jsonb WHERE internal_instance_id = 'cin_gmail'",
            [JSON.stringify([PRE])]
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority_versions SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb WHERE internal_instance_id = 'cin_gmail'",
            [OLD, JSON.stringify([PRE, EXTRA])]
          );
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 2, "current plus version rows changed");
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
            [PRE, OLD, EXTRA],
            "the current row gains the version row's aliases and accepted id"
          );
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
            [PRE, OLD, EXTRA],
            "the version row carries the same unioned aliases"
          );
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "second union run changes nothing");
          // Aliases normalize even when the canonical ids already agree: own id, duplicates, unsorted.
          for (const table of ["pairwise_as_instance_authority", "pairwise_as_instance_authority_versions"]) {
            await postgresQuery(
              `UPDATE ${table} SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb
                WHERE internal_instance_id = 'cin_gmail'`,
              [NEW, JSON.stringify([NEW, PRE, PRE])]
            );
          }
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 2, "current plus version rows changed");
          assert.deepEqual((await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases, [PRE]);
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
            [PRE]
          );
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "second normalize run changes nothing");
          // Reset to the pre-move state and run the real Postgres move over it.
          for (const table of ["pairwise_as_instance_authority", "pairwise_as_instance_authority_versions"]) {
            await postgresQuery(
              `UPDATE ${table} SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb
                WHERE internal_instance_id = 'cin_gmail'`,
              [OLD, JSON.stringify([PRE, NEW])]
            );
          }
          await withPostgresTransaction(async (client) => {
            await moveSourceIdentityPostgres(client, { connectorId: "gmail", from: OLD, to: NEW });
          });
          await assertRepaired();
          // Two versions, disjoint aliases: neither version gains the other's alias; only current unions both.
          await postgresQuery(
            "INSERT INTO pairwise_as_instance_authority_versions(subject_id, internal_instance_id, canonical_source_id, declaration_version, accepted_legacy_source_aliases_json) VALUES('owner-a','cin_gmail',$1,'2',$2::jsonb)",
            [OLD, JSON.stringify([EXTRA])]
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority_versions SET canonical_source_id=$1, accepted_legacy_source_aliases_json=$2::jsonb WHERE internal_instance_id='cin_gmail' AND declaration_version='1'",
            [OLD, JSON.stringify([PRE])]
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json='[]'::jsonb WHERE internal_instance_id='cin_gmail'"
          );
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 3);
          assert.deepEqual((await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases, [PRE, OLD]);
          assert.deepEqual((await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "2"))?.acceptedLegacySourceAliases, [OLD, EXTRA]);
          assert.deepEqual((await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases, [PRE, OLD, EXTRA]);
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0);
          // Re-recording either version with its own aliases succeeds after the repair, even though the
          // current row carries the union of both versions' ids.
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [PRE, OLD],
            canonicalSourceId: NEW,
            declarationVersion: "1",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [OLD, EXTRA],
            canonicalSourceId: NEW,
            declarationVersion: "2",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          // Legacy current row: declaration v1 with no v1 version row, plus a disjoint stale v2 row. The
          // repair materializes v1 from its pre-union aliases, so read("1") never gains v2's ids.
          await postgresQuery(
            "DELETE FROM pairwise_as_instance_authority_versions WHERE internal_instance_id='cin_gmail' AND declaration_version='1'"
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json=$1::jsonb WHERE internal_instance_id='cin_gmail'",
            [JSON.stringify([PRE])]
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority_versions SET canonical_source_id=$1, accepted_legacy_source_aliases_json=$2::jsonb WHERE internal_instance_id='cin_gmail' AND declaration_version='2'",
            [OLD, JSON.stringify([EXTRA])]
          );
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 3, "materialized v1 plus current and v2 rows changed");
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
            [PRE],
            "version 1 keeps only its own alias, not version 2's"
          );
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "2"))?.acceptedLegacySourceAliases,
            [OLD, EXTRA]
          );
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
            [PRE, OLD, EXTRA],
            "the current row is still the instance-wide union"
          );
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "second legacy run changes nothing");
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [PRE],
            canonicalSourceId: NEW,
            declarationVersion: "1",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          // Already-unioned legacy current row: an earlier repair merged v2's ids into the current row before
          // v1 had a version row, and the seeded set is unnormalized. Materializing must subtract v2's ids and
          // normalize in the insert, so read("1") is v1's true aliases and the count does not double-count v1.
          await postgresQuery(
            "DELETE FROM pairwise_as_instance_authority_versions WHERE internal_instance_id='cin_gmail' AND declaration_version='1'"
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json=$1::jsonb WHERE internal_instance_id='cin_gmail'",
            [JSON.stringify([NEW, PRE, OLD, EXTRA, PRE])]
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority_versions SET canonical_source_id=$1, accepted_legacy_source_aliases_json=$2::jsonb WHERE internal_instance_id='cin_gmail' AND declaration_version='2'",
            [OLD, JSON.stringify([EXTRA])]
          );
          assert.equal(
            await alignPairwiseAuthorityVersionsWithCurrent(SCOPE),
            3,
            "materialized v1 plus current and v2 rows changed, v1 counted once"
          );
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
            [PRE],
            "version 1 keeps only its own alias from the already-unioned current row"
          );
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
            [PRE, OLD, EXTRA],
            "the current row is still the instance-wide union"
          );
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "second already-unioned run changes nothing");
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [PRE],
            canonicalSourceId: NEW,
            declarationVersion: "1",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          // Same already-unioned state, healed by re-recording before any repair runs: the fallback derives
          // v1's aliases by subtracting v2's ids, so the true set succeeds. A divergent set naming an id
          // absent from the current row still conflicts; [PRE, EXTRA] would now heal under the bounded
          // rule, because EXTRA is already in the post-union current row and cannot be told apart from a
          // shared alias (see the shared-alias tests below).
          await postgresQuery(
            "DELETE FROM pairwise_as_instance_authority_versions WHERE internal_instance_id='cin_gmail' AND declaration_version='1'"
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json=$1::jsonb WHERE internal_instance_id='cin_gmail'",
            [JSON.stringify([PRE, OLD, EXTRA])]
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority_versions SET canonical_source_id=$1, accepted_legacy_source_aliases_json=$2::jsonb WHERE internal_instance_id='cin_gmail' AND declaration_version='2'",
            [OLD, JSON.stringify([EXTRA])]
          );
          await assert.rejects(
            recordPairwiseAsInstanceAuthority({
              acceptedLegacySourceAliases: [PRE, OTHER],
              canonicalSourceId: NEW,
              declarationVersion: "1",
              internalInstanceId: "cin_gmail",
              subjectId: "owner-a",
            }),
            /conflicts with accepted declaration/
          );
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [PRE],
            canonicalSourceId: NEW,
            declarationVersion: "1",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
            [PRE]
          );
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 1, "only the stale v2 row changes");
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0);
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);

/** Create a producer and a client grant naming the instance under the new source id. */
async function movedGrantChecks(alignAuthorityVersions: () => Promise<number>) {
  const context = new PairwiseAsIdentityContextSlot();
  await context.initializeFromStorage("https://as.example");
  const errors: string[] = [];
  const producer = createPairwiseBindingProducer(
    {
      alignAuthorityVersions,
      context,
      declaredSource: async () => ({ declarationVersion: "1", sourceId: NEW }),
      getInstance: async () => gmail,
      listInstanceOwners: async () => [{ instances: async () => [gmail] }],
      listOwnerInstances: async () => [gmail],
    },
    { onAttachError: (_info, error) => void errors.push((error as Error).message) }
  );
  const attach = () => producer.attach({
    active: true,
    client_id: "client-a",
    grant: {
      client: { client_id: "client-a" },
      grant_id: "grt_moved_source",
      source: { id: NEW },
      source_declaration: { version: "1" },
      streams: [{ instance_ids: ["cin_gmail"], name: "items" }],
      subject: { id: "owner-a" },
    },
    pdpp_token_kind: "client",
    subject_id: "owner-a",
  });
  return { attach, errors };
}

async function attachMovedGrant(alignAuthorityVersions: () => Promise<number>) {
  const { attach, errors } = await movedGrantChecks(alignAuthorityVersions);
  return { attached: await attach(), errors };
}

test("PostgreSQL: concurrent token checks share one authority repair connection", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 30_000,
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({
    closeConnections: closePostgresStorage,
    connectionString: configuredPostgresTestUrl,
    databaseName: `pdpp_test_repair_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
  }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await seedStaleMove(async () => {
        await postgresQuery("UPDATE pairwise_as_instance_authority SET canonical_source_id = $2 WHERE canonical_source_id = $1", [OLD, NEW]);
      });
      let repairCalls = 0;
      const { attach, errors } = await movedGrantChecks(async () => {
        repairCalls += 1;
        return alignPairwiseAuthorityVersionsWithCurrent(SCOPE);
      });
      const pool = getPostgresPool();
      const query = pool.query;
      const callers = 5;
      const reads = new EventEmitter();
      let currentReads = 0;
      const checks: ReturnType<typeof attach>[] = [];
      (pool as { query: unknown }).query = function (...args: unknown[]) {
        const result = Reflect.apply(query, pool, args);
        const [sql] = args;
        if (typeof sql !== "string" || !/\bFROM pairwise_as_instance_authority\s+WHERE subject_id=/.test(sql)) return result;
        return (result as Promise<unknown>).then((reply) => {
          if (++currentReads === callers) reads.emit("complete");
          return reply;
        });
      };
      try {
        await withPostgresTransaction(async (locker) => {
          // Let all token checks read the old version. Hold the first repair at its first write.
          await locker.query("LOCK TABLE pairwise_as_instance_authority_versions IN SHARE MODE");
          const deadline = AbortSignal.timeout(8_000);
          const ready = once(reads, "complete", { signal: deadline });
          checks.push(...Array.from({ length: callers }, () => attach()));
          await ready;
          const waitingRepairs = async () => (await locker.query<{ count: number }>(`
            SELECT count(*)::int AS count FROM pg_locks
            WHERE relation = 'pairwise_as_instance_authority_versions'::regclass AND NOT granted
          `)).rows[0]?.count;
          let waiting = await waitingRepairs();
          while (waiting === 0) {
            // biome-ignore lint/performance/noAwaitInLoops: The first checkout may still be connecting.
            await delay(10, undefined, { signal: deadline });
            // biome-ignore lint/performance/noAwaitInLoops: Sample lock state until the checkout arrives.
            waiting = await waitingRepairs();
          }
          assert.equal(repairCalls, 1);
          assert.equal(waiting, 1);
          assert.equal(pool.totalCount - pool.idleCount, 2, "only the locker and the repair still hold connections");
        });
      } finally {
        pool.query = query;
        await Promise.allSettled(checks);
      }
      for (const attached of await Promise.all(checks)) {
        const bindings = attached.pdpp_instance_bindings as Array<{ source_id: string }> | undefined;
        assert.equal(bindings?.length, 1);
        assert.equal(bindings?.[0]?.source_id, NEW);
      }
      assert.deepEqual(errors, []);
      assert.equal(repairCalls, 1);
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
});

test("SQLite: the repair normalizes aliases even when the canonical ids already agree", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE, NEW],
      canonicalSourceId: OLD,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    // The move rewrote both rows to the new id but left it among their aliases, duplicated and unsorted.
    for (const table of ["pairwise_as_instance_authority", "pairwise_as_instance_authority_versions"]) {
      getDb()
        .prepare(`UPDATE ${table} SET canonical_source_id = ?, accepted_legacy_source_aliases_json = ?`)
        .run(NEW, JSON.stringify([NEW, PRE, PRE]));
    }
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 2, "current plus version rows changed");
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "second normalize run changes nothing");
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
      [PRE],
      "the current row drops its own id and duplicate aliases"
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
      [PRE],
      "the version row is normalized the same way"
    );
    // Re-recording that version must succeed, not conflict on the alias comparison.
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: NEW,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
  } finally {
    closeDb();
  }
});

test("SQLite: the repair unions alias sets across the current and version rows", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: OLD,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    // The move rewrote only the current row; the stale version row alone carries EXTRA.
    getDb().prepare("UPDATE pairwise_as_instance_authority SET canonical_source_id = ?").run(NEW);
    getDb()
      .prepare("UPDATE pairwise_as_instance_authority_versions SET accepted_legacy_source_aliases_json = ?")
      .run(JSON.stringify([PRE, EXTRA]));
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 2, "current plus version rows changed");
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
      [PRE, OLD, EXTRA],
      "the current row gains the version row's aliases and accepted id"
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
      [PRE, OLD, EXTRA],
      "the version row carries the same unioned aliases, so both rows accept the same handles"
    );
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "second union run changes nothing");
  } finally {
    closeDb();
  }
});

test("a genuine authority conflict throws without running the install-wide align", async () => {
  initDb(":memory:");
  try {
    // Current and version rows both name the old id while the manifest declares the new one, with no move:
    // the align cannot repair this, so introspection must not pay for it on every request.
    await recordPairwiseAsInstanceAuthority({
      canonicalSourceId: OLD,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    let alignCalls = 0;
    const { attached, errors } = await attachMovedGrant(async () => {
      alignCalls += 1;
      return alignPairwiseAuthorityVersionsWithCurrent(SCOPE);
    });
    assert.equal(alignCalls, 0, "the align is not called for a conflict it cannot fix");
    // The authority stage reports first; the grant projection that follows it fails on the same source and reports too.
    assert.ok(errors.length >= 1, "the conflict is reported");
    assert.match(errors[0] ?? "", /conflicts with accepted declaration/);
    const bindings = attached.pdpp_instance_bindings as Array<{ source_id: string }> | undefined;
    assert.equal(bindings?.length ?? 0, 0, "the conflicting grant gets no instance binding");
  } finally {
    closeDb();
  }
});

test("an align failure is reported without hiding the original authority conflict", async () => {
  initDb(":memory:");
  try {
    await seedStaleMove(async () => {
      getDb().prepare("UPDATE pairwise_as_instance_authority SET canonical_source_id = ? WHERE canonical_source_id = ?").run(NEW, OLD);
    });
    const { errors } = await attachMovedGrant(async () => {
      throw new Error("storage exploded");
    });
    // The authority stage reports first; the grant projection that follows it fails on the same source and reports too.
    assert.ok(errors.length >= 1, "the conflict is reported");
    assert.match(errors[0] ?? "", /[Aa]ligning retained declaration versions/);
    assert.match(errors[0] ?? "", /storage exploded/, "the align failure itself is reported");
    assert.match(errors[0] ?? "", /conflicts with accepted declaration/, "the original conflict is preserved");
  } finally {
    closeDb();
  }
});

test("SQLite: two versions keep disjoint aliases; only the current row unions them", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: OLD,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    getDb()
      .prepare(
        "INSERT INTO pairwise_as_instance_authority_versions(subject_id, internal_instance_id, canonical_source_id, declaration_version, accepted_legacy_source_aliases_json) VALUES('owner-a','cin_gmail',?,'2',?)"
      )
      .run(OLD, JSON.stringify([EXTRA]));
    getDb().prepare("UPDATE pairwise_as_instance_authority SET canonical_source_id = ?, accepted_legacy_source_aliases_json = '[]'").run(NEW);
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 3, "current plus both version rows changed");
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
      [PRE, OLD],
      "version 1 never gains version 2's alias"
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "2"))?.acceptedLegacySourceAliases,
      [OLD, EXTRA],
      "version 2 never gains version 1's alias"
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
      [PRE, OLD, EXTRA],
      "the current row is the instance-wide union"
    );
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "second run changes nothing");
    // Current-row-only normalization is a real write and must be counted.
    getDb()
      .prepare("UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json = ?")
      .run(JSON.stringify([NEW, PRE, PRE]));
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 1, "current-only change is counted");
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0);
    // Re-recording either version with its own aliases succeeds after the repair, even though the
    // current row carries the union of both versions' ids.
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE, OLD],
      canonicalSourceId: NEW,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [OLD, EXTRA],
      canonicalSourceId: NEW,
      declarationVersion: "2",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
  } finally {
    closeDb();
  }
});

test("steady-state introspection does not align or write authority", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: NEW,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    const before = JSON.stringify(getDb().prepare("SELECT * FROM pairwise_as_instance_authority").all()) +
      JSON.stringify(getDb().prepare("SELECT * FROM pairwise_as_instance_authority_versions").all());
    let alignCalls = 0;
    const { attached, errors } = await attachMovedGrant(async () => {
      alignCalls += 1;
      return alignPairwiseAuthorityVersionsWithCurrent(SCOPE);
    });
    assert.equal(alignCalls, 0, "align is not called in steady state");
    assert.deepEqual(errors, []);
    assert.equal((attached.pdpp_instance_bindings as unknown[] | undefined)?.length, 1);
    const after = JSON.stringify(getDb().prepare("SELECT * FROM pairwise_as_instance_authority").all()) +
      JSON.stringify(getDb().prepare("SELECT * FROM pairwise_as_instance_authority_versions").all());
    assert.equal(after, before, "no authority write in steady state");
  } finally {
    closeDb();
  }
});

test("malformed current aliases preserve the original conflict", async () => {
  initDb(":memory:");
  try {
    await seedStaleMove(async () => {
      getDb().prepare("UPDATE pairwise_as_instance_authority SET canonical_source_id = ? WHERE canonical_source_id = ?").run(NEW, OLD);
    });
    getDb().prepare("UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json = 'not-json' WHERE internal_instance_id = 'cin_gmail'").run();
    const { errors } = await attachMovedGrant(() => alignPairwiseAuthorityVersionsWithCurrent(SCOPE));
    assert.ok(errors.length >= 1);
    assert.match(errors[0] ?? "", /malformed/i, "the gating-read failure is reported");
    assert.match(errors[0] ?? "", /conflicts with accepted declaration/, "the original conflict is preserved");
  } finally {
    closeDb();
  }
});

test("SQLite: a legacy current row without a version row never gains another version's aliases", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: OLD,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    // A pre-versions-table instance: the current row names declaration v1 with alias PRE and has no v1
    // version row, while a disjoint v2 version row is stale on the old id with alias EXTRA.
    getDb().prepare("DELETE FROM pairwise_as_instance_authority_versions WHERE declaration_version = '1'").run();
    getDb()
      .prepare("UPDATE pairwise_as_instance_authority SET canonical_source_id = ?, accepted_legacy_source_aliases_json = ?")
      .run(NEW, JSON.stringify([PRE]));
    getDb()
      .prepare(
        "INSERT INTO pairwise_as_instance_authority_versions(subject_id, internal_instance_id, canonical_source_id, declaration_version, accepted_legacy_source_aliases_json) VALUES('owner-a','cin_gmail',?,'2',?)"
      )
      .run(OLD, JSON.stringify([EXTRA]));
    assert.equal(
      await alignPairwiseAuthorityVersionsWithCurrent(SCOPE),
      3,
      "materialized v1 plus current and v2 rows changed"
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
      [PRE],
      "version 1 keeps only its own alias, not version 2's"
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "2"))?.acceptedLegacySourceAliases,
      [OLD, EXTRA]
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
      [PRE, OLD, EXTRA],
      "the current row is still the instance-wide union"
    );
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "second run changes nothing");
    // Re-recording v1 with its own aliases succeeds instead of conflicting with the unioned current row.
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: NEW,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
      [PRE]
    );
  } finally {
    closeDb();
  }
});

test("SQLite: an already-unioned legacy current row materializes only its own version's aliases", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: OLD,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    // An earlier repair already unioned v2's ids into the legacy current row (declaration v1, no v1 version
    // row) and left the set unnormalized; v2's row is stale on the old id with alias EXTRA.
    getDb().prepare("DELETE FROM pairwise_as_instance_authority_versions WHERE declaration_version = '1'").run();
    getDb()
      .prepare("UPDATE pairwise_as_instance_authority SET canonical_source_id = ?, accepted_legacy_source_aliases_json = ?")
      .run(NEW, JSON.stringify([NEW, PRE, OLD, EXTRA, PRE]));
    getDb()
      .prepare(
        "INSERT INTO pairwise_as_instance_authority_versions(subject_id, internal_instance_id, canonical_source_id, declaration_version, accepted_legacy_source_aliases_json) VALUES('owner-a','cin_gmail',?,'2',?)"
      )
      .run(OLD, JSON.stringify([EXTRA]));
    assert.equal(
      await alignPairwiseAuthorityVersionsWithCurrent(SCOPE),
      3,
      "materialized v1 plus current and v2 rows changed, v1 counted once"
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
      [PRE],
      "version 1 keeps only its own alias from the already-unioned current row"
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "2"))?.acceptedLegacySourceAliases,
      [OLD, EXTRA]
    );
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
      [PRE, OLD, EXTRA],
      "the current row is still the instance-wide union"
    );
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0, "second run changes nothing");
    // Re-recording v1 with its true aliases succeeds instead of conflicting with the materialized row.
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: NEW,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    // Same already-unioned state, healed by re-recording before any repair runs: the fallback derives v1's
    // aliases by subtracting v2's ids, so the true set succeeds. A divergent set naming an id absent from
    // the current row still conflicts; [PRE, EXTRA] would now heal under the bounded rule, because EXTRA
    // is already in the post-union current row and cannot be told apart from a shared alias (see the
    // shared-alias tests below).
    getDb().prepare("DELETE FROM pairwise_as_instance_authority_versions WHERE declaration_version = '1'").run();
    getDb()
      .prepare("UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json = ?")
      .run(JSON.stringify([PRE, OLD, EXTRA]));
    getDb()
      .prepare(
        "UPDATE pairwise_as_instance_authority_versions SET canonical_source_id = ?, accepted_legacy_source_aliases_json = ? WHERE declaration_version = '2'"
      )
      .run(OLD, JSON.stringify([EXTRA]));
    await assert.rejects(
      recordPairwiseAsInstanceAuthority({
        acceptedLegacySourceAliases: [PRE, OTHER],
        canonicalSourceId: NEW,
        declarationVersion: "1",
        internalInstanceId: "cin_gmail",
        subjectId: "owner-a",
      }),
      /conflicts with accepted declaration/
    );
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: NEW,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases,
      [PRE]
    );
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 1, "only the stale v2 row changes");
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0);
  } finally {
    closeDb();
  }
});

/**
 * Shared-alias legacy state, both backends: current row is declaration v1 on NEW with true v1 aliases
 * [PRE, OLD] and no v1 version row, while a v2 version row on NEW accepts [OLD, EXTRA] — OLD is shared
 * between versions, the normal renamed-source pattern. `exec` runs raw SQL with ? placeholders and
 * ?::jsonb for alias JSON, so one scenario drives SQLite and PostgreSQL.
 */
async function assertSharedAliasHeal(
  exec: (sql: string, params?: unknown[]) => Promise<void>,
  options: {
    isPostgres: boolean;
    installInsertRaceTrigger: () => Promise<void>;
    dropInsertRaceTrigger: () => Promise<void>;
    // PostgreSQL only: run the two concurrent heals behind a trigger barrier so both recordings
    // read the guess and attempt their CAS rewrite before either can land, with the first
    // recording the deterministic winner.
    runConcurrentHeals?: (
      record: (aliases: string[]) => Promise<void>
    ) => Promise<PromiseSettledResult<void>[]>;
  }
) {
  const seed = async (currentAliases: unknown[]) => {
    await exec("DELETE FROM pairwise_as_instance_authority_versions WHERE internal_instance_id = 'cin_gmail'");
    await exec(
      "UPDATE pairwise_as_instance_authority SET canonical_source_id = ?, declaration_version = '1', accepted_legacy_source_aliases_json = ?::jsonb WHERE internal_instance_id = 'cin_gmail'",
      [NEW, JSON.stringify(currentAliases)]
    );
    await exec(
      "INSERT INTO pairwise_as_instance_authority_versions(subject_id, internal_instance_id, canonical_source_id, declaration_version, accepted_legacy_source_aliases_json) VALUES('owner-a','cin_gmail',?,'2',?::jsonb)",
      [NEW, JSON.stringify([OLD, EXTRA])]
    );
  };
  const recordV1 = (aliases: string[]) =>
    recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: aliases,
      canonicalSourceId: NEW,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
  const readV1 = async () =>
    (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1"))?.acceptedLegacySourceAliases;

  // Record before any repair, pre-union current [PRE, OLD]: the fallback derivation is [PRE], yet the
  // true shared-alias declaration heals instead of conflicting. EXTRA, only v2's and absent from the
  // pre-union current row, still conflicts.
  await seed([PRE, OLD]);
  await assert.rejects(recordV1([PRE, OLD, EXTRA]), /conflicts with accepted declaration/);
  await recordV1([PRE, OLD]);
  assert.deepEqual(await readV1(), [PRE, OLD], "fallback heal records the shared alias");

  // Repair first, pre-union: subtraction materializes v1 as [PRE] (fail closed, OLD dropped because v2
  // also accounts for it) and unions the current row. Re-recording the true [PRE, OLD] then heals the
  // guessed row; after that heal, [PRE, OLD, EXTRA] conflicts again because the stored row no longer
  // matches the derivation.
  await seed([PRE, OLD]);
  assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 2, "materialized v1 plus unioned current");
  assert.deepEqual(await readV1(), [PRE], "repair materializes the fail-closed guess");
  assert.deepEqual(
    (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
    [PRE, OLD, EXTRA],
    "current row is the instance-wide union after repair"
  );
  await recordV1([PRE, OLD]);
  assert.deepEqual(await readV1(), [PRE, OLD], "re-recording heals the guessed row");
  await assert.rejects(recordV1([PRE, OLD, EXTRA]), /conflicts with accepted declaration/);
  assert.deepEqual(await readV1(), [PRE, OLD], "the healed row is unchanged by the conflict");

  // Materialized guess against a pre-union current row: EXTRA is not in the current row, so claiming
  // it for v1 conflicts even though the stored row is still the guess.
  await seed([PRE, OLD]);
  assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 2);
  await exec(
    "UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json = ?::jsonb WHERE internal_instance_id = 'cin_gmail'",
    [JSON.stringify([PRE, OLD])]
  );
  await assert.rejects(recordV1([PRE, OLD, EXTRA]), /conflicts with accepted declaration/);
  assert.deepEqual(await readV1(), [PRE]);

  // Post-union current [PRE, OLD, EXTRA]: the repair still materializes [PRE]. From that guess,
  // [PRE, OLD, EXTRA] also heals under the bounded rule — a post-union current row cannot distinguish
  // EXTRA (only v2's) from OLD (shared), and every claimed id is one the instance already accepts.
  // That is the stated relaxation; it cannot reach an id absent from the current row, and once healed
  // to the true [PRE, OLD] above, EXTRA conflicts again.
  await seed([PRE, OLD, EXTRA]);
  assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 1, "only the materialized v1 row");
  assert.deepEqual(await readV1(), [PRE], "post-union repair materializes the same guess");
  await recordV1([PRE, OLD, EXTRA]);
  assert.deepEqual(await readV1(), [PRE, OLD, EXTRA], "post-union EXTRA heals from the guess (bounded rule)");

  // Concurrent heal writers: two v1 recordings declaring different sets over the post-union guess
  // [PRE] must not both succeed; the CAS rewrite lets exactly one win and the loser conflicts.
  await seed([PRE, OLD, EXTRA]);
  assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 1, "only the materialized v1 row");
  assert.deepEqual(await readV1(), [PRE], "post-union guess before the concurrent heals");
  const outcomes = options.runConcurrentHeals
    ? await options.runConcurrentHeals(recordV1)
    : await Promise.allSettled([recordV1([PRE, OLD]), recordV1([PRE, EXTRA])]);
  const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
  const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
  assert.equal(fulfilled.length, 1, "exactly one concurrent heal succeeds");
  assert.equal(rejected.length, 1, "the other concurrent heal conflicts");
  assert.match(String((rejected[0] as PromiseRejectedResult).reason), /conflicts with accepted declaration/);
  if (options.runConcurrentHeals) {
    // Behind the barrier both writers read the guess [PRE] and attempted the CAS rewrite, and
    // the first writer is the deterministic winner. Without the CAS predicates the second
    // rewrite would overwrite the first, so either both would fulfil or the stored row would
    // be the second writer's set while the first conflicts; both fail these assertions.
    assert.equal(outcomes[0]?.status, "fulfilled", "the first heal behind the barrier wins");
    assert.equal(outcomes[1]?.status, "rejected", "the second heal behind the barrier conflicts");
    assert.deepEqual(await readV1(), [PRE, OLD], "the stored row is the first writer's declared set");
  } else {
    assert.deepEqual(
      await readV1(),
      outcomes[0]?.status === "fulfilled" ? [PRE, OLD] : [PRE, EXTRA],
      "the stored row is the winning writer's declared set"
    );
  }

  // Malformed sibling row: numeric/empty aliases in the v2 row are skipped by the derivation exactly
  // as the materialize inserts skip them, so they do not block healing v1's guess.
  await seed([PRE, OLD, EXTRA]);
  assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 1, "only the materialized v1 row");
  await exec(
    "UPDATE pairwise_as_instance_authority_versions SET accepted_legacy_source_aliases_json = ?::jsonb WHERE internal_instance_id = 'cin_gmail' AND declaration_version = '2'",
    [JSON.stringify([OLD, EXTRA, 123, ""])]
  );
  await recordV1([PRE, OLD]);
  assert.deepEqual(await readV1(), [PRE, OLD], "a malformed sibling row does not block the heal");

  // Malformed aliases in a version row, then align: the union must not poison the clean current
  // row with them on either backend, and normalize must clean the version row itself so
  // re-recording that version no longer throws malformed forever.
  await seed([PRE, OLD]);
  await exec(
    "UPDATE pairwise_as_instance_authority_versions SET accepted_legacy_source_aliases_json = ?::jsonb WHERE internal_instance_id = 'cin_gmail' AND declaration_version = '2'",
    [JSON.stringify([OLD, EXTRA, 123, ""])]
  );
  assert.equal(
    await alignPairwiseAuthorityVersionsWithCurrent(SCOPE),
    3,
    "materialized v1 plus unioned current plus cleaned v2"
  );
  assert.deepEqual(
    (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
    [PRE, OLD, EXTRA],
    "align does not union malformed version aliases into the current row"
  );
  assert.deepEqual(
    (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "2"))?.acceptedLegacySourceAliases,
    [OLD, EXTRA],
    "normalize cleans the malformed version row"
  );
  await recordPairwiseAsInstanceAuthority({
    acceptedLegacySourceAliases: [OLD, EXTRA],
    canonicalSourceId: NEW,
    declarationVersion: "2",
    internalInstanceId: "cin_gmail",
    subjectId: "owner-a",
  });

  // Post-insert race heal: the repair materializes its guess after the record check reads no v1 row
  // but before the record insert lands (a trigger stands in for that interleaving deterministically),
  // so the insert loses to the guess and only the post-insert heal can record the declaration.
  await seed([PRE, OLD, EXTRA]);
  await options.installInsertRaceTrigger();
  try {
    await recordV1([PRE, OLD]);
  } finally {
    await options.dropInsertRaceTrigger();
  }
  assert.deepEqual(await readV1(), [PRE, OLD], "the post-insert race heal records the declared set");

  // Malformed stored aliases, split so neither masks the other: a numeric-only and an empty-only
  // alias in the current row are never materialized into the guessed row and never cemented into the
  // current row. Both backends filter them out of the union/normalize inputs, so the current row
  // reads clean without a coerced "123" or "".
  for (const malformed of [123, ""] as const) {
    await seed([PRE, OLD, malformed]);
    assert.equal(
      await alignPairwiseAuthorityVersionsWithCurrent(SCOPE),
      2,
      "materialized v1 plus unioned current"
    );
    assert.deepEqual(await readV1(), [PRE], "malformed aliases are filtered from the materialized row");
    assert.deepEqual(
      (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
      [PRE, OLD, EXTRA],
      "the union drops the malformed alias instead of coercing or preserving it"
    );
  }
}

test("SQLite: a shared alias dropped by the repair heals on re-recording its version", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: OLD,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    await assertSharedAliasHeal(
      async (sql, params = []) => {
        getDb().prepare(sql.replaceAll("::jsonb", "")).run(...(params as never[]));
      },
      {
        isPostgres: false,
        installInsertRaceTrigger: async () => {
          getDb()
            .prepare(
              `CREATE TRIGGER pairwise_test_insert_race BEFORE INSERT ON pairwise_as_instance_authority_versions
                WHEN NEW.declaration_version = '1'
                  AND NEW.accepted_legacy_source_aliases_json <> '${JSON.stringify([PRE])}'
                BEGIN
                  INSERT INTO pairwise_as_instance_authority_versions(
                    subject_id, internal_instance_id, canonical_source_id, declaration_version,
                    accepted_legacy_source_aliases_json
                  ) VALUES(NEW.subject_id, NEW.internal_instance_id, NEW.canonical_source_id, '1', '${JSON.stringify([PRE])}')
                  ON CONFLICT(subject_id, internal_instance_id, declaration_version) DO NOTHING;
                END`
            )
            .run();
        },
        dropInsertRaceTrigger: async () => {
          getDb().prepare("DROP TRIGGER IF EXISTS pairwise_test_insert_race").run();
        },
      }
    );
  } finally {
    closeDb();
  }
});

test(
  "PostgreSQL: a shared alias dropped by the repair heals on re-recording its version",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 30000 },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl,
        databaseName: `pdpp_test_pairwise_shared_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [PRE],
            canonicalSourceId: OLD,
            declarationVersion: "1",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          await assertSharedAliasHeal(
            async (sql, params = []) => {
              let index = 0;
              await postgresQuery(sql.replaceAll("?", () => `$${++index}`), params);
            },
            {
              isPostgres: true,
              installInsertRaceTrigger: async () => {
                await postgresQuery(
                  `CREATE OR REPLACE FUNCTION pairwise_test_insert_race() RETURNS trigger AS $$
                   BEGIN
                     INSERT INTO pairwise_as_instance_authority_versions(
                       subject_id, internal_instance_id, canonical_source_id, declaration_version,
                       accepted_legacy_source_aliases_json
                     ) VALUES(NEW.subject_id, NEW.internal_instance_id, NEW.canonical_source_id, '1', '${JSON.stringify([PRE])}'::jsonb)
                     ON CONFLICT(subject_id, internal_instance_id, declaration_version) DO NOTHING;
                     RETURN NEW;
                   END;
                   $$ LANGUAGE plpgsql`
                );
                await postgresQuery(
                  `CREATE TRIGGER pairwise_test_insert_race BEFORE INSERT ON pairwise_as_instance_authority_versions
                     FOR EACH ROW
                     WHEN (NEW.declaration_version = '1'
                       AND NEW.accepted_legacy_source_aliases_json <> '${JSON.stringify([PRE])}'::jsonb)
                     EXECUTE FUNCTION pairwise_test_insert_race()`
                );
              },
              dropInsertRaceTrigger: async () => {
                await postgresQuery(
                  "DROP TRIGGER IF EXISTS pairwise_test_insert_race ON pairwise_as_instance_authority_versions"
                );
                await postgresQuery("DROP FUNCTION IF EXISTS pairwise_test_insert_race()");
              },
              runConcurrentHeals: async (record) => {
                // Barrier: a BEFORE UPDATE trigger parks the first heal rewrite on an advisory
                // lock this test holds. The second recording reads the guess [PRE] and attempts
                // its CAS rewrite, which waits on the first rewrite's row lock. Both count as
                // lock waits. Releasing the lock lets the first rewrite land; the second then
                // re-checks its CAS predicate against the healed row and must lose.
                await postgresQuery(
                  `CREATE OR REPLACE FUNCTION pairwise_test_heal_barrier() RETURNS trigger AS $$
                   BEGIN
                     IF OLD.accepted_legacy_source_aliases_json = '${JSON.stringify([PRE])}'::jsonb
                        AND NEW.accepted_legacy_source_aliases_json <> OLD.accepted_legacy_source_aliases_json THEN
                       PERFORM pg_advisory_xact_lock(874531);
                     END IF;
                     RETURN NEW;
                   END;
                   $$ LANGUAGE plpgsql`
                );
                await postgresQuery(
                  `CREATE TRIGGER pairwise_test_heal_barrier BEFORE UPDATE ON pairwise_as_instance_authority_versions
                     FOR EACH ROW EXECUTE FUNCTION pairwise_test_heal_barrier()`
                );
                const waitForBlockedHeals = async (expected: number) => {
                  let blocked = 0;
                  for (let attempt = 0; attempt < 250; attempt += 1) {
                    const activity = await postgresQuery<{ count: number }>(
                      `SELECT count(*)::int AS count FROM pg_stat_activity
                        WHERE datname = current_database() AND wait_event_type = 'Lock'
                          AND query LIKE '%UPDATE pairwise_as_instance_authority_versions%'`
                    );
                    blocked = activity.rows[0]?.count ?? 0;
                    if (blocked >= expected) break;
                    await new Promise((resolve) => setTimeout(resolve, 20));
                  }
                  assert.equal(blocked, expected, `${expected} heal rewrite(s) parked at the barrier`);
                };
                let first: Promise<PromiseSettledResult<void>[]> | undefined;
                let second: Promise<PromiseSettledResult<void>[]> | undefined;
                try {
                  await withPostgresTransaction(async (client) => {
                    await client.query("SELECT pg_advisory_xact_lock(874531)");
                    first = Promise.allSettled([record([PRE, OLD])]);
                    await waitForBlockedHeals(1);
                    second = Promise.allSettled([record([PRE, EXTRA])]);
                    await waitForBlockedHeals(2);
                  });
                  assert.ok(first && second);
                  const [firstOutcome] = await first;
                  const [secondOutcome] = await second;
                  assert.ok(firstOutcome && secondOutcome);
                  return [firstOutcome, secondOutcome];
                } finally {
                  // On a wait failure the holder transaction has rolled back, releasing the
                  // advisory lock; settle started heals before dropping the trigger so they
                  // cannot race teardown or mask the original failure.
                  await Promise.allSettled([first, second].filter((outcome) => outcome !== undefined));
                  await postgresQuery(
                    "DROP TRIGGER IF EXISTS pairwise_test_heal_barrier ON pairwise_as_instance_authority_versions"
                  );
                  await postgresQuery("DROP FUNCTION IF EXISTS pairwise_test_heal_barrier()");
                }
              },
            }
          );
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);

test(
  "PostgreSQL: the second current-row union picks up a version row recorded during the align",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 30000 },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl,
        databaseName: `pdpp_test_pairwise_reunion_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [PRE],
            canonicalSourceId: NEW,
            declarationVersion: "1",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          // A stale v1 row the normalize step must rewrite; a trigger records a v2 row with alias
          // OTHER as that rewrite lands, standing in for a concurrent record after the first union.
          // Only the second union can bring OTHER into the current row within this align.
          await postgresQuery(
            `UPDATE pairwise_as_instance_authority_versions
                SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb
              WHERE internal_instance_id = 'cin_gmail' AND declaration_version = '1'`,
            [OLD, JSON.stringify([PRE])]
          );
          await postgresQuery(
            `CREATE OR REPLACE FUNCTION pairwise_test_reunion() RETURNS trigger AS $$
             BEGIN
               INSERT INTO pairwise_as_instance_authority_versions(
                 subject_id, internal_instance_id, canonical_source_id, declaration_version,
                 accepted_legacy_source_aliases_json
               ) VALUES('owner-a', 'cin_gmail', '${NEW}', '2', '${JSON.stringify([OTHER])}'::jsonb)
               ON CONFLICT(subject_id, internal_instance_id, declaration_version) DO NOTHING;
               RETURN NEW;
             END;
             $$ LANGUAGE plpgsql`
          );
          await postgresQuery(
            `CREATE TRIGGER pairwise_test_reunion AFTER UPDATE ON pairwise_as_instance_authority_versions
               FOR EACH ROW WHEN (NEW.declaration_version = '1')
               EXECUTE FUNCTION pairwise_test_reunion()`
          );
          try {
            await alignPairwiseAuthorityVersionsWithCurrent(SCOPE);
          } finally {
            await postgresQuery(
              "DROP TRIGGER IF EXISTS pairwise_test_reunion ON pairwise_as_instance_authority_versions"
            );
            await postgresQuery("DROP FUNCTION IF EXISTS pairwise_test_reunion()");
          }
          assert.deepEqual(
            (await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a"))?.acceptedLegacySourceAliases,
            [PRE, OLD, OTHER],
            "the second union brings the concurrently recorded version's alias into the current row"
          );
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);

test(
  "PostgreSQL: a heal committing during normalize is not clobbered, and a lost-race retry keeps a differing canonical",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 30000 },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl,
        databaseName: `pdpp_test_pairwise_heal_normalize_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        let alignOutcome: Promise<PromiseSettledResult<number>[]> | undefined;
        let recordOutcome: Promise<PromiseSettledResult<void>[]> | undefined;
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [PRE],
            canonicalSourceId: OLD,
            declarationVersion: "1",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          // Current row on NEW (declaration v2, so align's materialize step does not touch the
          // v1 row), v1 stale on OLD with guess aliases [PRE], v2 accepting [OLD, EXTRA].
          await postgresQuery(
            `UPDATE pairwise_as_instance_authority
                SET canonical_source_id = $1, declaration_version = '2',
                    accepted_legacy_source_aliases_json = $2::jsonb
              WHERE internal_instance_id = 'cin_gmail'`,
            [NEW, JSON.stringify([PRE, OLD, EXTRA])]
          );
          await postgresQuery(
            `INSERT INTO pairwise_as_instance_authority_versions(
               subject_id, internal_instance_id, canonical_source_id, declaration_version,
               accepted_legacy_source_aliases_json
             ) VALUES('owner-a', 'cin_gmail', $1, '2', $2::jsonb)`,
            [NEW, JSON.stringify([OLD, EXTRA])]
          );
          const waitForBlockedUpdate = async (pattern: string) => {
            let blocked = 0;
            for (let attempt = 0; attempt < 250; attempt += 1) {
              const activity = await postgresQuery<{ count: number }>(
                `SELECT count(*)::int AS count FROM pg_stat_activity
                  WHERE datname = current_database() AND wait_event_type = 'Lock'
                    AND query LIKE $1`,
                [pattern]
              );
              blocked = activity.rows[0]?.count ?? 0;
              if (blocked >= 1) break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assert.equal(blocked, 1, "the update is parked on the held row lock");
          };

          // Heal during normalize: the holder transaction heals v1 to [PRE, EXTRA] but does not
          // commit until align's normalize (whose merged snapshot still sees stale OLD/[PRE],
          // merging to [PRE, OLD]) is parked on the v1 row lock. A BEFORE UPDATE trigger cannot
          // force this ordering, because it fires only after normalize holds the row lock, so
          // the heal could never commit first; holding the lock in the heal transaction can.
          // Normalize must skip the healed row instead of reverting it to [PRE, OLD].
          await withPostgresTransaction(async (client) => {
            await client.query(
              `UPDATE pairwise_as_instance_authority_versions
                  SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb
                WHERE internal_instance_id = 'cin_gmail' AND declaration_version = '1'`,
              [NEW, JSON.stringify([PRE, EXTRA])]
            );
            alignOutcome = Promise.allSettled([alignPairwiseAuthorityVersionsWithCurrent(SCOPE)]);
            await waitForBlockedUpdate("%UPDATE pairwise_as_instance_authority_versions v%");
          });
          assert.ok(alignOutcome);
          const [alignResult] = await alignOutcome;
          assert.equal(alignResult?.status, "fulfilled");
          assert.equal(
            (alignResult as PromiseFulfilledResult<number>).value,
            0,
            "normalize skips the row a concurrent heal already rewrote"
          );
          const healed = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1");
          assert.equal(healed?.canonicalSourceId, NEW);
          assert.deepEqual(
            healed?.acceptedLegacySourceAliases,
            [PRE, EXTRA],
            "the committed heal survives the normalize that started before it"
          );

          // Lost-race retry with a differing canonical: reset v1 to the stale guess, then a
          // holder rewrites its canonical to OTHER (aliases still guess-shaped [PRE]) and holds
          // the lock while a recording of [PRE, OLD] parks in its CAS rewrite. When the holder
          // commits, the CAS loses; the retry must conflict rather than overwrite OTHER.
          await postgresQuery(
            `UPDATE pairwise_as_instance_authority_versions
                SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb
              WHERE internal_instance_id = 'cin_gmail' AND declaration_version = '1'`,
            [NEW, JSON.stringify([PRE])]
          );
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority SET declaration_version = '1' WHERE internal_instance_id = 'cin_gmail'"
          );
          await withPostgresTransaction(async (client) => {
            await client.query(
              `UPDATE pairwise_as_instance_authority_versions
                  SET canonical_source_id = $1
                WHERE internal_instance_id = 'cin_gmail' AND declaration_version = '1'`,
              [OTHER]
            );
            recordOutcome = Promise.allSettled([
              recordPairwiseAsInstanceAuthority({
                acceptedLegacySourceAliases: [PRE, OLD],
                canonicalSourceId: NEW,
                declarationVersion: "1",
                internalInstanceId: "cin_gmail",
                subjectId: "owner-a",
              }),
            ]);
            await waitForBlockedUpdate("%UPDATE pairwise_as_instance_authority_versions%SET canonical_source_id%");
          });
          assert.ok(recordOutcome);
          const [recordResult] = await recordOutcome;
          assert.equal(recordResult?.status, "rejected", "the retry conflicts instead of dropping OTHER");
          assert.match(
            String((recordResult as PromiseRejectedResult).reason),
            /conflicts with accepted declaration/
          );
          const retained = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1");
          assert.equal(retained?.canonicalSourceId, OTHER, "the differing canonical is preserved");
          assert.deepEqual(retained?.acceptedLegacySourceAliases, [PRE]);
        } finally {
          // Settle any started align/record (holder lock already released by commit or
          // rollback) before closing storage, so a wait failure cannot race teardown.
          await Promise.allSettled(
            [alignOutcome, recordOutcome].filter((outcome) => outcome !== undefined)
          );
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);

test("SQLite: first heal conflicts when the version row already carries a differing canonical", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: OTHER,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    getDb()
      .prepare(
        "UPDATE pairwise_as_instance_authority SET canonical_source_id = ?, declaration_version = '2', accepted_legacy_source_aliases_json = ? WHERE internal_instance_id = 'cin_gmail'"
      )
      .run(NEW, JSON.stringify([PRE, OLD, EXTRA]));
    getDb()
      .prepare(
        "INSERT INTO pairwise_as_instance_authority_versions(subject_id, internal_instance_id, canonical_source_id, declaration_version, accepted_legacy_source_aliases_json) VALUES('owner-a', 'cin_gmail', ?, '2', ?)"
      )
      .run(NEW, JSON.stringify([OLD, EXTRA]));
    await assert.rejects(
      recordPairwiseAsInstanceAuthority({
        acceptedLegacySourceAliases: [PRE, OLD],
        canonicalSourceId: NEW,
        declarationVersion: "1",
        internalInstanceId: "cin_gmail",
        subjectId: "owner-a",
      }),
      /conflicts with accepted declaration/
    );
    const retained = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1");
    assert.equal(retained?.canonicalSourceId, OTHER, "the differing canonical is not dropped on first heal");
    assert.deepEqual(retained?.acceptedLegacySourceAliases, [PRE]);
  } finally {
    closeDb();
  }
});

test("SQLite: non-array and non-JSON stored aliases are skipped by align, never cemented as a source id", async () => {
  for (const malformed of ['{"x":"evil"}', '"evil"', 'evil-not-json']) {
    initDb(":memory:");
    try {
      await recordPairwiseAsInstanceAuthority({
        acceptedLegacySourceAliases: [PRE],
        canonicalSourceId: NEW,
        declarationVersion: "1",
        internalInstanceId: "cin_gmail",
        subjectId: "owner-a",
      });
      getDb()
        .prepare("UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json = ?")
        .run(malformed);
      getDb()
        .prepare("UPDATE pairwise_as_instance_authority_versions SET accepted_legacy_source_aliases_json = ?")
        .run(malformed);
      await alignPairwiseAuthorityVersionsWithCurrent(SCOPE);
      const current = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a");
      assert.ok(!(current?.acceptedLegacySourceAliases ?? []).includes("evil"));
      const version = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1");
      assert.ok(!(version?.acceptedLegacySourceAliases ?? []).includes("evil"));
    } finally {
      closeDb();
    }
  }
});

test(
  "PostgreSQL: non-array stored aliases do not abort align, and a source move during the current union is not overwritten",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 30000 },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl,
        databaseName: `pdpp_test_pairwise_union_move_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        let alignOutcome: Promise<PromiseSettledResult<number>[]> | undefined;
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [PRE],
            canonicalSourceId: NEW,
            declarationVersion: "2",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          await postgresQuery(
            `INSERT INTO pairwise_as_instance_authority_versions(
               subject_id, internal_instance_id, canonical_source_id, declaration_version,
               accepted_legacy_source_aliases_json
             ) VALUES('owner-a', 'cin_gmail', $1, '1', $2::jsonb)`,
            [OLD, JSON.stringify([PRE])]
          );
          // Non-array top levels on both rows must be skipped, not abort the align.
          for (const malformed of ['{"x":"evil"}', '"evil"']) {
            await postgresQuery(
              "UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json = $1::jsonb",
              [malformed]
            );
            await postgresQuery(
              "UPDATE pairwise_as_instance_authority_versions SET accepted_legacy_source_aliases_json = $1::jsonb WHERE declaration_version = '1'",
              [malformed]
            );
            await alignPairwiseAuthorityVersionsWithCurrent(SCOPE);
            const current = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a");
            assert.ok(!(current?.acceptedLegacySourceAliases ?? []).includes("evil"));
          }
          // Reset to a unionable state, then hold a source move (NEW -> OTHER, retaining
          // NEW as a legacy alias) uncommitted while align's current-row union parks on
          // the row lock. The stale union must be skipped and retried against the moved
          // row, so NEW survives as an accepted alias.
          await postgresQuery(
            `UPDATE pairwise_as_instance_authority
                SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb
              WHERE internal_instance_id = 'cin_gmail'`,
            [NEW, JSON.stringify([PRE])]
          );
          await postgresQuery(
            `UPDATE pairwise_as_instance_authority_versions
                SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb
              WHERE internal_instance_id = 'cin_gmail' AND declaration_version = '1'`,
            [OLD, JSON.stringify([PRE])]
          );
          await withPostgresTransaction(async (client) => {
            await client.query(
              `UPDATE pairwise_as_instance_authority
                  SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb
                WHERE internal_instance_id = 'cin_gmail'`,
              [OTHER, JSON.stringify([PRE, NEW])]
            );
            alignOutcome = Promise.allSettled([alignPairwiseAuthorityVersionsWithCurrent(SCOPE)]);
            // pg_stat_activity keeps only the first 1024 bytes of a query, which ends before the
            // UPDATE in this long CTE, so match the merged step's own pre-image select instead.
            let blocked = 0;
            for (let attempt = 0; attempt < 250; attempt += 1) {
              const activity = await postgresQuery<{ count: number }>(
                `SELECT count(*)::int AS count FROM pg_stat_activity
                  WHERE datname = current_database() AND wait_event_type = 'Lock'
                    AND query LIKE '%a.canonical_source_id AS pre_canonical%'`
              );
              blocked = activity.rows[0]?.count ?? 0;
              if (blocked >= 1) break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assert.equal(blocked, 1, "the current union is parked on the held row lock");
          });
          assert.ok(alignOutcome);
          const [alignResult] = await alignOutcome;
          assert.equal(alignResult?.status, "fulfilled");
          const current = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a");
          assert.equal(current?.canonicalSourceId, OTHER);
          assert.ok(
            current?.acceptedLegacySourceAliases.includes(NEW),
            "the retried union keeps the id the concurrent move retained"
          );
          assert.ok(current?.acceptedLegacySourceAliases.includes(PRE));
          // OLD is supplied only by the version row's canonical id, which the held move
          // did not retain: it reaches the current row only if the union re-runs against
          // the moved row, so a skipped union that is never re-run leaves it absent.
          assert.deepEqual(
            current?.acceptedLegacySourceAliases,
            [PRE, OLD, NEW],
            "the retried union merges the version row's canonical id into the moved row"
          );
        } finally {
          await Promise.allSettled([alignOutcome].filter((outcome) => outcome !== undefined));
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);

test(
  "PostgreSQL: one busy row past its retry bound does not block healing another row, and only it is named",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 30000 },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl,
        databaseName: `pdpp_test_pairwise_busy_row_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          // Both rows are the stale-move state: current on NEW with only PRE, version 1 still
          // on OLD with only PRE, so each needs the union (current gains OLD) and the version
          // normalize (version follows NEW, keeping OLD as an alias).
          for (const [subjectId, internalInstanceId] of [
            ["owner-a", "cin_gmail"],
            ["owner-b", "cin_busy"],
          ] as const) {
            await recordPairwiseAsInstanceAuthority({
              acceptedLegacySourceAliases: [PRE],
              canonicalSourceId: OLD,
              declarationVersion: "1",
              internalInstanceId,
              subjectId,
            });
          }
          await postgresQuery(
            "UPDATE pairwise_as_instance_authority SET canonical_source_id = $1",
            [NEW]
          );
          // Deterministically keep row A busy: every current-row union update of A is skipped
          // (BEFORE UPDATE returning NULL), while the counter proves how often it was tried.
          // Row B is untouched by the trigger and must heal through both unions and the
          // normalize in between, even though A never finishes.
          await postgresQuery("CREATE TABLE pairwise_test_busy_attempts (attempt int)");
          await postgresQuery(
            `CREATE FUNCTION pairwise_test_skip_busy() RETURNS trigger AS $$
             BEGIN
               INSERT INTO pairwise_test_busy_attempts VALUES (1);
               RETURN NULL;
             END;
             $$ LANGUAGE plpgsql`
          );
          await postgresQuery(
            `CREATE TRIGGER pairwise_test_skip_busy
               BEFORE UPDATE ON pairwise_as_instance_authority
               FOR EACH ROW WHEN (OLD.subject_id = 'owner-b')
               EXECUTE FUNCTION pairwise_test_skip_busy()`
          );
          await assert.rejects(
            alignPairwiseAuthorityVersionsWithCurrent(SCOPE),
            (error: unknown) => {
              const message = String(error);
              assert.match(message, /Pairwise authority align incomplete/);
              assert.ok(
                message.includes("owner-b/cin_busy"),
                "the incomplete error names the busy row"
              );
              assert.ok(
                !message.includes("owner-a/cin_gmail"),
                "the incomplete error does not name the row that healed"
              );
              return true;
            }
          );
          const healedCurrent = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a");
          assert.equal(healedCurrent?.canonicalSourceId, NEW);
          assert.deepEqual(
            healedCurrent?.acceptedLegacySourceAliases,
            [PRE, OLD],
            "the unbusy row's current row is healed despite the busy row"
          );
          const healedVersion = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1");
          assert.equal(
            healedVersion?.canonicalSourceId,
            NEW,
            "the unbusy row's version row follows the moved source despite the busy row"
          );
          assert.deepEqual(healedVersion?.acceptedLegacySourceAliases, [PRE, OLD]);
          const busyCurrent = await readPairwiseAsInstanceAuthority("cin_busy", "owner-b");
          assert.equal(busyCurrent?.canonicalSourceId, NEW);
          assert.deepEqual(
            busyCurrent?.acceptedLegacySourceAliases,
            [PRE],
            "the busy row's current row is left for a later align, not half-unioned"
          );
          const attempts = await postgresQuery<{ count: number }>(
            "SELECT count(*)::int AS count FROM pairwise_test_busy_attempts"
          );
          assert.equal(
            attempts.rows[0]?.count,
            22,
            "each of the two unions tried the busy row once install-wide plus its 10 per-row retries"
          );
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);

test(
  "PostgreSQL: a row skipped by the first union is unioned by the per-row retry, before the second union",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 30000 },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl,
        databaseName: `pdpp_test_pairwise_retry_pin_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        let alignOutcome: Promise<PromiseSettledResult<number>[]> | undefined;
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          await recordPairwiseAsInstanceAuthority({
            acceptedLegacySourceAliases: [PRE],
            canonicalSourceId: NEW,
            declarationVersion: "2",
            internalInstanceId: "cin_gmail",
            subjectId: "owner-a",
          });
          await postgresQuery(
            `INSERT INTO pairwise_as_instance_authority_versions(
               subject_id, internal_instance_id, canonical_source_id, declaration_version,
               accepted_legacy_source_aliases_json
             ) VALUES('owner-a', 'cin_gmail', $1, '1', $2::jsonb)`,
            [OLD, JSON.stringify([PRE])]
          );
          // Capture the current row's aliases at the moment the version normalize rewrites a
          // version row: that is the state between the first union (with its per-row retries)
          // and the second union, so it pins the retry itself rather than the second union
          // healing a dropped row afterwards.
          await postgresQuery("CREATE TABLE pairwise_test_between_unions (aliases jsonb)");
          await postgresQuery(
            `CREATE FUNCTION pairwise_test_capture_current() RETURNS trigger AS $$
             BEGIN
               INSERT INTO pairwise_test_between_unions
                 SELECT accepted_legacy_source_aliases_json
                   FROM pairwise_as_instance_authority
                  WHERE subject_id = 'owner-a' AND internal_instance_id = 'cin_gmail';
               RETURN NEW;
             END;
             $$ LANGUAGE plpgsql`
          );
          await postgresQuery(
            `CREATE TRIGGER pairwise_test_capture_current
               BEFORE UPDATE ON pairwise_as_instance_authority_versions
               FOR EACH ROW EXECUTE FUNCTION pairwise_test_capture_current()`
          );
          // Hold a source move (NEW -> OTHER, retaining NEW as a legacy alias) uncommitted
          // while align's first current-row union parks on the row lock, so that union's stale
          // snapshot is skipped when the move commits. OLD is supplied only by version 1's
          // canonical id, which the move did not retain: it can be in the captured aliases
          // only if the per-row retry re-ran the union against the moved row.
          await withPostgresTransaction(async (client) => {
            await client.query(
              `UPDATE pairwise_as_instance_authority
                  SET canonical_source_id = $1, accepted_legacy_source_aliases_json = $2::jsonb
                WHERE internal_instance_id = 'cin_gmail'`,
              [OTHER, JSON.stringify([PRE, NEW])]
            );
            alignOutcome = Promise.allSettled([alignPairwiseAuthorityVersionsWithCurrent(SCOPE)]);
            let blocked = 0;
            for (let attempt = 0; attempt < 250; attempt += 1) {
              const activity = await postgresQuery<{ count: number }>(
                `SELECT count(*)::int AS count FROM pg_stat_activity
                  WHERE datname = current_database() AND wait_event_type = 'Lock'
                    AND query LIKE '%a.canonical_source_id AS pre_canonical%'`
              );
              blocked = activity.rows[0]?.count ?? 0;
              if (blocked >= 1) break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assert.equal(blocked, 1, "the first union is parked on the held row lock");
          });
          assert.ok(alignOutcome);
          const [alignResult] = await alignOutcome;
          assert.equal(alignResult?.status, "fulfilled");
          const captured = await postgresQuery<{ aliases: string[] }>(
            "SELECT aliases FROM pairwise_test_between_unions"
          );
          assert.ok(captured.rows.length >= 1, "the normalize captured the between-unions state");
          for (const row of captured.rows) {
            assert.deepEqual(
              row.aliases,
              [PRE, OLD, NEW],
              "the retry already unioned the skipped row before the second union ran"
            );
          }
          const current = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a");
          assert.equal(current?.canonicalSourceId, OTHER);
          assert.deepEqual(current?.acceptedLegacySourceAliases, [PRE, OLD, NEW]);
        } finally {
          await Promise.allSettled([alignOutcome].filter((outcome) => outcome !== undefined));
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);

test("SQLite: malformed current aliases with no version row materialize as an empty alias list", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: NEW,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    // No version row, so align's materialize insert runs over the malformed current aliases:
    // its own json_each must be guarded, or expanding 'evil-not-json' aborts the align.
    getDb().prepare("DELETE FROM pairwise_as_instance_authority_versions").run();
    getDb()
      .prepare("UPDATE pairwise_as_instance_authority SET accepted_legacy_source_aliases_json = 'evil-not-json'")
      .run();
    assert.equal(
      await alignPairwiseAuthorityVersionsWithCurrent(SCOPE),
      2,
      "the materialized version row plus the current row rewritten to the empty alias list"
    );
    const materialized = getDb()
      .prepare(
        "SELECT canonical_source_id, accepted_legacy_source_aliases_json FROM pairwise_as_instance_authority_versions WHERE declaration_version = '1'"
      )
      .get() as
      | { accepted_legacy_source_aliases_json: string; canonical_source_id: string }
      | undefined;
    assert.equal(materialized?.canonical_source_id, NEW);
    assert.equal(
      materialized?.accepted_legacy_source_aliases_json,
      "[]",
      "malformed current aliases materialize as no aliases, never cemented"
    );
    const current = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a");
    assert.equal(current?.canonicalSourceId, NEW);
    assert.deepEqual(current?.acceptedLegacySourceAliases, []);
  } finally {
    closeDb();
  }
});

test("SQLite: a malformed other-version row does not abort the materialize EXISTS guard", async () => {
  initDb(":memory:");
  try {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: [PRE],
      canonicalSourceId: OLD,
      declarationVersion: "1",
      internalInstanceId: "cin_gmail",
      subjectId: "owner-a",
    });
    // Current row is on version 2 with no version-2 row, so the materialize insert runs and
    // its NOT EXISTS check expands the other version's aliases; version 1's are malformed,
    // so that json_each must be guarded or the align aborts on 'evil-not-json'.
    getDb()
      .prepare(
        "UPDATE pairwise_as_instance_authority SET canonical_source_id = ?, declaration_version = '2', accepted_legacy_source_aliases_json = ? WHERE internal_instance_id = 'cin_gmail'"
      )
      .run(NEW, JSON.stringify([PRE, EXTRA]));
    getDb()
      .prepare("UPDATE pairwise_as_instance_authority_versions SET accepted_legacy_source_aliases_json = 'evil-not-json'")
      .run();
    assert.equal(
      await alignPairwiseAuthorityVersionsWithCurrent(SCOPE),
      3,
      "materialized version 2, current row unioned, and version 1 normalized"
    );
    const materialized = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "2");
    assert.equal(materialized?.canonicalSourceId, NEW);
    assert.deepEqual(
      materialized?.acceptedLegacySourceAliases,
      [PRE, EXTRA],
      "the materialized row keeps the current aliases the malformed row never claimed"
    );
    const current = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a");
    assert.equal(current?.canonicalSourceId, NEW);
    assert.deepEqual(
      current?.acceptedLegacySourceAliases,
      [PRE, OLD, EXTRA],
      "the current row gains version 1's canonical id despite its malformed aliases"
    );
    const version = await readPairwiseAsInstanceAuthority("cin_gmail", "owner-a", "1");
    assert.equal(version?.canonicalSourceId, NEW);
    assert.deepEqual(version?.acceptedLegacySourceAliases, [OLD]);
  } finally {
    closeDb();
  }
});
