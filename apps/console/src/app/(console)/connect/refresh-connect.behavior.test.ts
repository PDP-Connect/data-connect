// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { startConnectPolling } from "./poll-connect-status.ts";

test("connect does not start a second refresh while a 12-second refresh is running", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let inFlight = 0;
  let maximum = 0;
  const read = () => {
    inFlight += 1;
    maximum = Math.max(maximum, inFlight);
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        inFlight -= 1;
        resolve();
      }, 12_000)
    );
  };
  const visibility = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const cleanup = startConnectPolling({
    read,
    visibility,
    onStatus: () => true,
    onError: () => assert.fail("unexpected read failure"),
  });
  try {
    t.mock.timers.tick(5000);
    t.mock.timers.tick(5000);
    t.mock.timers.tick(5000);
    t.diagnostic(`maximum in-flight refreshes: ${maximum}`);
    assert.equal(maximum, 1, "a slow refresh must finish before another starts");
  } finally {
    cleanup();
    t.mock.timers.reset();
  }
});
