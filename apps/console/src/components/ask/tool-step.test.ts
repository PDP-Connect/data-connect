// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><div></div>", { url: "http://localhost/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"] as const) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: (dom.window as never)[key],
		writable: true,
	});
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => dom.window.close());

const step = (id: string) => ({
	argumentsText: "{}",
	arguments: {},
	id,
	isError: false,
	name: "search",
	status: "done" as const,
	type: "tool" as const,
});

test("the running line counts seconds from the start of the step, starts over with the next step, and leaves no timer behind", async () => {
	const React = await import("react");
	(globalThis as { React?: unknown }).React = React;
	const { createRoot } = await import("react-dom/client");
	const { StepsView } = await import("./tool-step.tsx");
	let time = 0;
	let tick: (() => void) | null = null;
	let active = 0;
	const clock = {
		clear: () => {
			active--;
			tick = null;
		},
		every: (fn: () => void) => {
			active++;
			tick = fn;
			return 1;
		},
		now: () => time,
	};
	const container = dom.window.document.createElement("div");
	const root = createRoot(container);
	const show = (parts: unknown[], running: boolean) =>
		React.act(async () => {
			root.render(
				React.createElement(StepsView, { clock, parts: parts as never, running }),
			);
		});
	await show([step("a")], true);
	time = 48_000;
	await React.act(async () => tick?.());
	assert.match(container.textContent ?? "", /Looking in your records · 1 step · 48 s/);
	time = 50_000;
	await show([step("a"), step("b")], true);
	assert.match(container.textContent ?? "", /2 steps · 0 s/);
	await React.act(async () => {
		root.render(
			React.createElement(StepsView, {
				answering: true,
				clock,
				parts: [step("a"), step("b")] as never,
				running: true,
			}),
		);
	});
	assert.doesNotMatch(container.textContent ?? "", /Looking|· \d+ s\b/);
	assert.match(container.textContent ?? "", /Looked in your records · 2 steps/);
	await show([step("a"), step("b")], false);
	assert.equal(active, 0);
	assert.match(container.textContent ?? "", /Looked in your records/);
	await show([step("a")], true);
	assert.equal(active, 1);
	await React.act(async () => root.unmount());
	assert.equal(active, 0);
});

test("the line before the first step says what is happening and for how long: opening the model with its real percent, then thinking", async () => {
	const React = await import("react");
	(globalThis as { React?: unknown }).React = React;
	const { createRoot } = await import("react-dom/client");
	const { WorkingLine } = await import("./tool-step.tsx");
	let time = 0;
	let tick: (() => void) | null = null;
	let active = 0;
	const clock = {
		clear: () => {
			active--;
			tick = null;
		},
		every: (fn: () => void) => {
			active++;
			tick = fn;
			return 1;
		},
		now: () => time,
	};
	const container = dom.window.document.createElement("div");
	const root = createRoot(container);
	const show = (loadProgress: number | null) =>
		React.act(async () => {
			root.render(React.createElement(WorkingLine, { clock, loadProgress }));
		});
	await show(0);
	assert.equal(container.textContent, "Opening the model · 0% · 0 s");
	time = 12_000;
	await show(0.427);
	await React.act(async () => tick?.());
	assert.equal(container.textContent, "Opening the model · 42% · 12 s");
	await show(null);
	// Thinking starts on its own clock, not with the opening time already counted.
	assert.equal(container.textContent, "Thinking · 0 s");
	time = 15_000;
	await React.act(async () => tick?.());
	assert.equal(container.textContent, "Thinking · 3 s");
	assert.equal(active, 1);
	await React.act(async () => root.unmount());
	assert.equal(active, 0);
});

test("a load progress that is not a number, or is outside 0 to 1, never shows a wrong percent, and clears after the load", async () => {
	const React = await import("react");
	(globalThis as { React?: unknown }).React = React;
	const { createRoot } = await import("react-dom/client");
	const { WorkingLine } = await import("./tool-step.tsx");
	const clock = { clear: () => {}, every: () => 1, now: () => 0 };
	const container = dom.window.document.createElement("div");
	const root = createRoot(container);
	const show = (loadProgress: number | null) =>
		React.act(async () => {
			root.render(React.createElement(WorkingLine, { clock, loadProgress }));
		});
	await show(Number.NaN);
	assert.equal(container.textContent, "Opening the model · 0 s");
	await show(Number.POSITIVE_INFINITY);
	assert.equal(container.textContent, "Opening the model · 0 s");
	await show(1.7);
	assert.equal(container.textContent, "Opening the model · 100% · 0 s");
	await show(-0.2);
	assert.equal(container.textContent, "Opening the model · 0% · 0 s");
	await show(null);
	assert.equal(container.textContent, "Thinking · 0 s");
	await React.act(async () => root.unmount());
});
