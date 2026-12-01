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
	assert.match(container.textContent ?? "", /Looking in your records · 1 step · 48\.0 s/);
	time = 50_000;
	await show([step("a"), step("b")], true);
	assert.match(container.textContent ?? "", /2 steps · 0\.0 s/);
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

test("a run that did not finish says how far it got and never claims a finished look", async () => {
	const React = await import("react");
	(globalThis as { React?: unknown }).React = React;
	const { createRoot } = await import("react-dom/client");
	const { StepsView } = await import("./tool-step.tsx");
	const container = dom.window.document.createElement("div");
	const root = createRoot(container);
	const show = (props: Record<string, unknown>, parts: unknown[]) =>
		React.act(async () => {
			root.render(
				React.createElement(StepsView, { parts: parts as never, running: false, ...props }),
			);
		});
	await show({ unfinished: true }, [step("a")]);
	assert.match(container.querySelector("summary")?.textContent ?? "", /^Stopped after 1 step$/);
	await show({ unfinished: true }, [step("a"), step("b")]);
	assert.match(container.querySelector("summary")?.textContent ?? "", /^Stopped after 2 steps$/);
	await show({ planned: 5, unfinished: true }, [step("a"), step("b")]);
	assert.match(container.querySelector("summary")?.textContent ?? "", /^Stopped after 2 of 5 steps$/);
	assert.doesNotMatch(container.textContent ?? "", /Looked in your records/);
	await show({}, [step("a"), step("b")]);
	assert.match(container.querySelector("summary")?.textContent ?? "", /^Looked in your records · 2 steps/);
	await React.act(async () => root.unmount());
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

const mount = async (parts: unknown[], running: boolean) => {
	const React = await import("react");
	(globalThis as { React?: unknown }).React = React;
	const { createRoot } = await import("react-dom/client");
	const { StepsView } = await import("./tool-step.tsx");
	const clock = { clear: () => {}, every: () => 1, now: () => 0 };
	const container = dom.window.document.createElement("div");
	const root = createRoot(container);
	await React.act(async () => {
		root.render(React.createElement(StepsView, { clock, parts: parts as never, running }));
	});
	return { container, unmount: () => React.act(async () => root.unmount()) };
};

test("a failed call uses the fixed sentence and keeps raw details behind a tap; the row does not open itself", async () => {
	const failed = {
		...step("f"),
		arguments: { stream: "nope" },
		durationMs: 40,
		isError: true,
		name: "query_records",
		text: JSON.stringify({
			code: "not_found",
			message: "No source has a stream named 'nope'. Call schema to see what is available.",
		}),
	};
	const { container, unmount } = await mount([failed], false);
	const row = container.querySelector("[data-ask-step] details") as HTMLDetailsElement;
	assert.equal(row.open, false);
	assert.equal(
		container.querySelector("[data-ask-step-outcome]")?.textContent,
		"Couldn't read your records: something went wrong.",
	);
	assert.doesNotMatch(row.querySelector("summary")?.textContent ?? "", /query_records|not_found/);
	// Closed rows still hold the raw call and reply for the tap.
	assert.match(row.textContent ?? "", /"stream": "nope"/);
	assert.match(row.textContent ?? "", /Detail.*"code":"not_found"/);
	await unmount();
});

test("a row's title and its result are separate lines at phone width: the title takes the whole first line and the result and time follow under it", async () => {
	const done = { ...step("d"), arguments: { q: "Proxmox" }, durationMs: 2600, text: "x" };
	const { container, unmount } = await mount([done], false);
	const summary = container.querySelector("[data-ask-step] summary") as HTMLElement;
	const lines = summary.children[1] as HTMLElement;
	// Stacked by default (phone), side by side from the sm breakpoint.
	assert.match(lines.className, /\bsm:flex\b/);
	assert.match((lines.children[0] as HTMLElement).className, /\bblock\b/);
	assert.match((lines.children[1] as HTMLElement).className, /\bblock\b/);
	assert.match(summary.querySelector("[data-ask-step-outcome]")?.textContent ?? "", /Done · 2\.6 s/);
	await unmount();
});

test("while a run goes, the top line is never smaller than the finished rows under it", async () => {
	const done = (id: string, durationMs: number) => ({ ...step(id), durationMs });
	const inFlight = { ...step("c"), status: "running" as const };
	const { container, unmount } = await mount(
		[done("a", 2600), done("b", 2700), inFlight],
		true,
	);
	assert.equal(container.querySelector("summary")?.textContent, "Looking in your records · 3 steps · 5.3 s");
	await unmount();
});

/** A view over one clock the test turns by hand, to drive the running line through a run. */
const mountClocked = async () => {
	const React = await import("react");
	(globalThis as { React?: unknown }).React = React;
	const { createRoot } = await import("react-dom/client");
	const { StepsView } = await import("./tool-step.tsx");
	let time = 0;
	let tick: (() => void) | null = null;
	const clock = {
		clear: () => {
			tick = null;
		},
		every: (fn: () => void) => {
			tick = fn;
			return 1;
		},
		now: () => time,
	};
	const container = dom.window.document.createElement("div");
	const root = createRoot(container);
	return {
		advance: async (to: number) => {
			time = to;
			await React.act(async () => tick?.());
		},
		line: () => container.querySelector("summary")?.textContent,
		show: (parts: unknown[], running = true) =>
			React.act(async () => {
				root.render(React.createElement(StepsView, { clock, parts: parts as never, running }));
			}),
		unmount: () => React.act(async () => root.unmount()),
	};
};

test("a step that finishes in place is counted once: the running line is its own duration plus only the time since it ended", async () => {
	const view = await mountClocked();
	const running = { ...step("a"), status: "running" as const };
	await view.show([running]);
	await view.advance(1_000);
	assert.equal(view.line(), "Looking in your records · 1 step · 1.0 s");
	// The harness finishes the same part in place and stamps its own duration.
	await view.show([{ ...running, durationMs: 1_200, status: "done" as const }]);
	assert.equal(view.line(), "Looking in your records · 1 step · 1.2 s");
	await view.advance(1_000 + 400);
	assert.equal(view.line(), "Looking in your records · 1 step · 1.6 s");
	await view.unmount();
});

test("a clock set backward never takes the running line below the finished steps", async () => {
	const view = await mountClocked();
	await view.show([{ ...step("a"), durationMs: 2_000 }]);
	await view.advance(-30_000);
	assert.equal(view.line(), "Looking in your records · 1 step · 2.0 s");
	await view.unmount();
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
