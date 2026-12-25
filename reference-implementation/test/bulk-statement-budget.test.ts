// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// How a bulk pass sizes its pieces, and how a rebuild pauses, without a database.

import assert from "node:assert/strict";
import test from "node:test";
import { ConnectorInstanceAdmissionError, ConnectorInstanceStalledError } from "../server/connector-instance-write-coordinator.ts";
import {
  type BulkChunkBudget,
  PostgresStatementTimeoutError,
  runBulkChunksWithinStatementBudget,
  runWithinStatementBudget,
} from "../server/postgres-storage.ts";
import { PageOrder } from "../server/search-priority.ts";

test("a cancelled chunk is done again in halves, in order and once each", async () => {
  const done: number[] = [];
  const budget: BulkChunkBudget = { chunkSize: 8 };
  await runBulkChunksWithinStatementBudget([1, 2, 3, 4, 5, 6, 7, 8, 9], budget, async (chunk) => {
    if (chunk.length > 2) throw new PostgresStatementTimeoutError();
    done.push(...chunk);
  });
  assert.deepEqual(done, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(budget.chunkSize, 2, "without a maximum the learned size stays");
});

test("a single cancelled item ends the run unless the caller retries it", async () => {
  const cancelled = async () => {
    throw new PostgresStatementTimeoutError();
  };
  await assert.rejects(runWithinStatementBudget({ chunkSize: 1 }, 1, cancelled), PostgresStatementTimeoutError);
  const failures: number[] = [];
  await assert.rejects(
    runWithinStatementBudget({ chunkSize: 1 }, 1, cancelled, async (count) => {
      failures.push(count);
      return count < 3;
    }),
    PostgresStatementTimeoutError
  );
  assert.deepEqual(failures, [1, 2, 3]);
});

test("a passing refusal that is not about the size is tried again at the same size; a lasting one is not", async () => {
  const run = async (error: Error) => {
    const sizes: number[] = [];
    await runWithinStatementBudget(
      { chunkSize: 100 },
      100,
      async (size) => {
        sizes.push(size);
        if (sizes.length === 1) throw error;
      },
      async () => true
    );
    return sizes;
  };
  const coded = (code: string) => Object.assign(new Error(code), { code });
  for (const error of [new ConnectorInstanceAdmissionError(), coded("55P03"), coded("40P01")]) {
    assert.deepEqual(await run(error), [100, 100]);
  }
  assert.deepEqual(await run(coded("57014")), [100, 50]);
  for (const error of [new ConnectorInstanceStalledError(), coded("23505"), new Error("superseded")]) {
    await assert.rejects(run(error), error);
  }
});

test("a reduced size grows back to its maximum when the database is fast again", async () => {
  const budget: BulkChunkBudget = { chunkSize: 1, maxChunkSize: 500 };
  for (let piece = 0; piece < 1000 && budget.chunkSize < 500; piece += 1) {
    await runWithinStatementBudget(budget, 500, async () => undefined);
  }
  assert.equal(budget.chunkSize, 500);
});

test("slow moments of the disk do not leave a long pass with tiny pieces", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const budget: BulkChunkBudget = { chunkSize: 500, maxChunkSize: 500 };
  const sizes: number[] = [];
  for (let piece = 0; piece < 60; piece += 1) {
    await runWithinStatementBudget(budget, 500, async (size) => {
      sizes.push(size);
      // Every third piece meets a slow moment, whatever its size; the others take 2 ms per item.
      t.mock.timers.tick(piece % 3 === 0 ? 5000 : size * 2);
    });
  }
  assert.ok(Math.min(...sizes) >= 125, `smallest piece ${Math.min(...sizes)}`);
});

test("a size that the statement limit cancels is not tried again after each fast piece", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const budget: BulkChunkBudget = { chunkSize: 400, maxChunkSize: 400 };
  const sizes: number[] = [];
  for (let piece = 0; piece < 17; piece += 1) {
    await runWithinStatementBudget(budget, 400, async (size) => {
      sizes.push(size);
      if (size > 200) throw new PostgresStatementTimeoutError();
      t.mock.timers.tick(100);
    });
  }
  // First try, then once after each eight fast pieces.
  assert.equal(sizes.filter((size) => size > 200).length, 3);
  assert.equal(Math.min(...sizes), 200);
});

test("a wait before the statement does not make the piece slow", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const budget: BulkChunkBudget = { chunkSize: 100, maxChunkSize: 100 };
  await runWithinStatementBudget(budget, 100, async (_size, restartClock) => {
    t.mock.timers.tick(14_000);
    restartClock();
  });
  assert.equal(budget.chunkSize, 100);
  await runWithinStatementBudget(budget, 100, async (_size, restartClock) => {
    restartClock();
    t.mock.timers.tick(14_000);
  });
  assert.equal(budget.chunkSize, 50);
});

test("a rebuild that pauses lets another stream have its page", { timeout: 10_000 }, async () => {
  const order = new PageOrder();
  const stop = new AbortController();
  let otherHadItsPage = false;
  const pausing = order.run({ stream: "a", target: "1" }, stop.signal, async (pages) => {
    await pages.next();
    const other = order.run({ stream: "b", target: "1" }, null, async (turns) => {
      await turns.next();
      otherHadItsPage = true;
    });
    // Far longer than this test may take: only the abort ends it.
    const pause = pages.pause(60_000);
    await other;
    stop.abort(new Error("shutdown"));
    await pause;
  });
  await assert.rejects(pausing, /shutdown/);
  assert.equal(otherHadItsPage, true);
});
