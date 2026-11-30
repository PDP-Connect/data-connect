// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FROZEN_AFTER_MS, framesGoneQuiet } from "./stream-liveness.ts";

const viewer = readFileSync(
	fileURLToPath(new URL("./stream-viewer.tsx", import.meta.url)),
	"utf8",
);
const client = readFileSync(
	fileURLToPath(new URL("./neko-client.ts", import.meta.url)),
	"utf8",
);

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

test("the Live dot owns one timeout, driven by shown frames, and no polling interval", () => {
	const hook = viewer.slice(
		viewer.indexOf("function usePictureIsLive"),
		viewer.indexOf("function StatusDot"),
	);
	assert.equal(
		hook.match(/setTimeout\(/g)?.length,
		2,
		"armed once from a frame, re-armed once from its own check",
	);
	assert.doesNotMatch(hook, /setInterval/);
	assert.match(hook, /clearTimeout\(timer\)/);
	assert.match(hook, /window\.addEventListener\("offline", onOffline\)/);
	assert.match(client, /requestVideoFrameCallback\(onFrame\)/);
	assert.match(client, /addEventListener\("mute", onMute\)/);
	assert.match(client, /addEventListener\("emptied", refresh/);
	assert.match(hook, /\}, \[streamSaysLive, session\]\)/);
	assert.match(
		hook,
		/document\.addEventListener\("visibilitychange", restart\)/,
	);
	assert.match(
		hook,
		/watchNekoVideoFrames\(\(signal\) => \{[\s\S]*?onEpochSignal\(signal\)/,
	);
	assert.doesNotMatch(hook, /onEpochSignal\("frame"\)/);
});
