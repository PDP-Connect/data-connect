// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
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
	{ name: "body", target_stream: "bodies", usable: true },
	{ name: "files", target_stream: "attachments", usable: true },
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
			{ stream: "bodies", href: "/b" },
			{ stream: "attachments", href: "/a" },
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
		metadata,
	);
	assert.deepEqual(parts[0]?.texts, [body.data.text]);
	assert.equal(parts[0]?.rows.length, 0);
	assert.equal(parts[1]?.rows.length, 5);
	assert.equal(parts[1]?.allLabel, "All 7");
	assert.equal(parts[1]?.href, "/a");
});
test("missing, failed or ungranted expansion falls back without disclosing text", async () => {
	assert.equal(
		presentRecordParts(
			[{ stream: "bodies", href: "/b" }],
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
			[{ stream: "bodies", href: "/b" }],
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

test("the shared record row truncates names while the detail page orders text before context and fields", async () => {
	const { readFileSync } = await import("node:fs");
	const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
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
		/\.rr-g-record-name\s*\{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/,
	);
	const content = source.slice(
		source.indexOf("<ThingPage", source.indexOf("<RecordInspector")),
	);
	assert.ok(
		content.indexOf("part.texts.map") < content.indexOf("rr-g-page__intro"),
	);
	assert.ok(
		content.indexOf("rr-g-page__intro") < content.indexOf("recordFieldEntries"),
	);
	assert.match(content, /textPartCount > 1/);
	assert.match(content, /intro=\{textPartCount/);
});
