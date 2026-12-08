// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { bootPairwiseIdentity, createPairwiseShutdownHandle } from "../server/pairwise-as-bindings.ts";
import { createStartOwner } from "../server/start-cancellation.ts";
import { closeStorageOnCliShutdown, createCliStorageClose, runCliStartup, shutdownStorageClose } from "../server/index.ts";

const deferred = () => {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

function storage(calls: string[]) {
  return {
    closeDb: () => void calls.push("closeDb"),
    closePostgresStorage: async () => void calls.push("closePostgresStorage"),
    drainConnectorInstanceIndexWork: async () => undefined,
  };
}

// The signal listeners are installed before `startServer` resolves. The handle is made before any pairwise storage
// work starts and is published to the host at once, so a signal that arrives while the first boot write is still
// running reaches a drain that can wait for it.
test("a signal that arrives during a deferred boot write waits for the write before storage closes", async () => {
  const calls: string[] = [];
  const handle = createPairwiseShutdownHandle();
  const write = deferred();
  const boot = bootPairwiseIdentity(handle, async () => {
    calls.push("boot write started");
    await write.promise;
    calls.push("boot write finished");
  });
  await new Promise((resolve) => setImmediate(resolve));

  const shutdown = shutdownStorageClose({
    ...storage(calls),
    drainPairwiseBackfill: (ms) => handle.drain(ms),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["boot write started"], "storage is still open while the write is pending");
  assert.equal(handle.signal.aborted, true, "the drain asked the work to stop");

  write.release();
  await boot;
  assert.deepEqual(await shutdown, { closed: true });
  assert.deepEqual(calls, ["boot write started", "boot write finished", "closePostgresStorage", "closeDb"]);
});

test("a signal that arrives during a boot write that outlasts the deadline leaves storage open", async () => {
  const calls: string[] = [];
  const handle = createPairwiseShutdownHandle();
  const write = deferred();
  const boot = bootPairwiseIdentity(handle, () => write.promise);
  const outcome = await shutdownStorageClose({
    ...storage(calls),
    drainPairwiseBackfill: () => handle.drain(20),
  });
  assert.equal(outcome.closed, false);
  assert.deepEqual(calls, []);
  write.release();
  await boot;
});

test("a boot that starts after the signal does not start its storage work", async () => {
  const handle = createPairwiseShutdownHandle();
  await handle.drain(20);
  let started = false;
  await bootPairwiseIdentity(handle, async () => {
    started = true;
  });
  assert.equal(started, false);
});

// The CLI installs its signal listeners before it calls `startServer`. It makes the handle first, so a signal that
// arrives before the server has published anything still has a drain to run, and a boot that begins afterwards finds
// the work already aborted.
test("a signal before startServer has run still drains, and the boot that follows does not start", async () => {
  const calls: string[] = [];
  const handle = createPairwiseShutdownHandle();
  const outcome = await closeStorageOnCliShutdown(handle, { ...storage(calls), onDrainTimeout: () => undefined });
  assert.deepEqual(outcome, { closed: true });
  assert.equal(handle.signal.aborted, true);
  let started = false;
  await bootPairwiseIdentity(handle, async () => {
    started = true;
  });
  assert.equal(started, false, "a boot that begins after shutdown began never starts its storage work");
});

test("a signal during a boot write drains through the CLI's close", async () => {
  const calls: string[] = [];
  const handle = createPairwiseShutdownHandle();
  const write = deferred();
  const boot = bootPairwiseIdentity(handle, async () => {
    calls.push("boot write started");
    await write.promise;
    calls.push("boot write finished");
  });
  await new Promise((resolve) => setImmediate(resolve));
  const close = closeStorageOnCliShutdown(handle, storage(calls));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["boot write started"]);
  write.release();
  await boot;
  assert.deepEqual(await close, { closed: true });
  assert.deepEqual(calls, ["boot write started", "boot write finished", "closePostgresStorage", "closeDb"]);
});

// The CLI's startup and its close, with `startServer` stood in by `start`. The CLI closes storage through one
// function, made from the handle it created before its signal listeners, whether startup ends in a result, a failure
// or a signal; and calling it twice (a signal during a failed start) closes once.
function lifecycle(calls: string[], handle = createPairwiseShutdownHandle()) {
  const closeStorage = createCliStorageClose(handle, { ...storage(calls), onDrainTimeout: () => undefined });
  const events: string[] = [];
  const run = (start: () => Promise<string>) =>
    runCliStartup({
      closeStorage,
      onFailed: (error, outcome) => void events.push(`failed: ${(error as Error).message}, closed=${outcome.closed}`),
      onStarted: (result) => void events.push(`started: ${result}`),
      start,
    });
  return { closeStorage, events, handle, run };
}

test("a startup that succeeds hands over its result and closes nothing", async () => {
  const calls: string[] = [];
  const { events, run } = lifecycle(calls);
  await run(async () => "ready");
  assert.deepEqual(events, ["started: ready"]);
  assert.deepEqual(calls, []);
});

test("a startup that fails closes storage through the guarded close, once", async () => {
  const calls: string[] = [];
  const { events, run } = lifecycle(calls);
  await run(async () => {
    throw new Error("listen failed");
  });
  assert.deepEqual(events, ["failed: listen failed, closed=true"]);
  assert.deepEqual(calls, ["closePostgresStorage", "closeDb"]);
});

test("a startup that fails during a pending boot write waits for the write before it closes storage", async () => {
  const calls: string[] = [];
  const { events, handle, run } = lifecycle(calls);
  const write = deferred();
  const bootStarted = deferred();
  const failed = run(async () => {
    // biome-ignore lint/complexity/noVoid: the boot write is deliberately left running when startup fails.
    void bootPairwiseIdentity(handle, async () => {
      calls.push("boot write started");
      bootStarted.release();
      await write.promise;
      calls.push("boot write finished");
    });
    await bootStarted.promise;
    throw new Error("listen failed");
  });
  await bootStarted.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["boot write started"], "storage stays open while the write is pending");
  assert.deepEqual(events, []);
  write.release();
  await failed;
  assert.deepEqual(calls, ["boot write started", "boot write finished", "closePostgresStorage", "closeDb"]);
  assert.deepEqual(events, ["failed: listen failed, closed=true"]);
});

