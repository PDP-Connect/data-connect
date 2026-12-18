// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordBodyText } from "../../../../components/record-body-text.tsx";
import {
	partExpansionNames,
	presentRecordParts,
	readWithOptionalParts,
} from "./record-parts.ts";

const streams = [
	{
		name: "messages",
		query: { expand: [{ name: "body" }, { name: "files" }] },
	},
	{ name: "bodies", display: { feed_role: "part" as const } },
	{ name: "attachments", display: { feed_role: "part" as const } },
];
const capabilities = [
	{ name: "body", target_stream: "bodies", cardinality: "has_one" as const, usable: true },
	{ name: "files", target_stream: "attachments", cardinality: "has_many" as const, usable: true },
];
const body = {
	object: "record" as const,
	warnings: [],
	emitted_at: "2026-11-28T12:00:00Z",
	id: "b",
	stream: "bodies",
	data: { text: "Meet at noon.\n".repeat(10) },
};
const metadata = {
	bodies: {
		name: "bodies",
		field_capabilities: { text: { role: "primary-title", granted: true } },
	},
};
test("message bodies discard leading blank lines but retain internal whitespace", () => {
	const text = "  \r\n\r\nHello Alex,\n\n  See you soon.\n";
	const parts = presentRecordParts([{ stream: "bodies", relation: "body", href: "/b" }], capabilities, { body: { ...body, data: { text } } }, metadata);
	assert.deepEqual(parts[0]?.texts, [{ text: "Hello Alex,\n\n  See you soon.\n" }]);
});
test("request only declared usable parts, never an ungranted expansion", () => {
	assert.deepEqual(partExpansionNames(streams, capabilities), [
		"body",
		"files",
	]);
	assert.deepEqual(
		partExpansionNames(streams, [
			{ name: "body", target_stream: "bodies", usable: false },
		]),
		[],
	);
});
test("long declared text reads inline; attachment rows cap at five with the existing all link", () => {
	const parts = presentRecordParts(
		[
			{ stream: "bodies", relation: "body", href: "/b" },
			{ stream: "attachments", relation: "files", href: "/a" },
		],
		capabilities,
		{
			body,
			files: {
				data: Array.from({ length: 7 }, (_, i) => ({
					...body,
					id: String(i),
					stream: "attachments",
					data: {},
				})),
				has_more: false,
			},
		},
		{ ...metadata, attachments: { name: "attachments", field_capabilities: {} } },
	);
	assert.deepEqual(parts[0]?.texts, [{ text: body.data.text }]);
	assert.equal(parts[0]?.rows.length, 0);
	assert.equal(parts[1]?.rows.length, 5);
	assert.equal(parts[1]?.allLabel, "All 7");
	assert.equal(parts[1]?.href, "/a");
});
test("missing, failed or ungranted expansion falls back without disclosing text", async () => {
	assert.equal(
		presentRecordParts(
			[{ stream: "bodies", relation: "body", href: "/b" }],
			capabilities,
			{},
			metadata,
		)[0]?.fallback,
		true,
	);
	const hidden = {
		bodies: {
			name: "bodies",
			field_capabilities: { text: { role: "primary-title", granted: false } },
		},
	};
	assert.deepEqual(
		presentRecordParts(
			[{ stream: "bodies", relation: "body", href: "/b" }],
			capabilities,
			{ body },
			hidden,
		)[0]?.texts,
		[],
	);
	const calls: unknown[] = [];
	const record = await readWithOptionalParts(
		async (names) => {
			calls.push(names);
			if (names.length) throw Error("ungranted");
			return body;
		},
		["body"],
	);
	assert.deepEqual(calls, [["body"], []]);
	assert.equal(record, body);
});

