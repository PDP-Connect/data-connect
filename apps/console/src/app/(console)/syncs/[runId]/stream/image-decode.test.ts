// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { watchMediaElementFrames } from "./neko-client.ts";

function must<T>(value: T | null | undefined): T {
	assert.ok(value != null);
	return value;
}

const callbacks = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
globalThis.requestAnimationFrame = (callback) => {
	callbacks.set(++nextFrame, callback);
	return nextFrame;
};
globalThis.cancelAnimationFrame = (id) => {
	callbacks.delete(id);
};
function paint() {
	const pending = [...callbacks.values()];
	callbacks.clear();
	for (const callback of pending) callback(0);
}

function harness() {
	callbacks.clear();
	const dom = new JSDOM("<img src='A'>");
	const img = must(dom.window.document.querySelector("img"));
	globalThis.MutationObserver = dom.window.MutationObserver;
	const decodes: { resolve: () => void; reject: () => void }[] = [];
	img.decode = () =>
		new Promise<void>((resolve, reject) => decodes.push({ resolve, reject }));
	let live = false;
	const stop = watchMediaElementFrames(img, (signal) => {
		live = signal === "frame";
	});
	return { dom, img, decodes, stop, live: () => live };
}
const flush = async () => {
	await Promise.resolve();
	await Promise.resolve();
	paint();
	paint();
};

test("source changes close input and only current decode opens it", async () => {
	const h = harness();
	assert.equal(h.decodes.length, 1, "watching starts decoding A");
	must(h.decodes[0]).resolve();
	await flush();
	assert.equal(h.live(), true);
	h.img.dispatchEvent(new h.dom.window.Event("load"));
	h.img.src = "B";
	await flush();
	assert.equal(h.live(), false);
	must(h.decodes[1]).resolve();
	await flush();
	assert.equal(h.live(), false, "late A decode cannot open B");
	must(h.decodes[2]).reject();
	await flush();
	assert.equal(h.live(), false);
	h.img.dispatchEvent(new h.dom.window.Event("load"));
	must(h.decodes[3]).resolve();
	await flush();
	assert.equal(h.live(), true);
	h.stop?.();
	h.dom.window.close();
});

test("input opens only after the image has reached the second animation frame", async () => {
	const h = harness();
	must(h.decodes[0]).resolve();
	await Promise.resolve();
	await Promise.resolve();
	const firstFrame = [...callbacks.values()];
	callbacks.clear();
	for (const callback of firstFrame) callback(0);
	assert.equal(h.live(), false);
	const secondFrame = [...callbacks.values()];
	callbacks.clear();
	for (const callback of secondFrame) callback(0);
	assert.equal(h.live(), true);
	h.stop?.();
	h.dom.window.close();
});

test("a stale load cannot open input for a new source", async () => {
	const h = harness();
	Object.defineProperty(h.img, "currentSrc", { value: "A" });
	h.img.src = "B";
	await flush();
	h.img.dispatchEvent(new h.dom.window.Event("load"));
	assert.equal(h.live(), false);
	h.stop?.();
	h.dom.window.close();
});

test("one second cadence opens after each 80 ms decode", async () => {
	const h = harness();
	h.img.dispatchEvent(new h.dom.window.Event("load"));
	h.decodes[0]?.resolve();
	await flush();
	let now = 0;
	const pending: { at: number; resolve: () => void }[] = [];
	h.img.decode = () =>
		new Promise<void>((resolve) => pending.push({ at: now + 80, resolve }));
	for (let frame = 0; frame < 3; frame++) {
		now = frame * 1000;
		h.img.src = `frame-${frame}`;
		await flush();
		assert.equal(h.live(), false);
		now += 80;
		for (const job of pending.splice(0)) if (job.at <= now) job.resolve();
		await flush();
		assert.equal(h.live(), true);
	}
	h.stop?.();
	h.dom.window.close();
});

test("50 ms cadence stays closed when decode takes 80 ms", async () => {
	const h = harness();
	h.img.dispatchEvent(new h.dom.window.Event("load"));
	h.decodes[0]?.resolve();
	await flush();
	let now = 0;
	const pending: { at: number; resolve: () => void }[] = [];
	h.img.decode = () =>
		new Promise<void>((resolve) => pending.push({ at: now + 80, resolve }));
	for (let frame = 0; frame < 5; frame++) {
		now = frame * 50;
		h.img.src = `frame-${frame}`;
		await flush();
		for (const job of pending.filter((job) => job.at <= now)) job.resolve();
		await flush();
		assert.equal(h.live(), false);
	}
	h.stop?.();
	h.dom.window.close();
});

test("replacing an image closes input until the replacement decodes", async () => {
	const h = harness();
	must(h.decodes[0]).resolve();
	await flush();
	assert.equal(h.live(), true);
	h.stop?.();
	let live = false;
	const replacement = h.dom.window.document.createElement("img");
	let resolve = () => {};
	replacement.decode = () =>
		new Promise<void>((done) => {
			resolve = done;
		});
	h.img.replaceWith(replacement);
	const stop = watchMediaElementFrames(replacement, (signal) => {
		live = signal === "frame";
	});
	assert.equal(live, false);
	resolve();
	await flush();
	assert.equal(live, true);
	stop?.();
	h.dom.window.close();
});
