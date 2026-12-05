// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import {
  createStartOwner,
  PAIRWISE_START_CANCELLED_MESSAGE,
  PAIRWISE_START_FAILED_MESSAGE,
} from "../server/start-cancellation.ts";

interface Receipt {
  message: string;
  record: { closed: { as?: number; rs?: number }; phase: string };
}

function bind(): Promise<Server> {
  const server = createServer();
  return new Promise<Server>((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function setup() {
  const abort = new AbortController();
  const receipts: Receipt[] = [];
  const owner = createStartOwner({
    logger: { warn: (record, message) => void receipts.push({ message, record: record as Receipt["record"] }) },
    signal: abort.signal,
  });
  return { abort: () => abort.abort(), owner, receipts };
}

test("a failure after both listeners opened closes both and the owned services, writes one receipt and rethrows its own error", async () => {
  const { owner, receipts } = setup();
  const closed: string[] = [];
  let as: Server | undefined;
  let rs: Server | undefined;
  const failure = new Error("a later await failed");
  await assert.rejects(
    owner.run(async () => {
      as = await owner.openListener("as", bind);
      owner.own(() => void closed.push("reachability"));
      rs = await owner.openListener("rs", bind);
      owner.own(() => void closed.push("scheduler"));
      throw failure;
    }),
    (error) => error === failure
  );
  assert.equal(as?.listening, false);
  assert.equal(rs?.listening, false);
  assert.deepEqual(closed.sort(), ["reachability", "scheduler"]);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]?.message, PAIRWISE_START_FAILED_MESSAGE);
  assert.equal(typeof receipts[0]?.record.closed.as, "number");
  assert.equal(typeof receipts[0]?.record.closed.rs, "number");
});

test("a listener bind that rejects leaves the earlier listener closed and the error rethrown", async () => {
  const { owner, receipts } = setup();
  let as: Server | undefined;
  const failure = new Error("address in use");
  await assert.rejects(
    owner.run(async () => {
      as = await owner.openListener("as", bind);
      await owner.openListener("rs", async () => {
        throw failure;
      });
      return "ready";
    }),
    (error) => error === failure
  );
  assert.equal(as?.listening, false);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]?.message, PAIRWISE_START_FAILED_MESSAGE);
  assert.equal(receipts[0]?.record.closed.rs, undefined);
});

test("a shutdown that begins during the last await is caught by the final check, and nothing stays open", async () => {
  const { abort, owner, receipts } = setup();
  let as: Server | undefined;
  let rs: Server | undefined;
  await assert.rejects(
    owner.run(async () => {
      as = await owner.openListener("as", bind);
      rs = await owner.openListener("rs", bind);
      owner.checkpoint("scheduler start");
      await Promise.resolve();
      abort();
      return "a live server";
    }),
    new RegExp(`${PAIRWISE_START_CANCELLED_MESSAGE} \\(start complete\\)`)
  );
  assert.equal(as?.listening, false);
  assert.equal(rs?.listening, false);
  assert.equal(receipts[0]?.message, PAIRWISE_START_CANCELLED_MESSAGE);
  assert.equal(receipts[0]?.record.phase, "start complete");
});

test("a close that throws, synchronously or not, does not skip the others or the receipt", async () => {
  const { abort, owner, receipts } = setup();
  const closed: string[] = [];
  let as: Server | undefined;
  await assert.rejects(
    owner.run(async () => {
      as = await owner.openListener("as", bind);
      owner.own(() => {
        throw new Error("the scheduler could not be stopped");
      });
      owner.own(async () => {
        throw new Error("the reachability service would not close");
      });
      owner.own(() => void closed.push("last"));
      abort();
      owner.checkpoint("resource server bound");
    }),
    new RegExp(PAIRWISE_START_CANCELLED_MESSAGE)
  );
  assert.equal(as?.listening, false);
  assert.deepEqual(closed, ["last"]);
  assert.equal(receipts.length, 1);
});

test("a start that finishes with no shutdown returns its result and closes nothing", async () => {
  const { owner, receipts } = setup();
  let as: Server | undefined;
  const result = await owner.run(async () => {
    as = await owner.openListener("as", bind);
    owner.checkpoint("scheduler start");
    return "ready";
  });
  assert.equal(result, "ready");
  assert.equal(as?.listening, true);
  assert.equal(receipts.length, 0);
  await new Promise<void>((resolve) => as?.close(() => resolve()));
});
