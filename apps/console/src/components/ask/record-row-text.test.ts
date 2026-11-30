// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { RecordRef } from "../../lib/ask/records/record-refs.ts";
import { recordRowText } from "./record-row-text.ts";

const ref: RecordRef = {
	connectionId: "cin_a",
	connectorId: "reddit",
	displayAt: null,
	href: "/explore",
	preview: { kind: "generic", title: "Great protocol post" },
	recordId: "c1",
	source: "Reddit",
	stream: "comments",
};

test("a row reads title, then Source · Kind of data, with no date", () => {
	assert.deepEqual(recordRowText(ref), {
		line: "Reddit · Comments",
		title: "Great protocol post",
	});
});

test("the sheet adds the record's own date in words, never a raw time", () => {
	const { line } = recordRowText(ref, "2024-03-05T10:00:00.000Z");
	assert.match(line, /^Reddit · Comments · \S/);
	assert.doesNotMatch(line, /2024-03-05T|\.000Z/);
});
