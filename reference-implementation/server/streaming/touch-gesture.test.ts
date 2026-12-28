// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createTouchGestures, type TouchPointer } from "./touch-gesture.ts";

function phone() {
  const sent: string[] = [];
  const timers = new Set<() => void>();
  const gestures = createTouchGestures({
    clearTimer: (timer) => timers.delete(timer as () => void),
    send: (event) => {
      sent.push(`${event.pointerType} ${event.action} ${event.x},${event.y}`);
      return Promise.resolve();
    },
    setTimer: (run) => {
      timers.add(run);
      return run;
    },
  });
  const touch = (action: TouchPointer["action"], x: number, y: number, pointerId = 0) =>
    gestures.handle({ action, pointerId, pointerType: "touch", type: "pointer", x, y });
  /** The finger has been down long enough to be a hold. */
  const holdTimePasses = async () => {
    for (const run of timers) {
      timers.delete(run);
      run();
    }
    await touch("pointermove", 0, 0, 99);
  };
  return { gestures, holdTimePasses, sent, timers, touch };
}

test("a tap is a click where the finger came down, also when the finger wobbles", async () => {
  const { sent, timers, touch } = phone();
  await touch("pointerdown", 100, 200);
  await touch("pointermove", 103, 204);
  assert.deepEqual(sent, []);
  await touch("pointerup", 103, 204);
  assert.deepEqual(sent, ["mouse pointerdown 100,200", "mouse pointerup 100,200"]);
  assert.equal(timers.size, 0);
});

test("a swipe is one touch from its first point on", async () => {
  const { sent, timers, touch } = phone();
  await touch("pointerdown", 100, 200);
  await touch("pointermove", 100, 180);
  await touch("pointermove", 100, 150);
  await touch("pointerup", 100, 140);
  assert.deepEqual(sent, [
    "touch pointerdown 100,200",
    "touch pointermove 100,180",
    "touch pointermove 100,150",
    "touch pointerup 100,140",
  ]);
  assert.equal(timers.size, 0);
});

test("a finger that stays down holds the mouse button until it is lifted", async () => {
  const { holdTimePasses, sent, touch } = phone();
  await touch("pointerdown", 100, 200);
  await holdTimePasses();
  assert.deepEqual(sent, ["mouse pointerdown 100,200"]);
  await touch("pointermove", 140, 200);
  await touch("pointerup", 150, 200);
  assert.deepEqual(sent.slice(1), ["mouse pointermove 140,200", "mouse pointerup 150,200"]);
});

test("a second press lets go of the first one, and its late lift does nothing", async () => {
  const { sent, touch } = phone();
  await touch("pointerdown", 100, 200, 0);
  await touch("pointermove", 100, 150, 0);
  await touch("pointerdown", 300, 200, 1);
  await touch("pointerup", 100, 150, 0);
  await touch("pointerup", 300, 200, 1);
  assert.deepEqual(sent.slice(2), [
    "touch pointercancel 100,200",
    "mouse pointerdown 300,200",
    "mouse pointerup 300,200",
  ]);
});

test("moves that wait behind a slow page become one move to the newest place", async () => {
  const sent: string[] = [];
  const unanswered: (() => void)[] = [];
  const gestures = createTouchGestures({
    send: (event) => {
      sent.push(`${event.action} ${event.y}`);
      return new Promise((resolve) => {
        unanswered.push(resolve);
      });
    },
  });
  const touch = (action: TouchPointer["action"], y: number) => gestures.handle({ action, pointerId: 0, x: 100, y });
  const all = [touch("pointerdown", 500)];
  for (let y = 480; y >= 200; y -= 10) {
    all.push(touch("pointermove", y));
    // The page has not answered the first inputs yet.
    if (y === 480) await new Promise((resolve) => setImmediate(resolve));
  }
  all.push(touch("pointerup", 190));
  let done = false;
  const finished = Promise.all(all).then(() => {
    done = true;
  });
  while (!done) {
    unanswered.shift()?.();
    // biome-ignore lint/performance/noAwaitInLoops: the page answers one input after the other.
    await new Promise((resolve) => setImmediate(resolve));
  }
  await finished;
  assert.deepEqual(sent, ["pointerdown 500", "pointermove 480", "pointermove 200", "pointerup 190"]);
});

test("a lift that arrives before its press makes a tap, and no button stays down", async () => {
  const { sent, timers, touch } = phone();
  await touch("pointerup", 100, 200);
  await touch("pointerdown", 100, 200);
  assert.deepEqual(sent, ["mouse pointerdown 100,200", "mouse pointerup 100,200"]);
  assert.equal(timers.size, 0);
  await touch("pointerdown", 100, 200);
  await touch("pointermove", 100, 150);
  assert.deepEqual(sent.slice(2), ["touch pointerdown 100,200", "touch pointermove 100,150"]);
});

test("a hold that is cancelled releases the button away from the page", async () => {
  const { holdTimePasses, sent, touch } = phone();
  await touch("pointerdown", 100, 200);
  await holdTimePasses();
  await touch("pointercancel", 100, 200);
  assert.deepEqual(sent.slice(1), ["mouse pointermove -1,-1", "mouse pointerup -1,-1"]);
});

test("a cancelled touch clicks nothing", async () => {
  const { sent, timers, touch } = phone();
  await touch("pointerdown", 100, 200);
  await touch("pointercancel", 100, 200);
  assert.deepEqual(sent, []);
  assert.equal(timers.size, 0);
});

test("one refused input does not hold up the next", async () => {
  let refuse = true;
  const sent: unknown[] = [];
  const gestures = createTouchGestures({
    send: (event) => {
      if (refuse) {
        refuse = false;
        return Promise.reject(new Error("refused"));
      }
      sent.push(event.action);
      return Promise.resolve();
    },
  });
  const tap = async (pointerId: number) => {
    await gestures.handle({ action: "pointerdown", pointerId, x: 1, y: 1 });
    await gestures.handle({ action: "pointerup", pointerId, x: 1, y: 1 });
  };
  await assert.rejects(tap(0), /refused/);
  await tap(1);
  assert.deepEqual(sent, ["pointerdown", "pointerup"]);
});
