// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";

const poller = import("./poll-connect-status.ts");
function visibility() {
  const target = new EventTarget();
  return Object.assign(target, { visibilityState: "visible" });
}
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

test("polling waits for completion and backs off after a slow read", async (t) => {
  const { startConnectPolling } = await poller;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let calls = 0;
  let finish: (() => void) | undefined;
  const stop = startConnectPolling({
    visibility: visibility(),
    read: () => {
      calls += 1;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
    onStatus: () => true,
    onError: () => assert.fail("read should not fail"),
  });
  try {
    t.mock.timers.tick(5000);
    t.mock.timers.tick(12_000);
    assert.equal(calls, 1);
    assert.ok(finish);
    finish();
    await flush();
    t.mock.timers.tick(23_999);
    await flush();
    assert.equal(calls, 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(calls, 2);
  } finally {
    stop();
    t.mock.timers.reset();
  }
});

test("failed reads back off to a bounded maximum and recover", async (t) => {
  const { startConnectPolling } = await poller;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let calls = 0;
  let failures = 0;
  const stop = startConnectPolling({
    visibility: visibility(),
    read: () => {
      calls += 1;
      return calls < 5 ? Promise.reject(new Error("temporarily unavailable")) : Promise.resolve();
    },
    onStatus: () => true,
    onError: () => {
      failures += 1;
    },
  });
  try {
    for (const delay of [5000, 10_000, 20_000, 30_000, 30_000]) {
      t.mock.timers.tick(delay);
      // biome-ignore lint/performance/noAwaitInLoops: Each simulated interval must settle before the next clock advance.
      await flush();
    }
    assert.equal(calls, 5);
    assert.equal(failures, 4);
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(calls, 6);
  } finally {
    stop();
    t.mock.timers.reset();
  }
});

test("hidden tabs pause and returning starts one read without overlapping an existing read", async (t) => {
  const { startConnectPolling } = await poller;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const document = visibility();
  let calls = 0;
  let finish: (() => void) | undefined;
  let statuses = 0;
  let signal: AbortSignal | undefined;
  const stop = startConnectPolling({
    visibility: document,
    read: (given) => {
      signal = given;
      calls += 1;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
    onStatus: () => {
      statuses += 1;
      return true;
    },
    onError: () => assert.fail("read should not fail"),
  });
  try {
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    t.mock.timers.tick(20_000);
    assert.equal(calls, 0);
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(calls, 1);
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(signal?.aborted, true);
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(calls, 1);
    assert.ok(finish);
    finish();
    await flush();
    assert.equal(statuses, 0);
    t.mock.timers.tick(5000);
    assert.equal(calls, 2);
  } finally {
    stop();
    t.mock.timers.reset();
  }
});

test("a completed connection stops and an idle attempt has a ten-minute limit", async (t) => {
  const { startConnectPolling } = await poller;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let connectedReads = 0;
  let waitingReads = 0;
  const document = visibility();
  const done = startConnectPolling({
    visibility: document,
    read: () => {
      connectedReads += 1;
      return Promise.resolve();
    },
    onStatus: () => false,
    onError: () => assert.fail(),
  });
  const waiting = startConnectPolling({
    visibility: document,
    read: () => {
      waitingReads += 1;
      return Promise.resolve();
    },
    onStatus: () => true,
    onError: () => assert.fail(),
  });
  try {
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(connectedReads, 1);
    assert.equal(waitingReads, 1);
    t.mock.timers.tick(600_000);
    await flush();
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    assert.equal(connectedReads, 1);
    assert.equal(waitingReads, 1);
  } finally {
    done();
    waiting();
    t.mock.timers.reset();
  }
});
