// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { createAskHarness } from "../../lib/ask/harness/harness.ts";
import { createFakeMcp } from "../../lib/ask/harness/testing/fake-mcp.ts";
import {
	createScriptedModel,
	type ScriptedTurn,
} from "../../lib/ask/harness/testing/scripted-model.ts";
import { createAskChatAdapter } from "./ask-runtime.ts";

const settings = () => ({ thinking: false });
const userMessages = [
	{ content: [{ text: "what did I buy?", type: "text" }], role: "user" },
];

// The real harness with a scripted model and an empty tool list. Each turn
// streams its text in deltas, so the harness emits running snapshots with new
// text before the exit. The adapter must still show the last text on each exit.
async function runAdapter(turns: ScriptedTurn[], abortAfterMs?: number) {
	const scripted = createScriptedModel(turns);
	const harness = createAskHarness({
		model: scripted.model,
		settings,
		transport: { fetch: createFakeMcp({ tools: [] }).fetch, url: "/mcp" },
	});
	const adapter = createAskChatAdapter(harness);
	const controller = new AbortController();
	// The adapter skips running snapshots after the first, so cancel by time.
	const timer =
		abortAfterMs === undefined
			? undefined
			: setTimeout(() => controller.abort(), abortAfterMs);
	const texts: string[] = [];
	const updates = adapter.run({
		abortSignal: controller.signal,
		messages: userMessages,
	} as never) as AsyncGenerator<{ content: { type: string; text?: string }[] }>;
	for await (const update of updates) {
		texts.push(
			update.content
				.filter((part) => part.type === "text")
				.map((part) => part.text ?? "")
				.join(""),
		);
	}
	clearTimeout(timer);
	return { aborted: controller.signal.aborted, lastText: texts.at(-1) };
}

test("normal finish: the final text is the last streamed text", async () => {
	const { lastText } = await runAdapter([
		{ text: ["Looking at ", "your orders", ", two of them"] },
	]);
	assert.equal(lastText, "Looking at your orders, two of them");
});

test("cancel: the final text is the last streamed text", async () => {
	const { aborted, lastText } = await runAdapter(
		[{ hang: true, text: ["Looking at ", "your orders"] }],
		50,
	);
	assert.ok(aborted, "the run was cancelled");
	assert.equal(lastText, "Looking at your orders");
});

test("error: the final text is the last streamed text", async () => {
	const { lastText } = await runAdapter([
		{ error: "out of memory", text: ["So far ", "the answer"] },
	]);
	assert.equal(lastText, "So far the answer");
});