test("a signal that arrives during a failed start shares the one close", async () => {
  const calls: string[] = [];
  const { closeStorage, run } = lifecycle(calls);
  const failed = run(async () => {
    throw new Error("listen failed");
  });
  const fromSignal = closeStorage();
  await failed;
  assert.deepEqual(await fromSignal, { closed: true });
  assert.deepEqual(calls, ["closePostgresStorage", "closeDb"], "storage was closed once, not twice");
});

test("a failure after a signal already closed storage does not close it again", async () => {
  const calls: string[] = [];
  const { closeStorage, run } = lifecycle(calls);
  await closeStorage();
  await run(async () => {
    throw new Error("listen failed");
  });
  assert.deepEqual(calls, ["closePostgresStorage", "closeDb"]);
});

test("a failed start whose boot write outlasts the deadline leaves storage open and says so", async () => {
  const calls: string[] = [];
  const { events, handle, run } = lifecycle(calls);
  const write = deferred();
  await run(async () => {
    // biome-ignore lint/complexity/noVoid: the boot write is deliberately left running when startup fails.
    void bootPairwiseIdentity(handle, () => write.promise);
    throw new Error("listen failed");
  });
  assert.deepEqual(events, ["failed: listen failed, closed=false"]);
  assert.deepEqual(calls, []);
  write.release();
});

// A real failure to close a storage backend must not hide the startup error, and must not throw out of the close:
// the CLI then ends in an explicit failing result that keeps both errors.
test("shutdownStorageClose reports a storage close that throws instead of throwing", async () => {
  const calls: string[] = [];
  const closeError = new Error("database is locked");
  const outcome = await shutdownStorageClose({
    closeDb: () => {
      throw closeError;
    },
    closePostgresStorage: async () => void calls.push("closePostgresStorage"),
    drainConnectorInstanceIndexWork: async () => undefined,
  });
  assert.deepEqual(outcome, { closeFailed: true, closed: false, err: closeError });
  assert.deepEqual(calls, ["closePostgresStorage"]);
});

test("shutdownStorageClose reports a rejected Postgres close and does not go on to closeDb", async () => {
  const calls: string[] = [];
  const closeError = new Error("pool is gone");
  const outcome = await shutdownStorageClose({
    closeDb: () => void calls.push("closeDb"),
    closePostgresStorage: async () => {
      throw closeError;
    },
    drainConnectorInstanceIndexWork: async () => undefined,
  });
  assert.deepEqual(outcome, { closeFailed: true, closed: false, err: closeError });
  assert.deepEqual(calls, []);
});

test("a failed start whose storage close also fails keeps both errors and ends in a failing result", async () => {
  const calls: string[] = [];
  const closeError = new Error("database is locked");
  const startError = new Error("listen failed");
  const handle = createPairwiseShutdownHandle();
  const closeStorage = createCliStorageClose(handle, {
    ...storage(calls),
    closeDb: () => {
      throw closeError;
    },
    onDrainTimeout: () => undefined,
  });
  const seen: Array<{ closeErr: unknown; err: unknown }> = [];
  const result = await runCliStartup({
    closeStorage,
    onFailed: (err, outcome) => void seen.push({ closeErr: outcome.closed ? undefined : outcome.err, err }),
    onStarted: () => undefined,
    start: async () => {
      throw startError;
    },
  });
  assert.deepEqual(seen, [{ closeErr: closeError, err: startError }]);
  assert.equal(result.ok, false);
});

test("a close function that itself rejects still reaches onFailed with the original error", async () => {
  const startError = new Error("listen failed");
  const closeError = new Error("close blew up");
  const seen: Array<{ closeErr: unknown; err: unknown }> = [];
  const result = await runCliStartup({
    closeStorage: async () => {
      throw closeError;
    },
    onFailed: (err, outcome) => void seen.push({ closeErr: outcome.closed ? undefined : outcome.err, err }),
    onStarted: () => undefined,
    start: async () => {
      throw startError;
    },
  });
  assert.deepEqual(seen, [{ closeErr: closeError, err: startError }]);
  assert.equal(result.ok, false);
});

