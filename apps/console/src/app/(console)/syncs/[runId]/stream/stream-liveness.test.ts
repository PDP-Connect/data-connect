// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { FROZEN_AFTER_MS, framesGoneQuiet } from "./stream-liveness.ts";

test("frames that keep arriving are not quiet, and the next check waits out the rest of the window", () => {
	assert.deepEqual(framesGoneQuiet({ lastFrameAtMs: 0, nowMs: 1000 }), {
		quiet: false,
		recheckInMs: FROZEN_AFTER_MS - 1000,
	});
});

test("frames that stop for a few seconds are quiet", () => {
	assert.deepEqual(
		framesGoneQuiet({ lastFrameAtMs: 0, nowMs: FROZEN_AFTER_MS }),
		{ quiet: true },
	);
	assert.ok(FROZEN_AFTER_MS <= 5000, "within a few seconds");
});
