// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { waitForFixtureSnapshot } from "./helpers/wait-for-fixture-snapshot.ts";

for (const initial of ["opening", "off"] as const) {
  test(`a wait starting at ${initial} advances only when the route changes`, async (t) => {
    let status: string = initial;
    let reads = 0;
    const listeners = new Set<() => void>();
    const result = waitForFixtureSnapshot(
      () => {
        reads++;
        return status;
      },
      (notify) => {
        listeners.add(notify);
        return () => void listeners.delete(notify);
      },
      (snapshot) => snapshot === "on",
      t.signal
    );

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(reads, 1, "no timer or background polling is needed");
    assert.equal(listeners.size, 1);
    status = "on";
    for (const notify of listeners) notify();
    assert.equal(await result, "on");
    assert.equal(listeners.size, 0);
  });
}

test("a snapshot reached before subscription is still observed", async (t) => {
  const listeners = new Set<() => void>();
  const result = await waitForFixtureSnapshot(
    () => "on",
    (notify) => {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
    (snapshot) => snapshot === "on",
    t.signal
  );
  assert.equal(result, "on");
  assert.equal(listeners.size, 0);
});

test("cancelling a fixture wait removes its observer", async () => {
  const controller = new AbortController();
  const listeners = new Set<() => void>();
  const result = waitForFixtureSnapshot(
    () => "opening",
    (notify) => {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
    (snapshot) => snapshot === "on",
    controller.signal
  );
  const rejected = assert.rejects(result, /fixture stopped/);
  controller.abort(new Error("fixture stopped"));
  await rejected;
  assert.equal(listeners.size, 0);
});
