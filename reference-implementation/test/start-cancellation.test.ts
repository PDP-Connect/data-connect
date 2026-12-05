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
  record: { closed: { as?: number; rs?: number }; failed: Array<{ code: string; what: string }>; phase: string; released: string[] };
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
      owner.own("reachability", () => void closed.push("reachability"));
      rs = await owner.openListener("rs", bind);
      owner.own("scheduler", () => void closed.push("scheduler"));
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
      owner.own("scheduler", () => {
        throw new Error("the scheduler could not be stopped");
      });
      owner.own("reachability", async () => {
        throw new Error("the reachability service would not close");
      });
      owner.own("last", () => void closed.push("last"));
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

// A tracked port is reported closed only when it closed. A close that fails, by error or by throwing, is listed apart
// with its code, and nothing of the error's message reaches the receipt.
function fakeListener(close: (callback: (error?: Error) => void) => void): Server {
  return { address: () => ({ port: 4321 }), close, closeAllConnections: () => undefined } as unknown as Server;
}

test("a listener whose close fails is listed as failed with its code, and the others are still reported closed", async () => {
  const { abort, owner, receipts } = setup();
  let as: Server | undefined;
  await assert.rejects(
    owner.run(async () => {
      as = await owner.openListener("as", bind);
      await owner.openListener("rs", async () =>
        fakeListener((callback) => callback(Object.assign(new Error("secret detail"), { code: "EIO" })))
      );
      owner.own("scheduler", () => undefined);
      abort();
      owner.checkpoint("scheduler start");
    }),
    new RegExp(PAIRWISE_START_CANCELLED_MESSAGE)
  );
  assert.equal(as?.listening, false);
  const record = receipts[0]?.record;
  assert.equal(typeof record?.closed.as, "number");
  assert.equal(record?.closed.rs, undefined, "a port that did not close is not reported closed");
  assert.deepEqual(record?.failed, [{ code: "EIO", what: "rs" }]);
  assert.deepEqual(record?.released, ["scheduler"]);
  assert.equal(JSON.stringify(record).includes("secret detail"), false);
});

test("a listener whose close throws is listed as failed, and a failed service close by its error class", async () => {
  const { owner, receipts } = setup();
  await assert.rejects(
    owner.run(async () => {
      await owner.openListener("as", async () =>
        fakeListener(() => {
          throw new TypeError("close blew up");
        })
      );
      owner.own("reachability", async () => {
        throw new RangeError("would not close");
      });
      throw new Error("a later await failed");
    }),
    /a later await failed/
  );
  const record = receipts[0]?.record;
  assert.deepEqual(record?.closed, {});
  assert.deepEqual(
    [...(record?.failed ?? [])].sort((a, b) => a.what.localeCompare(b.what)),
    [
      { code: "TypeError", what: "as" },
      { code: "RangeError", what: "reachability" },
    ].sort((a, b) => a.what.localeCompare(b.what))
  );
});

test("a listener that was already closed counts as closed, not failed", async () => {
  const { owner, receipts } = setup();
  await assert.rejects(
    owner.run(async () => {
      await owner.openListener("as", async () =>
        fakeListener((callback) => callback(Object.assign(new Error("not running"), { code: "ERR_SERVER_NOT_RUNNING" })))
      );
      throw new Error("a later await failed");
    }),
    /a later await failed/
  );
  assert.equal(typeof receipts[0]?.record.closed.as, "number");
  assert.deepEqual(receipts[0]?.record.failed, []);
});

test("a logger that throws never replaces the failure the start is rejecting with", async () => {
  const abort = new AbortController();
  const owner = createStartOwner({
    logger: {
      warn: () => {
        throw new Error("the log sink is broken");
      },
    },
    signal: abort.signal,
  });
  const failure = new Error("a later await failed");
  let as: Server | undefined;
  await assert.rejects(
    owner.run(async () => {
      as = await owner.openListener("as", bind);
      throw failure;
    }),
    (error) => error === failure
  );
  assert.equal(as?.listening, false, "everything is still closed");
  const cancelled = createStartOwner({
    logger: {
      warn: () => {
        throw new Error("the log sink is broken");
      },
    },
    signal: abort.signal,
  });
  abort.abort();
  await assert.rejects(cancelled.run(async () => "ready"), new RegExp(PAIRWISE_START_CANCELLED_MESSAGE));
});

