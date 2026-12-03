// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { fitToMemory, lookupSummary, messageTokens } from "./memory.ts";
import type { ModelMessage } from "./types.ts";

const call = { arguments: { q: "wife" }, id: "c", name: "search" };
const exchange = (n: number, resultChars: number): ModelMessage[] => [
	{ content: `question ${n}`, role: "user" },
	{ content: "", role: "assistant", toolCalls: [{ ...call, id: `c${n}` }] },
	{
		content: "r".repeat(resultChars),
		name: "search",
		role: "tool",
		summary: lookupSummary(call, { isError: false, recordCount: 3 }),
		toolCallId: `c${n}`,
	},
	{ content: `answer ${n}`, role: "assistant" },
];
const total = (messages: readonly ModelMessage[]) =>
	messages.reduce((sum, m) => sum + messageTokens(m), 0);

test("the line for a set-aside lookup says what was looked up and how many records came back", () => {
	assert.match(
		lookupSummary(call, { isError: false, recordCount: 3 }),
		/search \{"q":"wife"\}: 3 records found/,
	);
	assert.match(
		lookupSummary(call, { isError: false, recordCount: 1 }),
		/1 record found/,
	);
	assert.match(lookupSummary(call, { isError: true }), /returned an error/);
	assert.doesNotMatch(lookupSummary(call, { isError: false }), /found/);
});

test("nothing is changed while the conversation fits", () => {
	const messages = [...exchange(1, 3000), ...exchange(2, 3000)];
	const fit = fitToMemory(messages, total(messages));
	assert.deepEqual(fit, { dropped: false, fits: true, messages });
});

test("old lookup results go first, oldest first, and the questions and answers stay", () => {
	const messages = [
		...exchange(1, 3000),
		...exchange(2, 3000),
		...exchange(3, 3000),
	];
	// Room short by a little under one raw result: setting the oldest aside is enough.
	const fit = fitToMemory(messages, total(messages) - 900);
	assert.equal(fit.fits, true);
	assert.equal(fit.dropped, false);
	const tool = fit.messages.filter((m) => m.role === "tool");
	assert.match(tool[0]?.content ?? "", /3 records found/);
	assert.equal(tool[1]?.content.startsWith("r"), true);
	assert.equal(tool[2]?.content.startsWith("r"), true);
	assert.equal(fit.messages.filter((m) => m.role === "user").length, 3);
	assert.equal(
		fit.messages.filter(
			(m) => m.role === "assistant" && m.content.startsWith("answer"),
		).length,
		3,
	);
});

test("the oldest whole exchanges go only after every old lookup is set aside", () => {
	const messages = [
		...exchange(1, 3000),
		...exchange(2, 3000),
		...exchange(3, 3000),
	];
	const fit = fitToMemory(messages, 200);
	assert.equal(fit.dropped, true);
	assert.equal(fit.fits, true);
	assert.equal(fit.messages[0]?.role, "user");
	assert.ok(fit.messages.some((m) => m.content === "question 3"));
	assert.ok(!fit.messages.some((m) => m.content === "question 1"));
});

test("lookups made earlier in the same question are set aside before the latest ones", () => {
	const messages: ModelMessage[] = [
		{ content: "question", role: "user" },
		...[1, 2, 3].flatMap((n) => [
			{
				content: "",
				role: "assistant",
				toolCalls: [{ ...call, id: `c${n}` }],
			} as ModelMessage,
			{
				content: "r".repeat(6000),
				name: "search",
				role: "tool",
				summary: "[short]",
				toolCallId: `c${n}`,
			} as ModelMessage,
		]),
	];
	const fit = fitToMemory(messages, total(messages) - 3000);
	const tool = fit.messages.filter((m) => m.role === "tool");
	assert.equal(tool[0]?.content, "[short]");
	assert.equal(tool[2]?.content.length, 6000);
});

test("a question that does not fit on its own is reported, never cut", () => {
	const messages = exchange(1, 6000);
	const fit = fitToMemory(messages, 10);
	assert.equal(fit.fits, false);
	assert.equal(fit.messages.filter((m) => m.role === "user").length, 1);
});

test("the sole older turn is dropped when the current question fits alone", () => {
	const current: ModelMessage = { role: "user", content: "current" };
	const fit = fitToMemory([...exchange(1, 100), current], messageTokens(current));
	assert.deepEqual(fit, { dropped: true, fits: true, messages: [current] });
});