test("the shared record row truncates names while the detail page folds fields under its text", async () => {
	const { readFileSync } = await import("node:fs");
	const source = readFileSync(new URL("../../../../data-sources/[connector]/[stream]/[recordKey]/page.tsx", import.meta.url), "utf8");
	const rows = readFileSync(
		new URL("../../../../components/record-row.tsx", import.meta.url),
		"utf8",
	);
	const css = readFileSync(
		new URL("../../../../../../styles/grammar.css", import.meta.url),
		"utf8",
	);
	assert.match(rows, /rr-g-record-name/);
	assert.match(
		css,
		// Ruling T8: a title is cut by lines (one on a laptop, three on a phone), never by letters.
		/\.rr-g-record-name\s*\{[^}]*-webkit-line-clamp: 1;[^}]*white-space: normal;/,
	);
	// The order itself (title, source and date, text, other details) is pinned by record-page.test.ts.
	const content = source.slice(
		source.indexOf("<RecordPage", source.indexOf("<RecordInspector")),
	);
	assert.match(content, /textPartCount > 1/);
	assert.match(content, /foldFields=\{Boolean\(ownBody\) \|\| textPartCount > 0 \|\| Boolean\(reading\)\}/);
});

test("a long record name fits beside its time and is cut at the end of its one laptop line", async () => {
	const React = await import("react");
	Object.assign(globalThis, { React });
	const { renderToStaticMarkup } = await import("react-dom/server");
	const { RecordRow } = await import("../../../../components/record-row.tsx");
	const { launchBrowser, openShippedPage } = await import(
		"../../../../explore/compiled-console-css.harness.ts"
	);
	const browser = await launchBrowser();
	try {
		const html = renderToStaticMarkup(
			React.createElement(RecordRow, { language: "en-US",
				now: 0,
				zone: 0,
				entry: {
					connectorId: "gmail",
					connectionDisplayName: "Gmail",
					connectionId: "mail",
					recordId: "body",
					stream: "message_bodies",
					emittedAt: "1970-01-01T00:00:00Z",
					displayAt: "1970-01-01T00:00:00Z",
					displayIsSemantic: false,
					preview: {
						kind: "generic",
						title:
							"Meet at the bakery at noon. Bring your walking shoes for the park afterwards. ".repeat(3).trim(),
					},
				},
			}),
		);
		const page = await openShippedPage(browser, html, { width: 358 });
		const metrics = await page.evaluate(() => {
			const name = document.querySelector<HTMLElement>(".rr-g-record-name");
			const time = document.querySelector<HTMLElement>(".rr-g-row__time");
			if (!name || !time) {
				throw new Error("record name and time must render");
			}
			return {
				right: name.getBoundingClientRect().right,
				timeLeft: time.getBoundingClientRect().left,
				height: name.clientHeight,
				scroll: name.scrollHeight,
				clamp: getComputedStyle(name).getPropertyValue("-webkit-line-clamp"),
			};
		});
		assert.ok(metrics.right <= metrics.timeLeft, JSON.stringify(metrics));
		assert.ok(metrics.height < metrics.scroll, JSON.stringify(metrics));
		// A narrow column in a laptop window: still one line (ruling T8).
		assert.equal(metrics.clamp, "1");
	} finally {
		await browser.close();
	}
});

test("cardinality keeps short singleton text inline and long collection names in rows", () => {
	const short = { ...body, data: { text: "Hi!" } };
	const long = { ...body, stream: "attachments", data: { text: "A".repeat(90) } };
	const parts = presentRecordParts(
		[
			{ stream: "bodies", relation: "body", href: "/b" },
			{ stream: "attachments", relation: "files", href: "/a" },
		],
		capabilities,
		{ body: short, files: { data: [long], has_more: false } },
		{ ...metadata, attachments: { ...metadata.bodies, name: "attachments" } }
	);
	assert.deepEqual(parts[0]?.texts, [{ text: "Hi!" }]);
	assert.deepEqual(parts[1]?.texts, []);
	assert.deepEqual(parts[1]?.rows, [long]);
	const undeclared = presentRecordParts(
		[{ stream: "bodies", relation: "body", href: "/b" }],
		[{ name: "body", target_stream: "bodies", usable: true }],
		{ body },
		metadata
	);
	assert.deepEqual(undeclared[0]?.texts, []);
	assert.deepEqual(undeclared[0]?.rows, [body]);
});

