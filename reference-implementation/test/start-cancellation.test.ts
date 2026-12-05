// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import {
  createStartOwner,
  PAIRWISE_START_CANCELLED_MESSAGE,
  awaitStartCleanup,
  PAIRWISE_START_CLEANUP_STILL_RUNNING_MESSAGE,
  PAIRWISE_START_FAILED_INCOMPLETE_MESSAGE,
  PAIRWISE_START_FAILED_MESSAGE,
  StartupFailed,
  startCleanupOf,
} from "../server/start-cancellation.ts";

interface Receipt {
  message: string;
  record: { closed: { as?: number; rs?: number }; failed: Array<{ code: string; what: string }>; phase: string; released: string[] };
}

function bind(): Promise<Server> {
  const server = createServer();
  return new Promise<Server>((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function setup(extra: { cleanupDeadlineMs?: number; drain?: () => Promise<void> } = {}) {
  const abort = new AbortController();
  const receipts: Receipt[] = [];
  const owner = createStartOwner({
    ...extra,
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


// The summary line follows what happened: it says everything was closed only when everything was.
test("a failed start whose listener would not close says so in the summary line, and one that closed everything says so", async () => {
  const stuck = setup();
  await assert.rejects(
    stuck.owner.run(async () => {
      await stuck.owner.openListener("as", async () =>
        fakeListener((callback) => callback(Object.assign(new Error("busy"), { code: "EBUSY" })))
      );
      throw new Error("a later await failed");
    }),
    /a later await failed/
  );
  assert.equal(stuck.receipts[0]?.message, PAIRWISE_START_FAILED_INCOMPLETE_MESSAGE);
  assert.deepEqual(stuck.receipts[0]?.record.failed, [{ code: "EBUSY", what: "as" }]);

  const clean = setup();
  await assert.rejects(
    clean.owner.run(async () => {
      await clean.owner.openListener("as", bind);
      throw new Error("a later await failed");
    }),
    /a later await failed/
  );
  assert.equal(clean.receipts[0]?.message, PAIRWISE_START_FAILED_MESSAGE);
});

// A cleanup can reject with an object whose fields throw when read. Describing it must not throw, and the start must
// still reject with its own error, with the listeners that could be closed closed.
test("a cleanup rejection whose code getter throws never replaces the start's own error", async () => {
  const { owner, receipts } = setup();
  const failure = new Error("a later await failed");
  const hostile = {
    get code(): string {
      throw new Error("the code getter blew up");
    },
    get name(): string {
      throw new Error("the name getter blew up");
    },
  };
  let as: Server | undefined;
  await assert.rejects(
    owner.run(async () => {
      as = await owner.openListener("as", bind);
      owner.own("scheduler", () => Promise.reject(hostile));
      throw failure;
    }),
    (error) => error === failure
  );
  assert.equal(as?.listening, false, "the other listener is still closed");
  assert.deepEqual(receipts[0]?.record.failed, [{ code: "unknown", what: "scheduler" }]);
});

// A code or class name is data from the failing component: only known values are written, anything else is "unknown".
test("a close failure's code and class are written only when known", async () => {
  const { owner, receipts } = setup();
  class CustomLeak extends Error {
    override name = "CustomLeak";
  }
  await assert.rejects(
    owner.run(async () => {
      owner.own("a", () => Promise.reject(Object.assign(new Error("m"), { code: "sk-live-0123456789abcdef" })));
      owner.own("b", () => Promise.reject(Object.assign(new CustomLeak("m"), { code: "ERR_TOKEN_9f8e7d6c5b4a" })));
      owner.own("c", () => Promise.reject(Object.assign(new RangeError("m"), { code: "ab12cd34ef56" })));
      throw new Error("a later await failed");
    }),
    /a later await failed/
  );
  const byWhat = Object.fromEntries((receipts[0]?.record.failed ?? []).map((entry) => [entry.what, entry.code]));
  assert.deepEqual(byWhat, { a: "Error", b: "unknown", c: "RangeError" });
  assert.equal(JSON.stringify(receipts[0]?.record).includes("sk-live"), false);
});

// The start can reject with anything, including an object whose prototype lookup throws. Classifying it must not throw:
// the listeners are still closed, a receipt is written and the very same value is rethrown.
test("a start that rejects with a Proxy whose prototype lookup throws is still cleaned up and rethrows that value", async () => {
  const { owner, receipts } = setup();
  const hostile = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error("the prototype lookup blew up");
      },
    }
  );
  let as: Server | undefined;
  let caught: unknown;
  let threw = false;
  try {
    await owner.run(async () => {
      as = await owner.openListener("as", bind);
      throw hostile;
    });
  } catch (error) {
    threw = true;
    caught = error;
  }
  assert.equal(threw, true, "the start rejected");
  assert.equal(caught, hostile, "the original value is rethrown, not an error from classifying it");
  assert.equal(as?.listening, false, "the listener is closed");
  assert.equal(receipts.length, 1, "one receipt is written");
  assert.equal(receipts[0]?.message, PAIRWISE_START_FAILED_MESSAGE);
});

// A cleanup that never finishes must not hide the failure that stopped the start: it is given a limit, listed as
// incomplete with the code "timeout", and the start's own error is rethrown with everything else closed.
test("a release that never finishes is reported as a timeout, and the start's own error is still rethrown", async () => {
  const { owner, receipts } = setup({ cleanupDeadlineMs: 20 });
  const failure = new Error("a later await failed");
  let as: Server | undefined;
  let caught: unknown;
  try {
    await owner.run(async () => {
      as = await owner.openListener("as", bind);
      owner.own("scheduler", () => new Promise<void>(() => undefined));
      throw failure;
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught, failure);
  assert.equal(as?.listening, false, "the listener was closed while the release was stuck");
  assert.equal(receipts[0]?.message, PAIRWISE_START_CLEANUP_STILL_RUNNING_MESSAGE, "it does not claim the release stopped");
  assert.deepEqual(receipts[0]?.record.failed, [{ code: "timeout", what: "scheduler" }]);
  assert.deepEqual((receipts[0]?.record as { stillRunning?: string[] }).stillRunning, ["scheduler"]);
});

// A start that failed must not reject while background pairwise work is still writing: the drain runs on a failed or
// cancelled start, not on one that succeeds, and one that rejects or never finishes is reported, not hidden.
test("the pairwise work is drained when a start fails, and a drain that does not finish is listed as incomplete", async () => {
  let drains = 0;
  const drained = setup({ drain: async () => void (drains += 1) });
  await assert.rejects(
    drained.owner.run(async () => {
      throw new Error("a later await failed");
    }),
    /a later await failed/
  );
  assert.equal(drains, 1);
  assert.deepEqual(drained.receipts[0]?.record.released, ["pairwise work"]);

  const succeeded = setup({ drain: async () => void (drains += 1) });
  assert.equal(await succeeded.owner.run(async () => "ready"), "ready");
  assert.equal(drains, 1, "a start that succeeded is not drained");

  const stuck = setup({ cleanupDeadlineMs: 20, drain: () => new Promise<void>(() => undefined) });
  await assert.rejects(
    stuck.owner.run(async () => {
      throw new Error("a later await failed");
    }),
    /a later await failed/
  );
  assert.deepEqual(stuck.receipts[0]?.record.failed, [{ code: "timeout", what: "pairwise work" }]);
  assert.equal(stuck.receipts[0]?.message, PAIRWISE_START_CLEANUP_STILL_RUNNING_MESSAGE);
});

// What ran out of time is still running. The error the start rejects with carries a promise that settles, and never
// rejects, only when the stuck clean-up and the tracked work have settled; a host waits for it (bounded) first.
test("the failed start's error carries a clean-up promise that settles only when the stuck release does", async () => {
  let finishRelease: () => void = () => undefined;
  const { owner } = setup({ cleanupDeadlineMs: 20 });
  const failure = new Error("a later await failed");
  let caught: unknown;
  try {
    await owner.run(async () => {
      owner.own("scheduler", () => new Promise<void>((resolve) => (finishRelease = resolve)));
      throw failure;
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught, failure, "the rejection is the original error");
  const cleanup = startCleanupOf(caught);
  assert.ok(cleanup);
  assert.equal(await awaitStartCleanup(caught, 20), false, "still running after the wait");
  finishRelease();
  assert.equal(await awaitStartCleanup(caught, 1000), true, "finished once the release did");
  await cleanup;
});

// Object identity survives freezing and a thrown string has no identity, so neither may lose the promise.
test("a frozen error still carries the clean-up promise, and a stuck release keeps it unsettled", async () => {
  let finishRelease: () => void = () => undefined;
  const { owner } = setup({ cleanupDeadlineMs: 20 });
  const frozen = Object.freeze(new Error("frozen"));
  let caught: unknown;
  try {
    await owner.run(async () => {
      owner.own("scheduler", () => new Promise<void>((resolve) => (finishRelease = resolve)));
      throw frozen;
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught, frozen, "the rejection is the frozen error itself");
  assert.ok(startCleanupOf(caught));
  assert.equal(await awaitStartCleanup(caught, 20), false, "the release is still running");
  finishRelease();
  assert.equal(await awaitStartCleanup(caught, 1000), true);
});

test("a thrown string is wrapped once, with the original as its cause, and carries the clean-up promise", async () => {
  let finishRelease: () => void = () => undefined;
  const { owner } = setup({ cleanupDeadlineMs: 20 });
  let caught: unknown;
  try {
    await owner.run(async () => {
      owner.own("scheduler", () => new Promise<void>((resolve) => (finishRelease = resolve)));
      throw "listen failed";
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof StartupFailed);
  assert.equal((caught as Error).cause, "listen failed");
  assert.equal(await awaitStartCleanup(caught, 20), false);
  finishRelease();
  assert.equal(await awaitStartCleanup(caught, 1000), true);
});

test("an error that did not come out of a start under the owner owes nothing to wait for", async () => {
  assert.equal(startCleanupOf(new Error("plain")), undefined);
  assert.equal(startCleanupOf("a string"), undefined);
  assert.equal(await awaitStartCleanup(new Error("plain"), 10), true);
  assert.equal(await awaitStartCleanup("a string", 10), true);
  assert.equal(await awaitStartCleanup(undefined, 10), true);
});

test("one frozen error thrown by two starts keeps the first start's unsettled clean-up, whichever wait asks", async () => {
  const shared = Object.freeze(new Error("cached dependency failure"));
  let finishRelease: () => void = () => undefined;
  const first = setup({ cleanupDeadlineMs: 20 });
  const second = setup({ cleanupDeadlineMs: 20 });
  await first.owner
    .run(async () => {
      first.owner.own("scheduler", () => new Promise<void>((resolve) => (finishRelease = resolve)));
      throw shared;
    })
    .catch(() => undefined);
  await second.owner
    .run(async () => {
      throw shared;
    })
    .catch(() => undefined);
  assert.equal(await awaitStartCleanup(shared, 20), false, "the first start's release is still running");
  assert.equal(await awaitStartCleanup(shared, 20), false, "and still is on a second ask");
  finishRelease();
  assert.equal(await awaitStartCleanup(shared, 1000), true);
});

test("one frozen error thrown by two starts waits for the later start's release too, and keeps waiting for both", async () => {
  const shared = Object.freeze(new Error("cached dependency failure"));
  let finishFirst: () => void = () => undefined;
  let finishSecond: () => void = () => undefined;
  for (const finish of ["first", "second"] as const) {
    const { owner } = setup({ cleanupDeadlineMs: 20 });
    await owner
      .run(async () => {
        owner.own("scheduler", () => new Promise<void>((resolve) => (finish === "first" ? (finishFirst = resolve) : (finishSecond = resolve))));
        throw shared;
      })
      .catch(() => undefined);
  }
  finishFirst();
  assert.equal(await awaitStartCleanup(shared, 20), false, "the second start's release is still running");
  finishSecond();
  assert.equal(await awaitStartCleanup(shared, 1000), true);
});
