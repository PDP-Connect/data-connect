// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).React = React;
let refresh: () => Promise<void>;
mock.module("next/navigation", {
	namedExports: { useRouter: () => ({ refresh: () => refresh() }) },
});

async function mount() {
	const dom = new JSDOM("<!doctype html><div id=root></div>");
	const globals = globalThis as Record<string, unknown>;
	globals.window = dom.window;
	globals.document = dom.window.document;
	globals.IS_REACT_ACT_ENVIRONMENT = true;
	const { RetrySourceSetup } = await import("./retry-source-setup.tsx");
	const container = dom.window.document.getElementById("root");
	assert.ok(container);
	const root = createRoot(container);
	await act(async () => root.render(createElement(RetrySourceSetup)));
	return { container, dom, root };
}

test("Try again disables itself and says Checking until the setup refresh finishes", async () => {
	let finishRefresh!: () => void;
	let reads = 0;
	refresh = () => {
		reads += 1;
		return new Promise<void>((resolve) => {
			finishRefresh = resolve;
		});
	};
	const { container, dom, root } = await mount();
	const button = () => container.querySelector("button");

	await act(async () => button()?.click());
	assert.equal(reads, 1, "a press requests a fresh server-rendered setup plan");
	assert.equal(button()?.textContent, "Checking…");
	assert.equal(button()?.disabled, true);

	await act(async () => finishRefresh());
	assert.equal(button()?.textContent, "Try again");
	assert.equal(button()?.disabled, false);
	await act(async () => root.unmount());
	dom.window.close();
});