test("each same-stream relation retains its own expansion and cardinality", () => {
	const current = { ...body, id: "current", data: { text: "Hi!" } };
	const archived = { ...body, id: "archived" };
	const parts = presentRecordParts(
		[
			{ stream: "bodies", relation: "archive", href: "/archive" },
			{ stream: "bodies", relation: "current", href: "/current" },
		],
		[
			{ name: "archive", target_stream: "bodies", usable: false },
			{ name: "current", target_stream: "bodies", cardinality: "has_one", usable: true },
		],
		{ archive: archived, current },
		metadata
	);
	assert.deepEqual(parts[0]?.rows, []);
	assert.deepEqual(parts[1]?.texts, [{ text: "Hi!" }]);
	const granted = presentRecordParts(
		[
			{ stream: "bodies", relation: "archive", href: "/archive" },
			{ stream: "bodies", relation: "current", href: "/current" },
		],
		[
			{ name: "archive", target_stream: "bodies", cardinality: "has_many", usable: true },
			{ name: "current", target_stream: "bodies", cardinality: "has_one", usable: true },
		],
		{ archive: { data: [archived], has_more: false }, current },
		metadata
	);
	assert.deepEqual(granted[0]?.rows, [archived]);
	assert.deepEqual(granted[1]?.texts, [{ text: "Hi!" }]);
});

test("a confirmed empty attachments expansion has no link, while unavailable evidence keeps a fallback", () => {
  const links = [{stream:"attachments", relation:"files", href:"/a"}];
  const confirmed = { files: { data: [], has_more: false, total: 0 } };
  assert.equal(presentRecordParts(links, capabilities, confirmed, { attachments: { name: "attachments", field_capabilities: {} } })[0]?.fallback, false);
  assert.equal(presentRecordParts(links, capabilities, confirmed)[0]?.fallback, true, "an empty expansion does not establish its missing policy");
  assert.equal(presentRecordParts(links, capabilities, {})[0]?.fallback, true);
  assert.equal(presentRecordParts(links, capabilities, {files:{data:[], has_more:true}})[0]?.fallback, true);
});

test("a positive attachment total keeps the full-list link even when no preview rows were returned", () => {
  const part = presentRecordParts([{stream:"attachments",relation:"files",href:"/a"}],capabilities,{files:{data:[],total:3,has_more:false}})[0];
  assert.equal(part?.fallback,true);
  assert.equal(part?.href,"/a");
});

test("record-detail parts render the same text literally or as declared Markdown", () => {
  const text = "An *important* point.";
  const links = [{ stream: "bodies", relation: "body", href: "/b" }];
  const expanded = { body: { ...body, data: { text } } };
  const render = (childStreams: Parameters<typeof presentRecordParts>[4]) => {
    const selected = presentRecordParts(links, capabilities, expanded, metadata, childStreams)[0]?.texts[0];
    assert.ok(selected);
    return renderToStaticMarkup(createElement(RecordBodyText, selected));
  };
  const schema = (contentMediaType: string) => [{ name: "bodies", schema: { properties: { text: { contentMediaType } } } }];
  assert.ok(render([]).includes(text));
  assert.ok(render(schema("text/plain")).includes(text));
  assert.match(render(schema("text/markdown")), /<em>important<\/em>/);
});

test("expanded rows keep their readable fields and fail closed when the target policy is missing", () => {
	const link = [{ stream: "attachments", relation: "files", href: "/a" }];
	const files = { data: [{ ...body, stream: "attachments", data: { label: "Readable file", protected_caption: "Hidden caption" } }], has_more: false };
	const readable = presentRecordParts(link, capabilities, { files }, {
		attachments: { name: "attachments", field_capabilities: { label: { granted: true }, protected_caption: { granted: false } } },
	})[0];
	assert.deepEqual(readable?.rows.map((row) => row.data), [{ label: "Readable file" }]);
	const missing = presentRecordParts(link, capabilities, { files }, {})[0];
	assert.deepEqual(missing?.rows, []);
	assert.equal(missing?.fallback, true, "the ordinary child-list link is still available");
});
