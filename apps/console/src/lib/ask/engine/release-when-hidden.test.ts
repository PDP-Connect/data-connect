// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { releaseWhenHiddenLong } from "./index.ts";

/** A page and its one timer, moved by hand: `advance` runs the timer if its time has come. */
function world() {
	let now = 0;
	let visibility: "hidden" | "visible" = "visible";
	let listener: (() => void) | undefined;
	const timers = new Map<number, { at: number; fn: () => void }>();
	let nextHandle = 1;
	let started = 0;
	const env = {
		clearTimeout: (h: unknown) => void timers.delete(h as number),
		document: {
			addEventListener: (_: string, fn: () => void) => {
				listener = fn;
			},
			removeEventListener: () => {
				listener = undefined;
			},
			get visibilityState() {
				return visibility;
			},
		},
		setTimeout: (fn: () => void, ms: number) => {
			started++;
			timers.set(nextHandle, { at: now + ms, fn });
			return nextHandle++;
		},
	} as unknown as Parameters<typeof releaseWhenHiddenLong>[2];
	return {
		advance(ms: number) {
			now += ms;
			for (const [h, t] of [...timers]) {
				if (t.at <= now) {
					timers.delete(h);
					t.fn();
				}
			}
		},
		env,
		set(v: "hidden" | "visible") {
			visibility = v;
			listener?.();
		},
		started: () => started,
	};
}

test("a page that stays visible keeps the model loaded however long the person reads", () => {
	const w = world();
	let released = 0;
	releaseWhenHiddenLong({ release: async () => void released++ }, 5 * 60_000, w.env);
	w.advance(30 * 60_000);
	assert.equal(released, 0);
	assert.equal(w.started(), 0, "no timer runs while the page is visible");
});

test("five minutes hidden releases the model; coming back first does not", () => {
	const w = world();
	let released = 0;
	releaseWhenHiddenLong({ release: async () => void released++ }, 5 * 60_000, w.env);
	w.set("hidden");
	w.advance(4 * 60_000);
	w.set("visible");
	w.advance(30 * 60_000);
	assert.equal(released, 0, "back before five minutes: nothing to release");
	w.set("hidden");
	w.advance(5 * 60_000);
	assert.equal(released, 1);
});

test("hiding again and again never runs more than one timer at a time", () => {
	const w = world();
	releaseWhenHiddenLong({ release: async () => undefined }, 5 * 60_000, w.env);
	w.set("hidden");
	w.set("hidden");
	assert.equal(w.started(), 1);
});
