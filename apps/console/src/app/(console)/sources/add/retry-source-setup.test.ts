// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as Record<string, unknown>).React = React;
let refresh: () => undefined;
mock.module("next/navigation", {
	namedExports: { useRouter: () => ({ refresh: () => refresh() }) },
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let settled = false;
	let value: T;
	const promise = new Promise<T>((done) => { resolve = done; }).then((result) => {
		settled = true;
		value = result;
		return result;
	});
	return { promise, resolve, read: () => {
		if (!settled) throw promise;
		return value;
	} };
}

let currentRoot: Root;
let renderRefreshResult: (result: () => string) => void;

async function mount(autoCheck = false) {
	const dom = new JSDOM("<!doctype html><div id=root></div>");
	const globals = globalThis as Record<string, unknown>;
	globals.window = dom.window;
	globals.document = dom.window.document;
	globals.IS_REACT_ACT_ENVIRONMENT = true;
	const { RetrySourceSetup } = await import("./retry-source-setup.tsx");
	const container = dom.window.document.getElementById("root");
	assert.ok(container);
	currentRoot = createRoot(container);
	function Page({ result }: { result: string | (() => string) }) {
		const plan = typeof result === "string" ? result : result();
		if (plan === "unchecked") return createElement("div", { role: "status" }, "Couldn't check this source's setup.", createElement(RetrySourceSetup, { autoCheck }));
		return createElement("p", null, plan === "ready" ? "Sign in to this source" : "Set up this source");
	}
	await act(async () => currentRoot.render(createElement(Suspense, { fallback: null }, createElement(Page, { result: "unchecked" }))));
	renderRefreshResult = (result) => currentRoot.render(createElement(Suspense, { fallback: null }, createElement(Page, { result })));
	return { container, dom, root: currentRoot };
}

test("a pending catalog refreshes itself and stops once the list loads", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let calls = 0;
	refresh = () => {
		calls++;
		renderRefreshResult(() => "ready");
		return undefined;
	};
	const { container, dom, root } = await mount(true);
	try {
		assert.equal(container.querySelector("button"), null);
		await act(async () => t.mock.timers.tick(500));
		assert.match(container.textContent ?? "", /Sign in to this source/);
		await act(async () => t.mock.timers.tick(60_000));
		assert.equal(calls, 1);
	} finally {
		await act(async () => root.unmount());
		dom.window.close();
	}
});

for (const result of ["ready", "needs setup"] as const) {
	test(`Check again stays pending until the refreshed ${result} plan renders`, async () => {
		const response = deferred<string>();
		let calls = 0;
		refresh = () => {
			calls += 1;
			renderRefreshResult(response.read);
			return undefined;
		};
		const { container, dom, root } = await mount();
		const button = () => container.querySelector("button");

		act(() => button()?.click());
		assert.equal(calls, 1);
		assert.equal(button()?.textContent, "Checking…");
		assert.equal(button()?.disabled, true);

		await act(async () => response.resolve(result));
		assert.equal(container.textContent, result === "ready" ? "Sign in to this source" : "Set up this source");
		assert.equal(button(), null, "a usable setup plan removes the retry control");
		await act(async () => root.unmount());
		dom.window.close();
	});
}

test("an unavailable refreshed plan returns to the enabled retry state", async () => {
	const response = deferred<string>();
	refresh = () => {
		renderRefreshResult(response.read);
		return undefined;
	};
	const { container, dom, root } = await mount();
	const button = () => container.querySelector("button");

	act(() => button()?.click());
	assert.equal(button()?.textContent, "Checking…");
	assert.equal(button()?.disabled, true);

	await act(async () => response.resolve("unchecked"));
	assert.match(container.textContent ?? "", /Couldn't check this source's setup\./);
	assert.equal(button()?.textContent, "Check again");
	assert.equal(button()?.disabled, false);
	await act(async () => root.unmount());
	dom.window.close();
});
