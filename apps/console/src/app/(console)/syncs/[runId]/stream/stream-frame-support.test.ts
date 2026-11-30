// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as client from "./neko-client.ts";
import { createPictureFrameEpoch } from "./stream-liveness.ts";
import { createRemoteInputGate } from "./stream-input-gate.ts";
const viewer = readFileSync(fileURLToPath(new URL("./stream-viewer.tsx", import.meta.url)), "utf8");
const watch = (element: HTMLElement, signal: (s: "frame" | "stopped") => void) =>
  (client as typeof client & { watchMediaElementFrames: (e: HTMLElement, s: typeof signal) => (() => void) | null }).watchMediaElementFrames(element, signal);
function image() { return Object.assign(new EventTarget(), { tagName: "IMG" }) as unknown as HTMLImageElement; }
function video(callback?: (cb: () => void) => number) {
  return Object.assign(new EventTarget(), { tagName: "VIDEO", srcObject: null, requestVideoFrameCallback: callback, cancelVideoFrameCallback: () => {} }) as unknown as HTMLVideoElement;
}
test("current image load opens input; old element and session loads do not", () => {
  const gate = createRemoteInputGate();
  const sent: string[] = [];
  const control = { keyDown: () => sent.push("key") };
  gate.install(control);
  const epoch = createPictureFrameEpoch((value) => gate.setBlocked(!value));
  const old = image();
  const oldSignal = epoch.reset();
  const stop = watch(old, oldSignal);
  const current = image();
  stop?.();
  const signal = epoch.reset();
  watch(current, signal);
  old.dispatchEvent(new Event("load"));
  oldSignal("frame");
  control.keyDown();
  assert.deepEqual(sent, []);
  current.dispatchEvent(new Event("load"));
  control.keyDown();
  assert.deepEqual(sent, ["key"]);
});
test("video without frame callbacks stays closed and immediately offers only Stop", () => {
  let live = false;
  assert.equal(watch(video(), () => { live = true; }), null);
  assert.equal(live, false);
  assert.match(viewer, /This browser cannot confirm the picture is live, so typing is turned off\. Update the browser or use a different one\./);
  assert.match(viewer, /pictureUnsupported \? \[\{ label: "Stop", onClick: onStop \}\]/);
  assert.match(viewer, /setPictureUnsupported\([^]*requestVideoFrameCallback/);
});
test("video with frame callbacks is supported", () => {
  const stop = watch(video(() => 1), () => {});
  assert.equal(typeof stop, "function");
  stop?.();
  assert.match(viewer, /typeof .*requestVideoFrameCallback !== "function"/);
});
test("video callback opens input and a cancelled callback cannot reopen it", () => {
  let callback = () => {};
  let live = false;
  const stop = watch(video((cb) => { callback = cb; return 1; }), () => { live = true; });
  assert.equal(live, false);
  callback();
  assert.equal(live, true);
  live = false;
  stop?.();
  callback();
  assert.equal(live, false);
});
