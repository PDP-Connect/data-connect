// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createPictureFrameEpoch, FROZEN_AFTER_MS, framesGoneQuiet } from "./stream-liveness.ts";
import { createRemoteInputGate } from "./stream-input-gate.ts";

const viewer = readFileSync(fileURLToPath(new URL("./stream-viewer.tsx", import.meta.url)), "utf8");
const client = readFileSync(fileURLToPath(new URL("./neko-client.ts", import.meta.url)), "utf8");

function frameGate() {
  const gate = createRemoteInputGate();
  const sent: string[] = [];
  const control = { keyDown: () => sent.push("key") };
  gate.install(control);
  const picture = createPictureFrameEpoch((live) => gate.setBlocked(!live));
  return { control, picture, sent };
}

test("input stays closed until a rendered frame arrives", () => {
  const { control, picture, sent } = frameGate();
  const frame = picture.reset();
  control.keyDown();
  assert.deepEqual(sent, [], "attaching a watcher is not a frame");
  frame("frame");
  control.keyDown();
  assert.deepEqual(sent, ["key"]);
});

test("a callback from the replaced session cannot open input", () => {
  const { control, picture, sent } = frameGate();
  const oldFrame = picture.reset();
  oldFrame("frame");
  const replacementFrame = picture.reset();
  oldFrame("frame");
  control.keyDown();
  assert.deepEqual(sent, []);
  replacementFrame("frame");
  control.keyDown();
  assert.deepEqual(sent, ["key"]);
});

test("visibility recovery waits for a new rendered frame", () => {
  const { control, picture, sent } = frameGate();
  const replacementFrame = picture.reset();
  replacementFrame("frame");
  const recoveredFrame = picture.reset();
  replacementFrame("frame");
  control.keyDown();
  assert.deepEqual(sent, []);
  recoveredFrame("frame");
  control.keyDown();
  assert.deepEqual(sent, ["key"]);
});

test("frames that keep arriving are not quiet, and the next check waits out the rest of the window", () => {
  assert.deepEqual(framesGoneQuiet({ lastFrameAtMs: 0, nowMs: 1000 }), { quiet: false, recheckInMs: FROZEN_AFTER_MS - 1000 });
});

test("frames that stop for a few seconds are quiet", () => {
  assert.deepEqual(framesGoneQuiet({ lastFrameAtMs: 0, nowMs: FROZEN_AFTER_MS }), { quiet: true });
  assert.ok(FROZEN_AFTER_MS <= 5000, "within a few seconds");
});

test("the Live dot owns one timeout, driven by shown frames, and no polling interval", () => {
  const hook = viewer.slice(viewer.indexOf("function usePictureIsLive"), viewer.indexOf("function StatusDot"));
  assert.equal(hook.match(/setTimeout\(/g)?.length, 2, "armed once from a frame, re-armed once from its own check");
  assert.doesNotMatch(hook, /setInterval/);
  assert.match(hook, /clearTimeout\(timer\)/);
  assert.match(hook, /window\.addEventListener\("offline", onOffline\)/);
  assert.match(client, /requestVideoFrameCallback\(onFrame\)/);
  assert.match(client, /addEventListener\("mute", onMute\)/);
  assert.match(client, /addEventListener\("emptied", refresh/);
  assert.match(hook, /video\?\.srcObject \?\? null\) !== watchedStream/);
  assert.match(hook, /\}, \[streamSaysLive, session\]\)/);
  assert.match(hook, /document\.addEventListener\("visibilitychange", restart\)/);
  assert.match(hook, /watchNekoVideoFrames\(\(signal\) => \{[^]*?onEpochSignal\(signal\)/);
  assert.doesNotMatch(hook, /onEpochSignal\("frame"\)/);
});
