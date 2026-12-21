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

/**
 * Fail fast instead of hanging to the test timeout when admission is broken.
 * Phase budgets sum to 14.5 s, under the 15 s test timeout: pre-warm 1 s,
 * held roots 1.5 s, bypass poll 2.5 s, abort 1 s, probe 0.5 s, extra entry
 * 1.5 s, main cleanup 1 s, throws root 1 s, two refills 0.75 s each, two
 * refill cleanups 0.5 s each, nested locks 1 s.
 */
async function within<T>(work: Promise<T>, message: string, deadlineMs: number): Promise<T> {
  // A deadline, not a wait: a passing step settles first, and the unref'd signal never delays the test.
  const deadline = AbortSignal.timeout(deadlineMs);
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
      assert.ok(cap >= 1, "interactive pool is too small to exercise admission");
      // Pre-warm cap + 2 pool connections before any root starts, dispatched
      // concurrently so the pool must open them: a bypassed extra root then
      // never has to wait for a fresh connection, so it cannot slip in only
      // after a held root is released and pass unnoticed.
      await within(
        Promise.all(Array.from({ length: cap + 2 }, () => postgresQuery("SELECT 1"))),
        "pool pre-warm did not complete", 1_000);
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
      // A cleanup failure is rethrown after the block, so it never replaces a failure from the steps.
      let cleanupFailure: unknown;
      let settled: PromiseSettledResult<unknown>[] = [];
      try {
        await within(Promise.race([
          Promise.all(entered.map(ready => ready.wait)),
          Promise.race(operations).then(() => assert.fail("a root exited before release")),
        ]), "held roots did not all enter", 1_500);
        assert.equal(inside, cap);
        // An unaborted extra root, one beyond the slot cap, must not enter while
        // every slot is held. Poll extraEntered and the advisory-lock holder
        // count until a bounded deadline instead of a fixed round count: on a
        // loaded host a bypassed extra root (pre-warmed connection ready) gets
        // the full window to enter, so the assertions below fail then. With
        // admission working it stays queued for the whole window.
        extra = withConnectorLifecycleLock(".", "fixture-extra", () => track(async () => {
          extraEntered = true;
          extraReady.open();
          await extraRelease.wait;
        }));
        let holders = cap;
        const pollBypass = async (): Promise<void> => {
          const pollDeadline = AbortSignal.timeout(2_000);
          while (!pollDeadline.aborted && !extraEntered && holders === cap) {
            await new Promise<void>(resolve => setImmediate(() => resolve()));
            const result = await postgresQuery<{ holders: number }>(`
              SELECT count(DISTINCT pid)::int AS holders
              FROM pg_locks
              WHERE locktype = 'advisory' AND granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            `);
            holders = result.rows[0]?.holders ?? -1;
          }
        };
        await within(pollBypass(), "bypass poll did not complete", 2_500);
        assert.equal(extraEntered, false, "extra root entered before a held root released");
        assert.equal(inside, cap);
        assert.equal(maxInside, cap);
        assert.equal(holders, cap, "extra root took an advisory lock before release");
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
        await within(rejected, "aborted waiter was not removed from the queue", 1_000);
        assert.equal(abortedEntered, false);
        const probe = await within(
          postgresQuery<{ ok: number }>("SELECT 1 AS ok"), "probe query did not complete", 500);
        assert.equal(probe.rows[0]?.ok, 1);
        // Releasing one held root admits the extra root while the rest still hold.
        releases[0]!.open();
        await within(Promise.race([
          extraReady.wait,
          extra.then(() => assert.fail("extra root exited before entering")),
        ]), "extra root did not enter after a held root released", 1_500);
        assert.equal(extraEntered, true);
        assert.equal(maxInside, cap);
      } finally {
        controller.abort();
        for (const release of releases) release.open();
        extraRelease.open();
        try {
          settled = await within(
            Promise.allSettled([...operations, ...(extra ? [extra] : []), ...(aborted ? [aborted] : [])]),
            "cleanup did not settle", 1_000);
        } catch (cleanupError) {
          cleanupFailure = cleanupError;
        }
      }
      if (cleanupFailure !== undefined) throw cleanupFailure;
      assert.ok(extra);
      for (const result of settled.slice(0, operations.length + 1)) {
        assert.equal(result.status, "fulfilled",
          result.status === "rejected" ? String(result.reason) : undefined);
      }
      assert.equal(inside, 0);

      // A slot is reused after an operation throws, and after operations commit:
      // refilling to the cap only succeeds if no slot leaked (a leaked slot
      // leaves one root queued and `within` fails the test).
      const sentinel = new Error("fixture operation failed");
      await within(assert.rejects(
        withConnectorLifecycleLock(".", "fixture-throws", async () => { throw sentinel; }),
        error => error === sentinel,
      ), "throws root did not settle", 1_000);
      for (const label of ["after-throw", "after-commit"]) {
        const ready = Array.from({ length: cap }, barrier);
        const gate = barrier();
        const roots = ready.map((barrierReady, i) =>
          withConnectorLifecycleLock(".", `fixture-${label}-${i}`, () => track(async () => {
            barrierReady.open();
            await gate.wait;
          })));
        let refillCleanupFailure: unknown;
        let refillSettled: PromiseSettledResult<unknown>[] = [];
        try {
          await within(Promise.race([
            Promise.all(ready.map(barrierReady => barrierReady.wait)),
            Promise.race(roots).then(() => assert.fail(`${label}: a root exited before release`)),
          ]), `${label}: roots did not refill the slot cap`, 750);
          assert.equal(inside, cap, label);
          assert.equal(maxInside, cap, label);
        } finally {
          gate.open();
          try {
            refillSettled = await within(
              Promise.allSettled(roots), `${label}: cleanup did not settle`, 500);
          } catch (cleanupError) {
            refillCleanupFailure = cleanupError;
          }
        }
        if (refillCleanupFailure !== undefined) throw refillCleanupFailure;
        for (const result of refillSettled) {
          assert.equal(result.status, "fulfilled",
            result.status === "rejected" ? String(result.reason) : undefined);
        }
        assert.equal(inside, 0, label);
      }

      await within(withConnectorLifecycleLock(".", "fixture-outer", async () => {
        await withConnectorLifecycleLock(".", "fixture-inner", async () => {
          const rows = await postgresQuery<{ holders: number; locks: number }>(`
            SELECT count(DISTINCT pid)::int AS holders, count(*)::int AS locks
            FROM pg_locks
            WHERE locktype = 'advisory' AND granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          `);
          assert.deepEqual(rows.rows[0], { holders: 1, locks: 2 });
        });
      }), "nested locks did not settle", 1_000);
    });
  });
