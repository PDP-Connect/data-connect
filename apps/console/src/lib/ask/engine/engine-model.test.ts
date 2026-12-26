// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type { ModelEvent, ModelMessage, ToolSpec } from "../harness/types.ts";
import {
	buildRequest,
	createEngineModel,
	parseArguments,
	toChatMessages,
} from "./engine-model.ts";
import type {
	ChatChunk,
	ChatClient,
	ChatRequest,
	TurnStats,
} from "./engine-types.ts";
import { customModelEntry, MODELS } from "./models.ts";

const [stock] = MODELS as [(typeof MODELS)[number]];
/** A second model, with thinking off by default, standing in for a model another build may list. */
const other = customModelEntry("https://models.test/o/m/resolve/main/Other-Q4.gguf", undefined);

/** Raw chunk streams the engine produced in Chrome for the fixture question; see recorded/README.md. */
const recorded = (name: string): ChatChunk[] =>
	JSON.parse(
		readFileSync(new URL(`./recorded/${name}.json`, import.meta.url), "utf8"),
	).chunks;

const tools: ToolSpec[] = [
	{
		description: "Search",
		inputSchema: { properties: { q: { type: "string" } }, type: "object" },
		name: "search",
	},
];
const settings = { thinking: true };

async function* chunksOf(list: ChatChunk[]): AsyncGenerator<ChatChunk> {
	for (const c of list) yield c;
}
const replay =
	(list: ChatChunk[], seen?: ChatRequest[]): ChatClient =>
	async (request) => {
		seen?.push(request);
		return chunksOf(list);
	};

async function run(
	chat: ChatClient,
	opts: {
		entry?: typeof stock;
		messages?: ModelMessage[];
		onTurn?: (s: TurnStats) => void;
		signal?: AbortSignal;
	} = {},
) {
	let t = 0;
	const model = createEngineModel({
		chat,
		entry: opts.entry ?? stock,
		now: () => (t += 100),
		...(opts.onTurn ? { onTurn: opts.onTurn } : {}),
	});
	const events: ModelEvent[] = [];
	for await (const e of model.generate({
		messages: opts.messages ?? [
			{ content: "Which coffee filters did I buy?", role: "user" },
		],
		settings,
		signal: opts.signal ?? new AbortController().signal,
		tools,
	})) {
		events.push(e);
	}
	return events;
}

test("a recorded first turn with thinking on becomes one tool call and a done", async () => {
	const stats: TurnStats[] = [];
	const events = await run(replay(recorded("stock-thinking-call")), {
		onTurn: (s) => stats.push(s),
	});
	const calls = events.filter((e) => e.type === "tool_call");
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], {
		arguments: { q: "coffee filter" },
		id: calls[0]?.type === "tool_call" ? calls[0].id : "",
		name: "search",
		type: "tool_call",
	});
	assert.equal(
		events.some((e) => e.type === "text"),
		false,
		"thinking text is not shown as the answer",
	);
	const done = events.at(-1);
	assert.equal(done?.type, "done");
	assert.ok(done?.type === "done" && (done.usage.promptTokens ?? 0) > 1000);
	assert.ok(done?.type === "done" && (done.usage.timeToFirstTokenMs ?? 0) > 0);
	assert.equal(stats[0]?.finishReason, "tool_calls");
	assert.equal(stats[0]?.cachedPromptTokens, 0);
});

test("a recorded answer turn streams text and reports the cached prompt", async () => {
	const stats: TurnStats[] = [];
	const events = await run(replay(recorded("stock-thinking-answer")), {
		onTurn: (s) => stats.push(s),
	});
	const text = events
		.flatMap((e) => (e.type === "text" ? [e.delta] : []))
		.join("");
	assert.match(text, /Melitta/);
	assert.equal(events.filter((e) => e.type === "tool_call").length, 0);
	assert.ok((stats[0]?.cachedPromptTokens ?? 0) > 1000);
	const done = events.at(-1);
	assert.ok(done?.type === "done");
	assert.equal(done.usage.cachedPromptTokens, stats[0]?.cachedPromptTokens);
});

test("a recorded turn from the other model (thinking off) maps the same way", async () => {
	const events = await run(replay(recorded("lira-call")), { entry: other });
	const call = events.find((e) => e.type === "tool_call");
	assert.ok(call?.type === "tool_call");
	assert.equal(call.name, "search");
	assert.equal(typeof (call.arguments as { q: unknown }).q, "string");
});

const delta = (
	d: NonNullable<ChatChunk["choices"][number]["delta"]>,
	finish?: string,
): ChatChunk => ({
	choices: [{ delta: d, ...(finish ? { finish_reason: finish } : {}) }],
});

