// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A refresh statement on PostgreSQL has a bound in every phase, not only while the statement runs: getting a
 * connection from the pool, BEGIN, the statement and COMMIT each have a limit, so a stuck one ends the run with
 * an error instead of leaving the person's refresh job unresolved. A connection whose phase timed out is
 * destroyed, never returned to the pool. Checked against a fake pool, so no database is needed.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { type BoundedPool, boundedPostgresStatement } from "../server/bounded-pg-statement.ts";

type Step = "begin" | "set" | "statement" | "commit" | "rollback";

/** A pool whose connection hangs at `hangAt`, and that records what was done to it. */
function fakePool(options: { hangAt?: Step | "acquire"; failAt?: Step; lateAcquire?: boolean }) {
  const events: string[] = [];
  const pending: (() => void)[] = [];
  const client = {
    async query(config: string | { text: string }) {
      const text = typeof config === "string" ? config : config.text;
      const step: Step = /^BEGIN/u.test(text)
        ? "begin"
        : /^SET LOCAL/u.test(text)
          ? "set"
          : /^COMMIT/u.test(text)
            ? "commit"
            : /^ROLLBACK/u.test(text)
              ? "rollback"
              : "statement";
      events.push(step);
      if (options.hangAt === step) {
        await new Promise<void>((resolve) => pending.push(resolve));
      }
      if (options.failAt === step) {
        throw new Error(`${step} failed`);
      }
      return { rowCount: 1, rows: [{ n: 1 }] };
    },
    release(destroy?: boolean | Error) {
      events.push(destroy ? "release:destroyed" : "release");
    },
  };
  const pool: BoundedPool = {
    connect() {
      events.push("connect");
      if (options.hangAt !== "acquire") {
        return Promise.resolve(client);
      }
      return new Promise((resolve) => {
        pending.push(() => resolve(client));
      });
    },
  };
  return { events, finishHungWork: () => pending.splice(0).forEach((resolve) => resolve()), pool };
}

const BOUNDS = { phaseTimeoutMs: 40, statementTimeoutMs: 1000 };

test("a statement runs in a transaction with its statement timeout and returns its rows", async () => {
  const { events, pool } = fakePool({});
  const result = await boundedPostgresStatement(pool, "SELECT 1", [], BOUNDS);
  assert.deepEqual(result.rows, [{ n: 1 }]);
  assert.deepEqual(events, ["connect", "begin", "set", "statement", "commit", "release"]);
});

for (const phase of ["acquire", "begin", "set", "statement", "commit"] as const) {
  test(`a stuck ${phase} ends the run with an error within its bound`, async () => {
    const { events, finishHungWork, pool } = fakePool({ hangAt: phase });
    const started = Date.now();
    await assert.rejects(boundedPostgresStatement(pool, "SELECT 1", [], BOUNDS), new RegExp(phase === "set" ? "begin|set|statement" : phase, "u"));
    assert.ok(Date.now() - started < 1000, "the bound fired, not the hung call");
    finishHungWork();
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (phase !== "acquire") {
      assert.ok(events.includes("release:destroyed"), "a connection that timed out is destroyed, not reused");
      assert.ok(!events.includes("release"), "it is not handed back to the pool");
    } else {
      assert.ok(
        !events.includes("begin"),
        "a connection that arrives after the bound is not used"
      );
      assert.ok(events.includes("release") || events.includes("release:destroyed"), "it is given back, not leaked");
    }
  });
}

test("a statement that fails rolls back and returns its connection to the pool", async () => {
  const { events, pool } = fakePool({ failAt: "statement" });
  await assert.rejects(boundedPostgresStatement(pool, "SELECT 1", [], BOUNDS), /statement failed/u);
  assert.deepEqual(events, ["connect", "begin", "set", "statement", "rollback", "release"]);
});

test("a rollback that fails destroys the connection and keeps the original error", async () => {
  const { events, pool } = fakePool({ failAt: "rollback" });
  const failing: BoundedPool = {
    async connect() {
      const client = await pool.connect();
      const query = client.query.bind(client);
      return {
        query: async (config: string | { text: string; values?: unknown[] }) => {
          const text = typeof config === "string" ? config : config.text;
          if (!/^(BEGIN|SET LOCAL|ROLLBACK)/u.test(text)) {
            throw new Error("the statement failed");
          }
          return await query(config);
        },
        release: client.release,
      };
    },
  };
  await assert.rejects(boundedPostgresStatement(failing, "SELECT 1", [], BOUNDS), /the statement failed/u);
  assert.ok(events.includes("release:destroyed"));
});
