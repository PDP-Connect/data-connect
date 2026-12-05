// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  createStartCancellation,
  PAIRWISE_START_CANCELLED_MESSAGE,
  PAIRWISE_START_FAILED_MESSAGE,
} from "../server/start-cancellation.ts";

interface Receipt {
  message: string;
  record: { closed: { as: number; rs?: number }; phase: string };
}

async function listening(): Promise<{ port: number; server: Server }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, server };
}

async function fixture(options: { stopScheduler?: () => void } = {}) {
  const as = await listening();
  const rs = await listening();
  const abort = new AbortController();
  const receipts: Receipt[] = [];
  const owned = { closed: 0 };
  const cancellation = createStartCancellation({
    asPort: as.port,
    asServer: as.server,
    logger: { warn: (record, message) => void receipts.push({ message, record: record as Receipt["record"] }) },
    signal: abort.signal,
    stopScheduler: options.stopScheduler ?? (() => undefined),
  });
  cancellation.trackResourceServer(rs.server, rs.port);
  return {
    abort: () => abort.abort(),
    as,
    cancellation,
    closeOwned: async () => {
      owned.closed += 1;
    },
    owned,
    receipts,
    rs,
  };
}

test("a scheduler that throws when stopped does not skip the listeners, the owned service or the receipt", async () => {
  const f = await fixture({
    stopScheduler: () => {
      throw new Error("the scheduler could not be stopped");
    },
  });
  f.abort();
  await assert.rejects(f.cancellation.cancelIfShutdown("scheduler start", f.closeOwned), new RegExp(PAIRWISE_START_CANCELLED_MESSAGE));
  assert.equal(f.as.server.listening, false);
  assert.equal(f.rs.server.listening, false);
  assert.equal(f.owned.closed, 1);
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0]?.message, PAIRWISE_START_CANCELLED_MESSAGE);
  assert.deepEqual(f.receipts[0]?.record.closed, { as: f.as.port, rs: f.rs.port });
});

test("an owned-service close that throws does not skip the listeners or the receipt", async () => {
  const f = await fixture();
  f.abort();
  await assert.rejects(
    f.cancellation.cancelIfShutdown("resource server bound", async () => {
      throw new Error("the reachability service would not close");
    }),
    new RegExp(PAIRWISE_START_CANCELLED_MESSAGE)
  );
  assert.equal(f.as.server.listening, false);
  assert.equal(f.rs.server.listening, false);
  assert.equal(f.receipts.length, 1);
});

test("a phase that fails closes everything the start opened, writes one receipt and rethrows its own error", async () => {
  const f = await fixture();
  const failure = new Error("lease promotion failed");
  await assert.rejects(
    f.cancellation.step("browser surface lease promotion", f.closeOwned, async () => {
      throw failure;
    }),
    (error) => error === failure
  );
  assert.equal(f.as.server.listening, false);
  assert.equal(f.rs.server.listening, false);
  assert.equal(f.owned.closed, 1);
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0]?.message, PAIRWISE_START_FAILED_MESSAGE);
  assert.equal(f.receipts[0]?.record.phase, "browser surface lease promotion");
});

test("a phase that fails while shutdown is under way is reported as cancelled", async () => {
  const f = await fixture();
  await assert.rejects(
    f.cancellation.step("browser surface lease promotion", f.closeOwned, async () => {
      f.abort();
      throw new Error("lease promotion failed");
    }),
    /lease promotion failed/
  );
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0]?.message, PAIRWISE_START_CANCELLED_MESSAGE);
  assert.equal(f.rs.server.listening, false);
});

test("a phase that succeeds after shutdown began cancels the start instead of returning its result", async () => {
  const f = await fixture();
  await assert.rejects(
    f.cancellation.step("scheduler start", f.closeOwned, async () => {
      f.abort();
      return "started";
    }),
    new RegExp(`${PAIRWISE_START_CANCELLED_MESSAGE} \\(scheduler start\\)`)
  );
  assert.equal(f.as.server.listening, false);
  assert.equal(f.rs.server.listening, false);
  assert.equal(f.owned.closed, 1);
});

test("a phase that succeeds with no shutdown returns its result and closes nothing", async () => {
  const f = await fixture();
  assert.equal(await f.cancellation.step("scheduler start", f.closeOwned, async () => "started"), "started");
  assert.equal(f.as.server.listening, true);
  assert.equal(f.rs.server.listening, true);
  assert.equal(f.receipts.length, 0);
  assert.equal(f.owned.closed, 0);
  await Promise.all([f.as, f.rs].map(({ server }) => new Promise<void>((resolve) => server.close(() => resolve()))));
});
