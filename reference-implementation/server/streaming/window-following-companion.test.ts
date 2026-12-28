// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { CdpCompanion } from "./cdp-adapter.ts";
import { createWindowFollowingCompanion } from "./window-following-companion.ts";

type Frame = Parameters<Parameters<CdpCompanion["onFrame"]>[0]>[0];
type OutputEvent = Parameters<Parameters<CdpCompanion["onEvent"]>[0]>[0];

function fakeWindow(name: string, calls: string[], start: () => Promise<void> = () => Promise.resolve()) {
  let onFrame: (frame: Frame) => void = () => undefined;
  let onEvent: (event: OutputEvent) => void = () => undefined;
  const companion: CdpCompanion = {
    ackFrame: () => Promise.resolve(),
    browser_session_id: "bs",
    dispatch: (event) => {
      calls.push(`${name} ${(event as { type: string }).type}`);
      return Promise.resolve();
    },
    onEvent: (handler) => {
      onEvent = handler;
      return () => undefined;
    },
    onFrame: (handler) => {
      onFrame = handler;
      return () => undefined;
    },
    readRemoteSelection: () => Promise.resolve(name),
    start: async () => {
      await start();
      calls.push(`${name} start`);
    },
    stop: () => {
      calls.push(`${name} stop`);
      return Promise.resolve();
    },
  };
  return {
    companion,
    emit: (event: OutputEvent) => onEvent(event),
    paint: () => onFrame({ data: name, metadata: null, sessionId: 1 }),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function signIn(startSecond?: () => Promise<void>) {
  const calls: string[] = [];
  const seen: string[] = [];
  const events: string[] = [];
  const page = fakeWindow("page", calls);
  const second = fakeWindow("second", calls, startSecond);
  const companion = createWindowFollowingCompanion({
    log: () => undefined,
    openWindow: () => ({
      close: () => {
        calls.push("second close");
        return Promise.reject(new Error("the page does not want to close"));
      },
      companion: second.companion,
    }),
    page: page.companion,
  });
  companion.onFrame((frame) => seen.push(frame.data));
  companion.onEvent((event) => events.push(`${event.kind} ${event.url ?? event.targetId}`));
  return { calls, companion, events, page, second, seen };
}

test("a second window comes to the front, takes the input, and gives way when it closes", async () => {
  const { calls, companion, page, second, seen } = signIn();
  await companion.start({ height: 600, width: 800 });
  page.paint();
  page.emit({ kind: "popup_opened", targetId: "T2" });
  await settle();
  page.paint();
  second.paint();
  await companion.dispatch({ type: "text" });
  assert.deepEqual(seen, ["page", "second"]);

  page.emit({ kind: "popup_closed", targetId: "T2" });
  await settle();
  second.paint();
  page.paint();
  await companion.dispatch({ type: "text" });
  assert.deepEqual(seen, ["page", "second", "page"]);
  assert.deepEqual(calls, ["page start", "second start", "second text", "second stop", "page viewport", "page text"]);
});

test("the address always belongs to the window that is shown", async () => {
  const { companion, events, page, second } = signIn();
  await companion.start();
  page.emit({ kind: "url_changed", url: "https://a.example/" });
  page.emit({ kind: "popup_opened", targetId: "T2", url: "https://b.example/" });
  await settle();
  page.emit({ kind: "url_changed", url: "https://a.example/later" });
  second.emit({ kind: "url_changed", url: "https://b.example/form" });
  page.emit({ kind: "popup_closed", targetId: "T2" });
  await settle();
  assert.deepEqual(events, [
    "url_changed https://a.example/",
    "popup_opened https://b.example/",
    "url_changed https://b.example/",
    "url_changed https://b.example/form",
    "popup_closed T2",
    "url_changed https://a.example/later",
  ]);
});

test("a viewer that joins later hears which window is shown, and its address", async () => {
  const { companion, page } = signIn();
  await companion.start();
  page.emit({ kind: "popup_opened", targetId: "T2", url: "https://b.example/" });
  await settle();
  const late: string[] = [];
  companion.onEvent((event) => late.push(`${event.kind} ${event.url}`));
  assert.deepEqual(late, ["popup_opened https://b.example/", "url_changed https://b.example/"]);
});

test("the person can go back from a second window that does not close, and never closes the first page", async () => {
  const { calls, companion, page } = signIn();
  await companion.start();
  page.emit({ kind: "popup_opened", targetId: "T2" });
  await settle();
  await companion.dispatch({ type: "close_window" });
  assert.equal(await companion.readRemoteSelection(), "page");
  await companion.dispatch({ type: "close_window" });
  assert.deepEqual(calls, ["page start", "second start", "second close", "second stop"]);
});

test("the first page stays when the second window cannot be shown", async () => {
  const { companion, events, page, seen } = signIn(() => Promise.reject(new Error("gone")));
  await companion.start();
  page.emit({ kind: "popup_opened", targetId: "T2" });
  await settle();
  page.paint();
  assert.deepEqual(seen, ["page"]);
  assert.deepEqual(events, []);
  assert.equal(await companion.readRemoteSelection(), "page");
});

test("stopping stops every window", async () => {
  const { calls, companion, page } = signIn();
  await companion.start();
  page.emit({ kind: "popup_opened", targetId: "T2" });
  await settle();
  await companion.stop();
  assert.deepEqual(calls.slice(-2), ["page stop", "second stop"]);
});

test("stopping does not wait for a window that is still starting", async () => {
  let giveUp: (reason: Error) => void = () => undefined;
  const { companion, page, second } = signIn(() => new Promise((_, reject) => (giveUp = reject)));
  const { stop } = second.companion;
  second.companion.stop = () => {
    giveUp(new Error("stopped"));
    return stop();
  };
  await companion.start();
  page.emit({ kind: "popup_opened", targetId: "T2" });
  await settle();
  await companion.stop();
});
