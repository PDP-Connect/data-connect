// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A connector whose source id moved before moves covered retained declaration versions keeps a version row on the
// old id. Every grant for that instance then fails its source check, so an app reading through the grant gets no
// instance bindings and every read is refused. These tests pin the repair on both storage backends and show the
// backfill recovers once it runs the repair.

import assert from "node:assert/strict";
import test from "node:test";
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
    assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 1);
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
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 1);
          await assertRepaired();
          assert.equal(await alignPairwiseAuthorityVersionsWithCurrent(SCOPE), 0);
          await assertRepaired();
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
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  }
);
