// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { bootPairwiseIdentity, createPairwiseShutdownHandle } from "../server/pairwise-as-bindings.ts";
import { readFile } from "node:fs/promises";
import { closeStorageOnCliShutdown, shutdownStorageClose } from "../server/index.ts";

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

test("source: the CLI makes the shutdown handle before it registers its signal listeners and hands it to startServer", async () => {
  const source = await readFile(new URL("../server/index.ts", import.meta.url), "utf8");
  const cli = source.slice(source.indexOf("if (isMainModule(import.meta.url, process.argv[1]))"));
  const created = cli.indexOf("createPairwiseShutdownHandle()");
  const firstListener = cli.indexOf("process.on(");
  assert.ok(created >= 0, "the CLI block creates the handle");
  assert.ok(created < firstListener, "and does so before any process.on listener");
  assert.match(cli, /startServer\(\{[^]*?pairwiseShutdown,/u, "and passes it into startServer");
  assert.doesNotMatch(cli, /server\.drainPairwiseBackfill/u, "the close path does not depend on a field set after startServer resolves");
});
