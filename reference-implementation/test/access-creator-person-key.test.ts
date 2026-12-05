// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A writer that creates a grant or package takes the person's access key shared before it writes anything, and checks
 * under the key that the person is not removed or paused (`server/access-keys.ts`). Two orders against a person-wide
 * removal (which takes the key exclusive, then collects what to end):
 *
 *   - creation first: the removal waits at the key until the creation commits, then ends what it created;
 *   - removal first: the creation is refused (`person_cannot_approve`, 403) and writes nothing.
 *
 * Without the key, a package created while the removal is running is missed by the removal's collection and keeps live
 * tokens for a removed person. The creation is the real `createHostedMcpGrantPackage`, paused after its rows are
 * written; the removal is the real `changePersonAccess`. Requires PDPP_TEST_POSTGRES_URL for the ordering test.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

import { __setAfterHostedPackageInsertForTest, approveGrant, createHostedMcpGrantPackage } from "../server/auth.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { codeToStatus } from "../server/routes/ref-error-status.ts";
import { changePersonAccess, createPeopleStore } from "../server/stores/people-store.ts";
import {
  closeStorage,
  OAUTH_CLIENT_ID,
  openStorage,
  packageCreationArguments,
  rows,
  seedBase,
  seedInstances,
  startReviewedConsent,
  type StorageSpec,
} from "./helpers/auth-kill-fixture.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const MEMBER = "owner_local";
const ADMIN = "admin_for_creator_test";

async function seedPeople(): Promise<{ memberPersonId: string }> {
  const people = createPeopleStore();
  await people.createPerson({ isAdmin: true, name: "Admin", signInName: null, subjectId: ADMIN, verifier: null });
  const member = await people.createPerson({
    isAdmin: false,
    name: "Member",
    signInName: null,
    subjectId: MEMBER,
    verifier: null,
  });
  return { memberPersonId: member.personId };
}

async function liveRowsFor(spec: StorageSpec): Promise<{ grants: number; packages: number; tokens: number }> {
  const count = async (table: string, live: string) =>
    Number(
      (await rows<{ n: number | string }>(spec, `SELECT COUNT(*) AS n FROM ${table} WHERE subject_id = ? AND ${live}`, [MEMBER]))[0]
        ?.n
    );
  return {
    grants: await count("grants", "status = 'active'"),
    packages: await count("grant_packages", "status = 'active'"),
    tokens: await count("tokens", "revoked = FALSE"),
  };
}

async function waitUntilRemovalBlockedOnAdvisoryLock(): Promise<void> {
  const until = Date.now() + 10_000;
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: Poll until the database shows the removal waiting.
    const waiting = await postgresQuery<{ locktype: string }>(
      "SELECT locktype FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()"
    );
    if (waiting.rows.length) {
      assert.deepEqual(
        waiting.rows.map((row) => row.locktype),
        ["advisory"],
        "the removal must wait for the person's key"
      );
      return;
    }
    assert.ok(Date.now() < until, "the removal never blocked behind the paused package creation");
    await setTimeout(10);
  }
}

test("person_cannot_approve is a 403", () => {
  assert.equal(codeToStatus.person_cannot_approve, 403);
});

test("Postgres: a package created while the person is removed is ended by the removal, with no live token left", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: `pdpp_test_creator_first_${process.pid}`,
    },
    async (pgUrl) => {
      const spec: StorageSpec = { backend: "postgres", pgUrl, sqlitePath: ":memory:" };
      await openStorage(spec);
      try {
        await seedBase();
        const { memberPersonId } = await seedPeople();
        const instanceIds = await seedInstances(spec, "creator_first", 2);

        let reached: () => void = () => undefined;
        const atInsert = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        __setAfterHostedPackageInsertForTest(async () => {
          reached();
          await released;
        });
        const creating = createHostedMcpGrantPackage(packageCreationArguments(instanceIds, OAUTH_CLIENT_ID));
        creating.catch(() => undefined);
        await atInsert;
        __setAfterHostedPackageInsertForTest(null);

        const removing = changePersonAccess({
          action: "remove",
          actorSubject: ADMIN,
          targetPersonId: memberPersonId,
        });
        removing.catch(() => undefined);
        await waitUntilRemovalBlockedOnAdvisoryLock();

        release();
        const created = await creating;
        assert.ok(created.package_id, "the creation, which got the key first, commits");
        assert.equal((await removing).kind, "changed");

        assert.deepEqual(await liveRowsFor(spec), { grants: 0, packages: 0, tokens: 0 });
      } finally {
        __setAfterHostedPackageInsertForTest(null);
        await closeStorage(spec);
      }
    }
  );
});

for (const backend of ["sqlite", "postgres"] as const) {
  for (const action of ["remove", "pause"] as const) {
    test(`${backend}: after ${action === "remove" ? "a removal" : "a pause"}, a package creation and a grant approval are refused and write nothing`, {
      skip: backend === "postgres" && !POSTGRES_URL ? "PDPP_TEST_POSTGRES_URL unset" : false,
    }, async () => {
      const run = async (spec: StorageSpec) => {
        await openStorage(spec);
        try {
          await seedBase();
          const { memberPersonId } = await seedPeople();
          const instanceIds = await seedInstances(spec, `after_${action}`, 2);
          const reviewed = await startReviewedConsent(spec);

          const before = await rows<{ n: number | string }>(spec, "SELECT COUNT(*) AS n FROM tokens");
          assert.equal(
            (await changePersonAccess({ action, actorSubject: ADMIN, targetPersonId: memberPersonId })).kind,
            "changed"
          );

          await assert.rejects(
            () => createHostedMcpGrantPackage(packageCreationArguments(instanceIds, OAUTH_CLIENT_ID)),
            (error: { code?: string }) => error.code === "person_cannot_approve"
          );
          await assert.rejects(
            () =>
              approveGrant(reviewed.deviceCode, MEMBER, { approval_review_revision: reviewed.reviewRevision }),
            (error: { code?: string }) => error.code === "person_cannot_approve"
          );

          assert.deepEqual(await liveRowsFor(spec), { grants: 0, packages: 0, tokens: 0 });
          const after = await rows<{ n: number | string }>(spec, "SELECT COUNT(*) AS n FROM tokens");
          assert.equal(Number(after[0]?.n), Number(before[0]?.n), "a refused approval inserts no token");
        } finally {
          await closeStorage(spec);
        }
      };
      if (backend === "sqlite") {
        await run({ backend: "sqlite", sqlitePath: ":memory:" });
        return;
      }
      assert.ok(POSTGRES_URL);
      await withTemporaryPostgresDatabase(
        {
          closeConnections: closePostgresStorage,
          connectionString: POSTGRES_URL,
          databaseName: `pdpp_test_creator_after_${action}_${process.pid}`,
        },
        async (pgUrl) => run({ backend: "postgres", pgUrl, sqlitePath: ":memory:" })
      );
    });
  }
}
