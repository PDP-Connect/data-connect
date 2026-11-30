// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ToolStep } from "../harness/exchange.ts";
import { resultWords, stepWords } from "./step-words.ts";

const step = (over: Partial<ToolStep>): ToolStep => ({
	arguments: {},
	argumentsText: "{}",
	id: "1",
	isError: false,
	name: "search",
	status: "done",
	...over,
});

test("a call is said in plain words, with what it asked for", () => {
	assert.equal(
		stepWords(step({ arguments: { q: "coffee filters" } })),
		'Searching for "coffee filters"',
	);
	assert.equal(
		stepWords(step({ arguments: { stream: "orders" }, name: "query_records" })),
		"Listing orders records",
	);
	assert.equal(stepWords(step({ name: "mystery" })), "Reading your records");
	assert.equal(stepWords(step({ arguments: "not json" })), "Searching your records");
});

test("what came back is said as found, empty or failed, never as ok for an error", () => {
	const record = {
		connector_key: "c",
		record_key: "r1",
		stream: "s",
	};
	assert.equal(
		resultWords(step({ structured: { results: [record, { ...record, record_key: "r2" }] }, text: "x" })),
		"2 records found",
	);
	assert.equal(resultWords(step({ text: "" })), "Nothing came back");
	assert.equal(
		resultWords(step({ failureCode: "unknown", isError: true, text: "boom" })),
		"Couldn't read your records: something went wrong.",
	);
	assert.equal(
		resultWords(step({ failureCode: "unknown", isError: true, text: "" })),
		"Couldn't read your records: something went wrong.",
	);
	assert.equal(resultWords(step({ status: "running" })), null);
});

test("a failed call uses the closed failure wording and never exposes the error text", () => {
	assert.equal(
		resultWords(
			step({ failureCode: "server_error", failureStatus: 500, isError: true, text: "private body" }),
		),
		"Couldn't read your records: the server had a problem.",
	);
});
