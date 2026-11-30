// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as client from "./neko-client.ts";

const viewer = readFileSync(
	fileURLToPath(new URL("./stream-viewer.tsx", import.meta.url)),
	"utf8",
);
const watch = (
	element: HTMLElement,
	signal: (s: "frame" | "stopped") => void,
) =>
	(
		client as typeof client & {
			watchMediaElementFrames: (
				e: HTMLElement,
				s: typeof signal,
			) => (() => void) | null;
		}
	).watchMediaElementFrames(element, signal);
function video(callback?: (cb: () => void) => number) {
	return Object.assign(new EventTarget(), {
		tagName: "VIDEO",
		srcObject: null,
		requestVideoFrameCallback: callback,
		cancelVideoFrameCallback: () => {},
	}) as unknown as HTMLVideoElement;
}
test("video without frame callbacks stays closed and immediately offers only Stop", () => {
	let live = false;
	assert.equal(
		watch(video(), () => {
			live = true;
		}),
		null,
	);
	assert.equal(live, false);
	assert.match(
		viewer,
		/This browser cannot confirm the picture is live, so typing is turned off\. Update the browser or use a different one\./,
	);
	assert.match(
		viewer,
		/pictureUnsupported \? \[\{ label: "Stop", onClick: onStop \}\]/,
	);
	assert.match(
		viewer,
		/setPictureUnsupported\([\s\S]*requestVideoFrameCallback/,
	);
});
test("video with frame callbacks is supported", () => {
	const stop = watch(
		video(() => 1),
		() => {},
	);
	assert.equal(typeof stop, "function");
	stop?.();
	assert.match(viewer, /typeof .*requestVideoFrameCallback !== "function"/);
});
test("video callback opens input and a cancelled callback cannot reopen it", () => {
	let callback = () => {};
	let live = false;
	const stop = watch(
		video((cb) => {
			callback = cb;
			return 1;
		}),
		() => {
			live = true;
		},
	);
	assert.equal(live, false);
	callback();
	assert.equal(live, true);
	live = false;
	stop?.();
	callback();
	assert.equal(live, false);
});
