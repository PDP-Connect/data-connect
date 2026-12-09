// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { RecordRef } from "../../lib/ask/records/record-refs.ts";
import { recordRowText } from "./record-row-text.ts";

const ref: RecordRef = {
	connectionId: "cin_a",
	connectorId: "reddit",
	href: "/explore",
	preview: { kind: "generic", title: "Great protocol post" },
	recordId: "c1",
	source: "Reddit",
	stream: "comments",
};

test("a row reads title, then Source · Kind of data, with no date", () => {
	assert.deepEqual(recordRowText(ref, undefined, { language: "en-US" }), {
		line: "Reddit · Comments",
		title: "Great protocol post",
	});
});

test("the sheet adds the record's own date in words, never a raw time", () => {
	const { line } = recordRowText(ref, "2024-03-05T10:00:00.000Z", { language: "en-US" });
	assert.match(line, /^Reddit · Comments · \S/);
	assert.doesNotMatch(line, /2024-03-05T|\.000Z/);
});

test("a date that could not be checked says so in the date's place; a stream with no date field shows nothing", async () => {
	const { recordRowText } = await import("./record-row-text.ts");
	const record = {
		connectionId: "cin_a",
		connectorId: "reddit",
		href: "/explore",
		preview: { kind: "generic" as const, title: "A post" },
		recordId: "p1",
		source: "Reddit",
		stream: "posts",
	};
	assert.match(
		recordRowText(record, null, { language: "en-US", dateKnown: false }).line,
		/ · Time not available$/,
	);
	assert.doesNotMatch(recordRowText(record, null, { language: "en-US" }).line, /Time not available/);
});