test("a chunk with reasoning_content is a reasoning event, never answer text", async () => {
	const events = await run(
		replay([
			delta({ reasoning_content: "The person wants " }),
			delta({ reasoning_content: "their latest record." }),
			delta({ content: "Here it is." }, "stop"),
		]),
	);
	assert.deepEqual(
		events.map((e) =>
			e.type === "reasoning" || e.type === "text" ? `${e.type}:${e.delta}` : e.type,
		),
		[
			"reasoning:The person wants ",
			"reasoning:their latest record.",
			"text:Here it is.",
			"done",
		],
	);
});

test("the recorded thinking turn keeps its reasoning as reasoning and none of it as text", async () => {
	const events = await run(replay(recorded("stock-thinking-call")));
	const reasoning = events.flatMap((e) =>
		e.type === "reasoning" ? [e.delta] : [],
	);
	assert.ok(reasoning.join("").length > 0);
	assert.equal(
		events.some((e) => e.type === "text"),
		false,
	);
});

test("calls split across chunks join in index order; text before a call is kept", async () => {
	const events = await run(
		replay([
			delta({ content: "Looking. " }),
			delta({
				tool_calls: [
					{
						function: { arguments: '{"q":"b', name: "sear" },
						id: "c2",
						index: 1,
					},
				],
			}),
			delta({
				tool_calls: [
					{
						function: { arguments: '{"q":"a"}', name: "search" },
						id: "c1",
						index: 0,
					},
				],
			}),
			delta(
				{
					tool_calls: [
						{ function: { arguments: 'ee"}', name: "ch" }, index: 1 },
					],
				},
				"tool_calls",
			),
		]),
	);
	assert.deepEqual(
		events.map((e) =>
			e.type === "tool_call"
				? `${e.name}:${JSON.stringify(e.arguments)}:${e.id}`
				: e.type,
		),
		["text", 'search:{"q":"a"}:c1', 'search:{"q":"bee"}:c2', "done"],
	);
});

test("arguments that are not JSON are handed on as text; empty means no arguments", async () => {
	assert.equal(parseArguments('{"q": '), '{"q": ');
	assert.deepEqual(parseArguments(""), {});
	assert.deepEqual(parseArguments('{"q":1}'), { q: 1 });
	const events = await run(
		replay([
			delta(
				{
					tool_calls: [
						{ function: { arguments: "{broken", name: "search" }, index: 0 },
					],
				},
				"tool_calls",
			),
		]),
	);
	assert.deepEqual(events[0], {
		arguments: "{broken",
		name: "search",
		type: "tool_call",
	});
});

test("a call with no tool name is an error event, not a thrown error", async () => {
	const events = await run(
		replay([
			delta(
				{ tool_calls: [{ function: { arguments: "{}" }, index: 0 }] },
				"tool_calls",
			),
		]),
	);
	assert.equal(events.length, 1);
	assert.equal(events[0]?.type, "error");
});

test("running out of tokens without a call ends the turn marked as cut off, not as an error", async () => {
	const events = await run(replay([delta({ content: "The answ" }, "length")]));
	const last = events.at(-1);
	assert.ok(last?.type === "done" && last.cutOff === true);
	assert.ok(!events.some((e) => e.type === "error"));
});

test("a turn that ends normally is not marked as cut off", async () => {
	const events = await run(replay([delta({ content: "Done." }, "stop")]));
	const last = events.at(-1);
	assert.ok(last?.type === "done" && last.cutOff === undefined);
});

test("a failure from the engine, before or during the stream, is an error event in plain words", async () => {
	const lost = Object.assign(new Error("ctx"), { code: "gpu-context-lost" });
	const before = await run(async () => {
		throw lost;
	});
	assert.deepEqual(
		before.map((e) => e.type),
		["error"],
	);
	const during = await run(async () =>
		(async function* () {
			yield delta({ content: "hi" });
			throw Object.assign(new Error("boom"), { code: "out-of-memory" });
		})(),
	);
	assert.deepEqual(
		during.map((e) => e.type),
		["text", "error"],
	);
	const last = during.at(-1);
	assert.ok(last?.type === "error" && /ran out of memory/.test(last.message));
});

test("an abort reaches the engine and the stream ends with an AbortError, not an error event", async () => {
	const controller = new AbortController();
	let engineSignal: AbortSignal | undefined;
	const chat: ChatClient = async (_request, signal) => {
		engineSignal = signal;
		return (async function* () {
			yield delta({ content: "partial" });
			await new Promise((_, reject) => {
				const stop = () => reject(new DOMException("Aborted", "AbortError"));
				if (signal.aborted) stop();
				else signal.addEventListener("abort", stop, { once: true });
			});
		})();
	};
	const events: ModelEvent[] = [];
	const model = createEngineModel({ chat, entry: stock });
	await assert.rejects(
		async () => {
			for await (const e of model.generate({
				messages: [{ content: "q", role: "user" }],
				settings,
				signal: controller.signal,
				tools,
			})) {
				events.push(e);
				controller.abort();
			}
		},
		{ name: "AbortError" },
	);
	assert.equal(engineSignal, controller.signal);
	assert.deepEqual(
		events.map((e) => e.type),
		["text"],
	);
});

