// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { identifyFiles } from "../connect/static-secret/[connectorId]/use-connection-file-upload.ts";
import { FilePicker } from "./file-picker.tsx";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
Object.assign(globalThis, {
	React,
	window: dom.window,
	document: dom.window.document,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	IS_REACT_ACT_ENVIRONMENT: true,
});

test("the file picker keeps the real input, hidden from view, behind a labelled button", () => {
	const html = renderToStaticMarkup(
		<FilePicker accept=".zip" id="pick" multiple name="import_file" required />,
	);
	assert.match(html, /<input[^>]*type="file"/);
	assert.match(html, /<input[^>]*class="peer sr-only"/);
	assert.match(html, /<input[^>]*name="import_file"/);
	assert.match(html, /<input[^>]*accept="\.zip"/);
	assert.match(html, /<input[^>]*multiple/);
	assert.match(html, /<input[^>]*required/);
	assert.match(html, /<label[^>]*for="pick"[^>]*>Choose a file<\/label>/);
	assert.match(html, /No file chosen/);
});

/** The picker in a form of its own, with what it reports and whether the form was sent. */
async function mount(t: import("node:test").TestContext, props: { replacementLabel?: string } = {}) {
	const { createRoot } = await import("react-dom/client");
	const changes: number[] = [];
	let submits = 0;
	const container = dom.window.document.createElement("div");
	dom.window.document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () =>
		root.render(
			<form onSubmit={(event) => { event.preventDefault(); submits += 1; }}>
				<FilePicker id="pick" name="import_file" onChange={(count) => changes.push(count)} {...props} />
			</form>,
		),
	);
	const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
	return {
		changes,
		/** A real selection: the browser sets the files and fires change. */
		choose: async (...names: string[]) => {
			Object.defineProperty(input, "files", { configurable: true, value: names.map((name) => new dom.window.File(["invented"], name)) });
			await act(async () => { input.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
		},
		/** Pressing the label clicks the input, which opens the chooser. */
		open: () => act(async () => { input.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); }),
		/** Cancelling the chooser fires cancel and no change. */
		cancel: () => act(async () => { input.dispatchEvent(new dom.window.Event("cancel", { bubbles: true })); }),
		names: () => container.querySelector('[data-testid="file-picker-names"]')?.textContent,
		submits: () => submits,
	};
}

test("cancelling the replacement chooser leaves no stale name, and reports no change", async (t) => {
	const picker = await mount(t, { replacementLabel: "Choose a different file" });
	await picker.choose("invented-export.zip");
	assert.equal(picker.names(), "invented-export.zip");
	assert.deepEqual(picker.changes, [1]);
	await picker.open();
	await picker.cancel();
	assert.equal(picker.names(), "No file chosen", "the input holds no file now, and the names say so");
	assert.deepEqual(picker.changes, [1], "no made-up change, so the refusal stays");
	assert.equal(picker.submits(), 0);
});

test("after the replacement chooser opens, a real pick shows and is reported, also under the same name", async (t) => {
	const picker = await mount(t, { replacementLabel: "Choose a different file" });
	await picker.choose("invented-export.zip");
	await picker.open();
	await picker.choose("invented-export.zip");
	assert.equal(picker.names(), "invented-export.zip");
	assert.deepEqual(picker.changes, [1, 1]);
	await picker.open();
	await picker.choose("another-invented.zip");
	assert.equal(picker.names(), "another-invented.zip");
	assert.deepEqual(picker.changes, [1, 1, 1]);
	assert.equal(picker.submits(), 0);
});

test("cancelling the ordinary chooser keeps the file the browser still holds", async (t) => {
	const picker = await mount(t);
	await picker.choose("invented-export.zip");
	await picker.open();
	await picker.cancel();
	assert.equal(picker.names(), "invented-export.zip");
	assert.deepEqual(picker.changes, [1]);
});

test("an oversized folder receipt is refused before any file is hashed", async () => {
	const files = Array.from({ length: 9_000 }, (_, index) => ({
		file: {
			name: `note-${index}.txt`,
			webkitRelativePath: `Documents/${"d".repeat(70)}/note-${index}.txt`,
			size: 1,
			stream() { assert.fail("the upload opened a file before validating the list"); },
		} as unknown as File,
	}));
	await assert.rejects(identifyFiles(files), { code: "upload_file_list_too_large" });
});
