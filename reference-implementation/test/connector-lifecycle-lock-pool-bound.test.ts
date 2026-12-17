// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { withConnectorLifecycleLock } from "../server/connector-lifecycle-lock.ts";
import {
  closePostgresStorage, initPostgresStorage, postgresQuery, POSTGRES_INTERACTIVE_POOL_MAX,
} from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

function barrier() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

const ADMISSION_DEADLINE_MS = 5_000;

/** Fail fast instead of hanging to the test timeout when admission is broken. */
async function within<T>(work: Promise<T>, message: string): Promise<T> {
  // A deadline, not a wait: a passing step settles first, and the unref'd signal never delays the test.
  const deadline = AbortSignal.timeout(ADMISSION_DEADLINE_MS);
  return await Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      deadline.addEventListener("abort", () => reject(new Error(message)), { once: true });
    }),
  ]);
}

test("Postgres lifecycle admission keeps query headroom and nested locks share a transaction",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset", timeout: 15_000 },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase({
      connectionString: configuredPostgresTestUrl,
      databaseName: "lifecycle_pool_bound",
      closeConnections: closePostgresStorage,
    }, async databaseUrl => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const cap = Math.floor((POSTGRES_INTERACTIVE_POOL_MAX - 1) / 2);
      const entered = Array.from({ length: cap }, barrier);
      // Test-visible admission counter: how many root operations are inside at once.
      let inside = 0;
      let maxInside = 0;
      const track = async (work: () => Promise<void>): Promise<void> => {
        inside += 1;
        maxInside = Math.max(maxInside, inside);
        try {
          await work();
        } finally {
          inside -= 1;
        }
      };
      const releases = Array.from({ length: cap }, barrier);
      const operations = entered.map((ready, i) => withConnectorLifecycleLock(".", `fixture-root-${i}`, () => track(async () => {
        ready.open();
        await releases[i]!.wait;
        await postgresQuery("SELECT 1");
      })));
      const controller = new AbortController();
      let extraEntered = false;
      const extraReady = barrier();
      const extraRelease = barrier();
      let extra: Promise<unknown> | undefined;
      let aborted: Promise<unknown> | undefined;
      try {
        await within(Promise.race([
          Promise.all(entered.map(ready => ready.wait)),
          Promise.race(operations).then(() => assert.fail("a root exited before release")),
        ]), "held roots did not all enter");
        assert.equal(inside, cap);
        // An unaborted extra root, one beyond the slot cap, must not enter while
        // every slot is held. Flush the event loop and the database repeatedly:
        // with the semaphore bypassed it would be admitted and run during this
        // flush (distinct id, pool headroom), so the assertions below fail then.
        // With admission working it stays queued however long the flush takes.
        extra = withConnectorLifecycleLock(".", "fixture-extra", () => track(async () => {
          extraEntered = true;
          extraReady.open();
          await extraRelease.wait;
        }));
        for (let i = 0; i < 5; i++) {
          await new Promise<void>(resolve => setImmediate(() => resolve()));
          await postgresQuery("SELECT 1");
        }
        assert.equal(extraEntered, false, "extra root entered before a held root released");
        assert.equal(inside, cap);
        assert.equal(maxInside, cap);
        const holders = await postgresQuery<{ holders: number }>(`
          SELECT count(DISTINCT pid)::int AS holders
          FROM pg_locks
          WHERE locktype = 'advisory' AND granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        `);
        assert.equal(holders.rows[0]?.holders, cap, "extra root took an advisory lock before release");
        // Separately: abort removes a queued waiter. It rejects while every slot
        // is still held (a waiter left queued would stay pending until release)
        // and its operation never starts.
        const reason = new Error("fixture cancelled admission");
        let abortedEntered = false;
        aborted = withConnectorLifecycleLock(".", "fixture-queued", async () => {
          abortedEntered = true;
          assert.fail("aborted operation must not start");
        }, { signal: controller.signal });
        const rejected = assert.rejects(aborted, error => error === reason);
        controller.abort(reason);
        await within(rejected, "aborted waiter was not removed from the queue");
        assert.equal(abortedEntered, false);
        const probe = await postgresQuery<{ ok: number }>("SELECT 1 AS ok");
        assert.equal(probe.rows[0]?.ok, 1);
        // Releasing one held root admits the extra root while the rest still hold.
        releases[0]!.open();
        await within(Promise.race([
          extraReady.wait,
          extra.then(() => assert.fail("extra root exited before entering")),
        ]), "extra root did not enter after a held root released");
        assert.equal(extraEntered, true);
        assert.equal(maxInside, cap);
      } finally {
        controller.abort();
        for (const release of releases) release.open();
        extraRelease.open();
        await Promise.allSettled([...operations, ...(extra ? [extra] : []), ...(aborted ? [aborted] : [])]);
      }
      await Promise.all(operations);
      assert.ok(extra);
      await extra;
      assert.equal(inside, 0);

      // A slot is reused after an operation throws, and after operations commit:
      // refilling to the cap only succeeds if no slot leaked (a leaked slot
      // leaves one root queued and `within` fails the test).
      const sentinel = new Error("fixture operation failed");
      await assert.rejects(
        withConnectorLifecycleLock(".", "fixture-throws", async () => { throw sentinel; }),
        error => error === sentinel,
      );
      for (const label of ["after-throw", "after-commit"]) {
        const ready = Array.from({ length: cap }, barrier);
        const gate = barrier();
        const roots = ready.map((barrierReady, i) =>
          withConnectorLifecycleLock(".", `fixture-${label}-${i}`, () => track(async () => {
            barrierReady.open();
            await gate.wait;
          })));
        try {
          await within(Promise.race([
            Promise.all(ready.map(barrierReady => barrierReady.wait)),
            Promise.race(roots).then(() => assert.fail(`${label}: a root exited before release`)),
          ]), `${label}: roots did not refill the slot cap`);
          assert.equal(inside, cap, label);
          assert.equal(maxInside, cap, label);
        } finally {
          gate.open();
          await Promise.allSettled(roots);
        }
        await Promise.all(roots);
        assert.equal(inside, 0, label);
      }

      await withConnectorLifecycleLock(".", "fixture-outer", async () => {
        await withConnectorLifecycleLock(".", "fixture-inner", async () => {
          const rows = await postgresQuery<{ holders: number; locks: number }>(`
            SELECT count(DISTINCT pid)::int AS holders, count(*)::int AS locks
            FROM pg_locks
            WHERE locktype = 'advisory' AND granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          `);
          assert.deepEqual(rows.rows[0], { holders: 1, locks: 2 });
        });
      });
    });
  });
