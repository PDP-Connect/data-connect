// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exchange } from "../harness/exchange.ts";
import { recencyNote, WORD_SEARCH_NOTE } from "./recency-note.ts";

const tool = (name: string, args: unknown, isError = false) =>
	({
		arguments: args,
		argumentsText: JSON.stringify(args),
		id: `${name}-1`,
		isError,
		name,
		status: "done",
		type: "tool",
	}) as const;

const exchange = (question: string, parts: Exchange["parts"], status: Exchange["status"] = "answered") =>
	({ details: {}, id: "e", marked: false, parts, question, status }) as unknown as Exchange;

test("a latest question answered from a word search carries the note", () => {
	assert.equal(
		recencyNote(exchange("What is my latest record?", [tool("search", { q: "latest" }), { text: "x", type: "text" }])),
		WORD_SEARCH_NOTE,
	);
});

test("a latest question answered from a sorted read carries no note", () => {
	for (const q of ["What is my latest record?", "my newest order", "the most recent message", "oldest photo", "earliest purchase"]) {
		assert.equal(
			recencyNote(exchange(q, [tool("query_records", { sort: "-emitted_at", stream: "orders" })])),
			null,
			q,
		);
	}
});

test("a sort that failed, or a read with no sort, does not count", () => {
	assert.equal(
		recencyNote(exchange("latest order", [tool("query_records", { sort: "-d", stream: "o" }, true)])),
		WORD_SEARCH_NOTE,
	);
	assert.equal(recencyNote(exchange("latest order", [tool("query_records", { stream: "o" })])), WORD_SEARCH_NOTE);
});

test("other questions, unfinished runs and answers with no read carry no note", () => {
	assert.equal(recencyNote(exchange("Which coffee filters did I buy?", [tool("search", { q: "filters" })])), null);
	assert.equal(recencyNote(exchange("latest record", [tool("search", { q: "x" })], "running")), null);
	assert.equal(recencyNote(exchange("latest record", [tool("search", { q: "x" })], "stopped")), null);
	assert.equal(recencyNote(exchange("latest record", [{ text: "x", type: "text" }])), null);
});
