// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnswerMarkdown } from "./answer-markdown.tsx";

const html = (text: string) =>
	renderToStaticMarkup(createElement(AnswerMarkdown, { text }));

test("bold, lists and code are formatted", () => {
	const out = html("You bought **2** things:\n\n- Filters\n- `Beans`\n\n1. one\n2. two");
	assert.match(out, /<strong>2<\/strong>/);
	assert.match(out, /<ul[^>]*>\s*<li>Filters<\/li>/);
	assert.match(out, /<code[^>]*>Beans<\/code>/);
	assert.match(out, /<ol[^>]*>\s*<li>one<\/li>/);
});

test("a web link opens in a new tab with no opener", () => {
	const out = html("[the shop](https://example.com/a?b=1)");
	assert.match(out, /href="https:\/\/example\.com\/a\?b=1"/);
	assert.match(out, /rel="noopener noreferrer"/);
	assert.match(out, /target="_blank"/);
});

test("only http and https links are links", () => {
	for (const text of [
		"[x](javascript:alert(1))",
		"[x](data:text/html,<b>hi</b>)",
		"[x](mailto:a@b.c)",
		"[x](/relative)",
	]) {
		const out = html(text);
		assert.equal(out.includes("<a "), false, text);
		assert.match(out, /<span>x<\/span>/);
	}
});

test("raw HTML in the text is not rendered as HTML", () => {
	const out = html('<img src=x onerror="alert(1)"> hi <script>alert(1)</script><b>bold?</b>');
	assert.equal(out.includes("<img"), false);
	assert.equal(out.includes("<script"), false);
	assert.equal(out.includes("onerror"), false);
	assert.equal(out.includes("<b>"), false);
});

test("images in markdown show no image", () => {
	assert.equal(html("![alt](https://example.com/x.png)").includes("<img"), false);
});