test("a startup that succeeds ends in an explicit ok result", async () => {
  const result = await runCliStartup({
    closeStorage: async () => ({ closed: true }),
    onFailed: () => undefined,
    onStarted: () => undefined,
    start: async () => "ready",
  });
  assert.equal(result.ok, true);
});

// A failed start whose clean-up is still running carries a promise for it on the error. The CLI waits for that promise
// before it closes storage; when the wait runs out it leaves storage open and says so.
async function startThatFails(thrown: unknown, release: () => Promise<void>): Promise<never> {
  const owner = createStartOwner({ cleanupDeadlineMs: 5, logger: {}, signal: new AbortController().signal });
  return owner.run(async () => {
    owner.own("scheduler", release);
    throw thrown;
  });
}

test("settled waits for every tracked write however long it takes, and never rejects", async () => {
  const handle = createPairwiseShutdownHandle();
  const slow = deferred();
  handle.track(slow.promise);
  handle.track(Promise.reject(new Error("a write failed"))).catch(() => undefined);
  let done = false;
  const settled = handle.settled().then(() => void (done = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false, "a write is still running");
  slow.release();
  await settled;
  assert.equal(done, true);
});

test("the CLI closes storage only after the failed start's clean-up has settled", async () => {
  const calls: string[] = [];
  const running = deferred();
  const outcome = runCliStartup({
    closeStorage: async () => {
      calls.push("closeStorage");
      return { closed: true };
    },
    onFailed: (_error, closeOutcome) => void calls.push(`failed closed=${closeOutcome.closed}`),
    onStarted: () => undefined,
    start: () => startThatFails(new Error("listen failed"), () => running.promise),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [], "storage stays open while the clean-up runs");
  running.release();
  await outcome;
  assert.deepEqual(calls, ["closeStorage", "failed closed=true"]);
});

// The clean-up outlasts both the owner's deadline and the CLI's wait; storage must stay open whatever was thrown.
for (const [name, thrown] of [
  ["an error", new Error("listen failed")],
  ["a frozen error", Object.freeze(new Error("listen failed"))],
  ["a string", "listen failed"],
] as const) {
  test(`the CLI leaves storage open when the clean-up of a start that threw ${name} outlasts the wait`, async () => {
    const calls: string[] = [];
    const seen: Array<{ closed: boolean; message: string | undefined }> = [];
    const result = await runCliStartup({
      cleanupWaitMs: 5,
      closeStorage: async () => {
        calls.push("closeStorage");
        return { closed: true };
      },
      onFailed: (_error, closeOutcome) =>
        void seen.push({ closed: closeOutcome.closed, message: closeOutcome.closed ? undefined : (closeOutcome.err as Error).message }),
      onStarted: () => undefined,
      start: () => startThatFails(thrown, () => new Promise<void>(() => undefined)),
    });
    assert.equal(result.ok, false);
    assert.deepEqual(calls, [], "storage was not closed under the running work");
    assert.equal(seen[0]?.closed, false);
    assert.match(seen[0]?.message ?? "", /still running/);
  });
}

// One frozen Error can be thrown by two start attempts (a cached dependency failure). The error is the key, so the
// second attempt, which holds nothing, must not hide the first attempt's release that is still running.
test("two starts that throw one frozen error: both waits report running until the first start's release ends", async () => {
  const shared = Object.freeze(new Error("cached dependency failure"));
  const stuck = deferred();
  const firstFailure = await startThatFails(shared, () => stuck.promise).catch((error: unknown) => error);
  const secondFailure = await startThatFails(shared, async () => undefined).catch((error: unknown) => error);
  assert.equal(firstFailure, shared);
  assert.equal(secondFailure, shared);

  const waitFor = async (limitMs: number) => {
    const calls: string[] = [];
    const seen: boolean[] = [];
    const result = await runCliStartup({
      cleanupWaitMs: limitMs,
      closeStorage: async () => {
        calls.push("closeStorage");
        return { closed: true };
      },
      onFailed: (_error, closeOutcome) => void seen.push(closeOutcome.closed),
      onStarted: () => undefined,
      start: () => Promise.reject(shared),
    });
    return { calls, result, seen };
  };

  // The second attempt had nothing to wait for, and it ran last; the first attempt's release still counts.
  const whileRunning = await waitFor(5);
  assert.equal(whileRunning.result.ok, false);
  assert.deepEqual(whileRunning.calls, [], "storage stays open under the first start's running release");
  assert.deepEqual(whileRunning.seen, [false]);

  stuck.release();
  const afterRelease = await waitFor(1000);
  assert.deepEqual(afterRelease.calls, ["closeStorage"], "storage closes once the first release has ended");
  assert.deepEqual(afterRelease.seen, [true]);
});
