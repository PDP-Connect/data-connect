// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FilePicker } from "./file-picker.tsx";

Object.assign(globalThis, { React });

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
