// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { decideViewportPost } from "./stream-viewport-post-policy";

const portrait = { height: 797, width: 390 };
const portraitAddressBarHidden = { height: 853, width: 390 };
const landscape = { height: 390, width: 844 };
const base = { controlCommand: null, force: false, keyboardResizeSuppress: false, previousIsEstimate: false };

test("a phone's first viewport is posted", () => {
  assert.equal(decideViewportPost({ ...base, mobile: true, next: portrait, previous: null }).action, "post");
});

test("a phone is not resized when only its height changes (address bar, keyboard), so the remote never jumps", () => {
  const decision = decideViewportPost({ ...base, mobile: true, next: portraitAddressBarHidden, previous: portrait });
  assert.deepEqual(decision, { action: "suppress", reason: "same-orientation" });
});

test("a phone is resized on a real orientation change", () => {
  assert.equal(decideViewportPost({ ...base, mobile: true, next: landscape, previous: portrait }).action, "post");
  assert.equal(decideViewportPost({ ...base, mobile: true, next: portrait, previous: landscape }).action, "post");
});

test("a forced post (start of a stream) is never suppressed", () => {
  assert.equal(
    decideViewportPost({ ...base, force: true, mobile: true, next: portraitAddressBarHidden, previous: portrait })
      .action,
    "post"
  );
});

test("a desktop window resize is posted as before", () => {
  const decision = decideViewportPost({
    ...base,
    mobile: false,
    next: { height: 900, width: 1300 },
    previous: { height: 900, width: 1440 },
  });
  assert.equal(decision.action, "post");
});

test("keyboard resize suppression is kept", () => {
  const decision = decideViewportPost({
    ...base,
    keyboardResizeSuppress: true,
    mobile: false,
    next: portrait,
    previous: null,
  });
  assert.deepEqual(decision, { action: "suppress", reason: "keyboard-resize" });
});

// The session is opened with the whole window's size. The page's own bar then takes part of that height, so the
// picture's first measured size differs from it; the remote screen must be corrected to the measured shape, or the
// picture is laid out taller than its box and the top of the remote page is cut off.
test("the first measured size corrects the size the session was opened with", () => {
  const stage = { height: 811, width: 390 };
  const opened = { height: 844, width: 390 };
  assert.equal(
    decideViewportPost({ ...base, mobile: true, next: stage, previous: opened, previousIsEstimate: true }).action,
    "post"
  );
  assert.equal(decideViewportPost({ ...base, mobile: true, next: stage, previous: opened }).action, "suppress");
});
