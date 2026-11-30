// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRemoteInputGate } from "./stream-input-gate.ts";
import { remoteInputAllowed } from "./stream-liveness.ts";

const client = readFileSync(fileURLToPath(new URL("./neko-client.ts", import.meta.url)), "utf8");
const viewer = readFileSync(fileURLToPath(new URL("./stream-viewer.tsx", import.meta.url)), "utf8");

function fakeControl() {
  const sent: string[] = [];
  const record = (name: string) => () => {
    sent.push(name);
  };
  const control = {
    buttonDown: record("buttonDown"),
    buttonUp: record("buttonUp"),
    keyDown: record("keyDown"),
    keyUp: record("keyUp"),
    keyPress: record("keyPress"),
    move: record("move"),
    paste: record("paste"),
    scroll: record("scroll"),
    touchBegin: record("touchBegin"),
    touchEnd: record("touchEnd"),
    touchUpdate: record("touchUpdate"),
  };
  return { control, sent };
}

function sendEverything(control: ReturnType<typeof fakeControl>["control"]) {
  control.keyDown();
  control.keyUp();
  control.keyPress();
  control.buttonDown();
  control.buttonUp();
  control.touchBegin();
  control.touchUpdate();
  control.touchEnd();
  control.scroll();
  control.move();
  control.paste();
}

test("the gate starts closed: nothing reaches the remote page before the picture is declared live", () => {
  const { control, sent } = fakeControl();
  const gate = createRemoteInputGate();
  gate.install(control);
  assert.equal(gate.isBlocked(), true);
  sendEverything(control);
  assert.deepEqual(sent, []);
});

test("input is allowed only while the stream says live and the picture is moving, in every other state it is not", () => {
  for (const streamDisplay of ["connecting", "trouble"] as const) {
    for (const pictureIsLive of [true, false]) {
      assert.equal(remoteInputAllowed({ pictureIsLive, streamDisplay }), false, `${streamDisplay} / picture ${pictureIsLive}`);
    }
  }
  assert.equal(remoteInputAllowed({ pictureIsLive: false, streamDisplay: "live" }), false, "frozen");
  assert.equal(remoteInputAllowed({ pictureIsLive: true, streamDisplay: "live" }), true, "live");
});

test("a clipboard read that started in one live period is dropped when it finishes in a later one", () => {
  const gate = createRemoteInputGate();
  gate.setBlocked(false);
  const sameLivePeriod = gate.startLivePeriodGuard();
  assert.equal(sameLivePeriod(), true);
  gate.setBlocked(true);
  assert.equal(sameLivePeriod(), false, "frozen");
  gate.setBlocked(false);
  assert.equal(sameLivePeriod(), false, "live again, but not the period the read started in");
  assert.equal(gate.startLivePeriodGuard()(), true);
});