test("the request carries the model, sampling, tools and the thinking switch", () => {
	const input = {
		messages: [{ content: "hi", role: "user" as const }],
		settings: { thinking: true },
		signal: new AbortController().signal,
		tools,
	};
	const on = buildRequest(stock, input);
	assert.equal(on.model, "LiquidAI/LFM3-1.7B-GGUF");
	assert.equal(on.reasoning_effort, undefined, "thinking on is the engine's default");
	assert.deepEqual(
		[on.temperature, on.top_k, on.repetition_penalty, on.max_tokens, on.top_p, on.min_p],
		[0.1, 50, 1.1, 6144, 1, 0],
	);
	assert.deepEqual(on.tools?.[0], {
		function: {
			description: "Search",
			name: "search",
			parameters: tools[0]?.inputSchema,
		},
		type: "function",
	});
	const off = buildRequest(other, {
		...input,
		settings: { maxTokens: 256, temperature: 0.5, thinking: false, topP: 0.9 },
	});
	assert.equal(off.reasoning_effort, "none");
	assert.deepEqual(
		[off.temperature, off.max_tokens, off.top_p, off.min_p],
		[0.5, 256, 0.9, 0],
	);
	assert.equal(buildRequest(stock, { ...input, tools: [] }).tools, undefined);
});

test("the thread goes to the engine with tool calls as JSON text and results as tool messages", () => {
	const messages: ModelMessage[] = [
		{ content: "sys", role: "system" },
		{ content: "q", role: "user" },
		{
			content: "",
			role: "assistant",
			toolCalls: [
				{ arguments: { q: "x" }, id: "c1", name: "search" },
				{ arguments: "{raw", id: "c2", name: "search" },
			],
		},
		{ content: '{"hits":[]}', name: "search", role: "tool", toolCallId: "c1" },
		{ content: "done", role: "assistant" },
	];
	assert.deepEqual(toChatMessages(messages), [
		{ content: "sys", role: "system" },
		{ content: "q", role: "user" },
		{
			content: "",
			role: "assistant",
			tool_calls: [
				{
					function: { arguments: '{"q":"x"}', name: "search" },
					id: "c1",
					type: "function",
				},
				{
					function: { arguments: "{raw", name: "search" },
					id: "c2",
					type: "function",
				},
			],
		},
		{ content: '{"hits":[]}', role: "tool", tool_call_id: "c1" },
		{ content: "done", role: "assistant" },
	]);
});

test("the installed engine reads the thinking switch and the sampling from the request", async () => {
	// The engine ignores a field it does not know, so only its own reader shows a renamed one.
	const manifest = createRequire(import.meta.url).resolve("webgllm/package.json");
	const reader = new URL("dist/chat-completions.js", pathToFileURL(manifest));
	const { planCompletion } = await import(reader.href);
	const input = {
		messages: [{ content: "hi", role: "user" as const }],
		signal: new AbortController().signal,
		tools,
	};
	const planned = (thinking: boolean) =>
		planCompletion(buildRequest(stock, { ...input, settings: { thinking } })).generate;
	assert.equal(planned(false).thinking, false);
	assert.equal(planned(true).thinking, undefined, "unset: the engine thinks by default");
	const { min_p, top_p } = planned(true).sampling;
	assert.deepEqual({ min_p, top_p }, { min_p: 0, top_p: 1 }, "neither cuts a word the model could choose");
});

test("the settings read at the start of each turn win over the harness's", async () => {
	const seen: ChatRequest[] = [];
	const model = createEngineModel({
		chat: replay([delta({ content: "ok" }, "stop")], seen),
		entry: stock,
		settings: () => ({ temperature: 0.9 }),
	});
	const turn = model.generate({
		messages: [],
		settings: { temperature: 0.2, thinking: true },
		signal: new AbortController().signal,
		tools: [],
	})[Symbol.asyncIterator]();
	while (!(await turn.next()).done) {
		// drain
	}
	assert.equal(seen[0]?.temperature, 0.9);
});

test("context limit errors carry a closed code before and during streaming", async () => {
	const error = () => Object.assign(new Error("PRIVATE"), { code: "context-length-exceeded" });
	const before = await run(async () => { throw error(); });
	const during = await run(async () => (async function* () { yield Promise.reject(error()); })());
	for (const events of [before, during]) {
		assert.equal(events[0]?.type, "error");
		assert.equal(events[0]?.type === "error" && events[0].code, "context-length-exceeded");
	}
});
