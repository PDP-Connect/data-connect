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

/** A resize observer the test fires by hand. */
let grew: (() => void) | null = null;
Object.assign(globalThis, {
	ResizeObserver: class {
		constructor(callback: () => void) {
			grew = callback;
		}
		disconnect() {
			grew = null;
		}
		observe() {}
	},
});

test("a run follows the newest row while the view is at the end, stops when the person scrolls up, and follows again when they return or send again", async () => {
	const React = await import("react");
	(globalThis as { React?: unknown }).React = React;
	const { createRoot } = await import("react-dom/client");
	const { useFollowNewest } = await import("./follow-newest.ts");

	// The page's geometry, by hand: a 400 px view over content that ends at `endTop`.
	let endTop = 300;
	let follow: ReturnType<typeof useFollowNewest> | null = null;
	const Probe = ({ running }: { running: boolean }) => {
		follow = useFollowNewest(running);
		return React.createElement(
			"div",
			{ ref: follow.viewport },
			React.createElement("div", { ref: follow.content }),
			React.createElement("div", { ref: follow.end }),
		);
	};
	const root = createRoot(dom.window.document.createElement("div"));
	const show = (running: boolean) =>
		React.act(async () => {
			root.render(React.createElement(Probe, { running }));
		});
	await show(true);
	const view = follow!.viewport.current as HTMLDivElement;
	const end = follow!.end.current as HTMLDivElement;
	Object.defineProperty(view, "clientHeight", { value: 400 });
	Object.defineProperty(end, "offsetTop", { get: () => endTop });
	const grow = (to: number) => {
		endTop = to;
		grew?.();
	};
	const scrollTo = (top: number) => {
		view.scrollTop = top;
		follow!.onScroll();
	};

	// The answer grows past the view: the view goes with it.
	grow(900);
	assert.equal(view.scrollTop, 500);
	grow(1200);
	assert.equal(view.scrollTop, 800);

	// The person scrolls up: it stays where they put it.
	scrollTo(200);
	grow(1500);
	assert.equal(view.scrollTop, 200);

	// Back at the end: following again.
	scrollTo(1100);
	grow(1800);
	assert.equal(view.scrollTop, 1400);

	// Scrolled up again, then a new question is sent: the run follows once more.
	scrollTo(100);
	await show(false);
	await show(true);
	grow(2100);
	assert.equal(view.scrollTop, 1700);

	// A question that has just been sent stays at the top until the answer outgrows the view.
	scrollTo(1700);
	grow(1900);
	assert.equal(view.scrollTop, 1700);

	// After the run, nothing moves the view.
	await show(false);
	assert.equal(grew, null);
	await React.act(async () => root.unmount());
});