test("the viewer opens the gate only from remoteInputAllowed, closes it on unmount, and gates the clipboard sheet's paste", () => {
  assert.match(viewer, /const inputAllowed = remoteInputAllowed\(\{ pictureIsLive, streamDisplay: status\.display \}\);/);
  assert.match(viewer, /setNekoRemoteInputBlocked\(!inputAllowed\);\s*return \(\) => setNekoRemoteInputBlocked\(true\);/);
  assert.match(viewer, /getPasteText=\{\(\) => \{\s*if \(!inputAllowed\) \{\s*return null;/);
  const read = client.slice(client.indexOf("export async function pasteLocalClipboardIntoNeko"));
  assert.match(read, /startLivePeriodGuard\(\);\s*const text = await readNavigatorClipboard\(\);\s*[^]*?if \(!stillSameLivePeriod\(\)\) \{\s*return false;/);
});

test("while the picture is not live, no key, tap, touch, scroll or paste reaches the remote page", () => {
  const { control, sent } = fakeControl();
  const gate = createRemoteInputGate();
  gate.install(control);
  gate.setBlocked(true);
  sendEverything(control);
  assert.deepEqual(sent, []);
});

test("when the picture is live again, input reaches the remote page again", () => {
  const { control, sent } = fakeControl();
  const gate = createRemoteInputGate();
  gate.install(control);
  gate.setBlocked(true);
  control.keyDown();
  gate.setBlocked(false);
  sendEverything(control);
  assert.equal(sent.length, 11);
  assert.equal(sent[0], "keyDown");
});

test("the gate passes the arguments through and puts the original methods back when removed", () => {
  const calls: unknown[][] = [];
  const control = { paste: (...args: unknown[]) => void calls.push(args) };
  const original = control.paste;
  const gate = createRemoteInputGate();
  gate.setBlocked(false);
  const restore = gate.install(control);
  control.paste("abc");
  assert.deepEqual(calls, [["abc"]]);
  restore();
  assert.equal(control.paste, original);
});

test("the typed-text and paste helpers refuse while blocked, and the viewer sets the block from the Live dot's state", () => {
  assert.match(client, /export function typeNekoKeyForAdapter[^\n]*\{\n\s*if \(remoteInputGate\.isBlocked\(\)\)/);
  assert.match(client, /export function dispatchNekoKeysymForAdapter[^\n]*\{\n\s*if \(remoteInputGate\.isBlocked\(\)\)/);
  assert.match(client, /export function pasteTextIntoNeko[\s\S]*?remoteInputGate\.isBlocked\(\)/);
  assert.match(client, /remoteInputGate\.install\(neko\.control\)/);
  assert.match(viewer, /const pictureStalled = status\.display === "live" && !pictureIsLive;/);
  assert.match(viewer, /<StatusDot pictureStalled=\{pictureStalled\}/);
});

test("the veil says what is happening, offers Try again and Stop, and adds no timer", () => {
  const at = viewer.indexOf('slot="stalled-veil"');
  const veil = viewer.slice(at - 300, at + 300);
  assert.match(veil, /pictureStalled && !error/);
  assert.match(veil, /\{ label: "Try again", onClick: onRetry \}/);
  assert.match(veil, /\{ label: "Stop", onClick: onStop \}/);
  assert.match(veil, /Reconnecting\. Nothing you type is sent until this is live again\./);
  const notice = viewer.slice(viewer.indexOf("function SurfaceNotice"), viewer.indexOf("function BrowserSurface"));
  assert.doesNotMatch(notice, /setTimeout|setInterval/);
  assert.match(notice, /absolute inset-0/);
  const hook = viewer.slice(viewer.indexOf("function usePictureIsLive"), viewer.indexOf("function StatusDot"));
  assert.equal(hook.match(/setTimeout\(/g)?.length, 2);
});

test("the dialog does not move focus onto the back link when it opens, but keyboard users still land inside it", () => {
  assert.match(viewer, /initialFocus=\{\(openType\) => openType === "keyboard"\}/);
});

test("the strip beside the picture takes the page background once the first frame is up, and stays dark while loading", () => {
  const css = readFileSync(fileURLToPath(new URL("./stream.css", import.meta.url)), "utf8");
  assert.match(
    css,
    /\.pdpp-stream-frame:not\(\[data-pdpp-stream-loading\]\) \[data-pdpp-neko-client\] \{\s*--pdpp-stream-video-matte: var\(--background\);/
  );
  assert.match(viewer, /data-pdpp-stream-loading=\{showLoadingOverlay \|\| undefined\}/);
});

test("the veil's buttons are spaced by the container, not by a text space", () => {
  const notice = viewer.slice(viewer.indexOf("function SurfaceNotice"), viewer.indexOf("function BrowserSurface"));
  assert.match(notice, /pdpp-stream-notice-actions/);
  const css = readFileSync(fileURLToPath(new URL("./stream.css", import.meta.url)), "utf8");
  assert.match(css, /\.pdpp-stream-notice-actions \{\s*display: flex;\s*justify-content: center;\s*gap: 0\.5rem;/);
});
