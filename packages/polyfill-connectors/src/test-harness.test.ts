// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTerminatedRun } from "./test-harness.ts";

const lines = (...messages: unknown[]) => messages.map((message) => JSON.stringify(message)).join("\n");
const done = { type: "DONE", status: "succeeded", records_emitted: 1 };
const record = { type: "RECORD", stream: "messages", key: "1", data: {} };

test("a run that ends with a legal DONE parses", () => {
	assert.equal(parseTerminatedRun(lines(record, done), 0).length, 2);
});

test("a DONE without a status is refused", () => {
	assert.throws(
		() => parseTerminatedRun(lines(record, { type: "DONE", records_emitted: 1 }), 0),
		/no legal status/,
	);
	assert.throws(() => parseTerminatedRun(lines({ ...done, status: "ok" }), 0), /no legal status/);
});

test("a message after DONE is refused", () => {
	assert.throws(() => parseTerminatedRun(lines(done, record), 0), /RECORD after DONE/);
	assert.throws(() => parseTerminatedRun(lines(done, done), 0), /DONE after DONE/);
});

test("a DONE without a whole records_emitted count, or a failed DONE without an error, is refused", () => {
	assert.throws(() => parseTerminatedRun(lines({ ...done, records_emitted: "1" }), 0), /records_emitted/);
	assert.throws(() => parseTerminatedRun(lines({ ...done, status: "failed" }), 1), /no error message/);
	const failed = { ...done, status: "failed", error: { message: "blocked" } };
	assert.throws(() => parseTerminatedRun(lines(failed), 1), /boolean retryable/);
	assert.throws(
		() => parseTerminatedRun(lines({ ...failed, error: { message: "blocked", retryable: "no" } }), 1),
		/boolean retryable/,
	);
	assert.equal(parseTerminatedRun(lines({ ...failed, error: { message: "blocked", retryable: false } }), 1).length, 1);
});

test("a run without DONE, or with a non-message line, is refused", () => {
	assert.throws(() => parseTerminatedRun(lines(record), 0), /without DONE/);
	assert.throws(() => parseTerminatedRun(`${lines(record)}\n42\n${lines(done)}`, 0), /not a protocol message/);
});
