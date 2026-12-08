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
let replace: (href: string) => void = () => undefined;
mock.module("next/navigation", {
	namedExports: { useRouter: () => ({ refresh: () => refresh(), replace: (href: string) => replace(href) }), usePathname: () => "/data-sources/add", useSearchParams: () => new URLSearchParams() },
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

async function mount(autoCheck = false, retryCatalog = false) {
	const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "https://example.test/data-sources/add?source_q=books" });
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
		if (plan === "unchecked") { return createElement("div", { role: "status" }, "Couldn't check this source's setup.", createElement(RetrySourceSetup, { autoCheck, retryCatalog })); }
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

test("Try again starts a new catalog check without dropping the search", async () => {
  let target = "";
  replace = href => { target = href; };
  const { container, dom, root } = await mount(false, true);
  try {
    act(() => container.querySelector("button")?.click());
    const url = new URL(target, "https://example.test");
    assert.equal(url.pathname, "/data-sources/add");
    assert.equal(url.searchParams.get("source_q"), "books");
    assert.ok(url.searchParams.get("catalog_retry"));
  } finally { await act(async () => root.unmount()); dom.window.close(); }
});

test("a consumed catalog retry token is removed without dropping the search", async () => {
  const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "https://example.test/data-sources/add?source_q=books&catalog_retry=one" });
  const globals = globalThis as Record<string, unknown>;
  globals.window = dom.window; globals.document = dom.window.document; globals.IS_REACT_ACT_ENVIRONMENT = true;
  const { AddSourceList, AddSourceLoadFailed } = await import("./add-source-list.tsx");
  const { buildAddSourceList } = await import("./add-source-list-model.ts");
  const model = buildAddSourceList({ catalog: [], existingAccountsUnavailable: false, catalogTransientlyUnavailable: false, existingConnectionIds: {}, lifecycleFor: () => null });
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(AddSourceList, { model, query: "books", retryToken: "one" })));
    assert.equal(new URL(dom.window.location.href).searchParams.get("catalog_retry"), null);
    assert.equal(new URL(dom.window.location.href).searchParams.get("source_q"), "books");
    dom.window.history.replaceState(null, "", "/data-sources/add?source_q=books&catalog_retry=two");
    await act(async () => root.render(createElement(AddSourceLoadFailed, { retryToken: "two", onRetry: () => undefined })));
    assert.equal(new URL(dom.window.location.href).searchParams.get("catalog_retry"), null);
    assert.equal(new URL(dom.window.location.href).searchParams.get("source_q"), "books");
  } finally { await act(async () => root.unmount()); dom.window.close(); }
});
