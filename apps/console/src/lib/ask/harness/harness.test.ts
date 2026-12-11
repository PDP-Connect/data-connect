// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Exchange, promptTokensWords } from "./exchange.ts";
import { buildReport } from "./report.ts";
import {
	createAskHarness,
	DEFAULT_SYSTEM_PROMPT,
	type HarnessOptions,
} from "./harness.ts";
import { estimateTokens, messageTokens } from "./memory.ts";
import { createFakeMcp } from "./testing/fake-mcp.ts";
import { realServerTransport } from "./testing/real-server.ts";
import {
	createScriptedModel,
	type ScriptedPlan,
} from "./testing/scripted-model.ts";
import type { McpFetch, ModelSettings } from "./types.ts";

const settings = (): ModelSettings => ({ thinking: false });
const SECRET_IN_SERVER = "server-side-only-token";

// A record server with two sources, answering what the real MCP server's search tool asks.
const rsFetch = (async (input: string | URL | Request) => {
	const url = new URL(input.toString());
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			headers: { "content-type": "application/json" },
			status,
		});
	if (url.pathname === "/v1/search") {
		return json({
			hits: [
				{
					connection_id: "cin_a",
					connector_key: "amazon",
					display_name: "Amazon",
					id: "o1",
					stream: "orders",
					title: "Melitta filters",
				},
				{
					connection_id: "cin_a",
					connector_key: "amazon",
					display_name: "Amazon",
					id: "o2",
					stream: "orders",
					title: "Chemex filters",
				},
			],
			object: "list",
		});
	}
	return json({ error: { code: "not_found", type: "not_found" } }, 404);
}) as typeof fetch;

const lookupTool = (
	name: string,
	annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean },
) => ({
	...(annotations ? { annotations } : {}),
	description: `Tool ${name}`,
	inputSchema: {
		additionalProperties: false,
		properties: {
			q: { minLength: 1, type: "string" },
			limit: { maximum: 100, minimum: 1, type: "integer" },
		},
		required: ["q"],
		type: "object",
	},
	name,
});

function harnessFor(
	plan: ScriptedPlan,
	transportFetch: McpFetch,
	extra: Partial<HarnessOptions> = {},
) {
	const scripted = createScriptedModel(plan);
	const harness = createAskHarness({
		model: scripted.model,
		settings,
		transport: { fetch: transportFetch, url: "/mcp" },
		...extra,
	});
	return { ...scripted, harness };
}

async function ask(
	harness: ReturnType<typeof createAskHarness>,
	question: string,
	signal?: AbortSignal,
): Promise<Exchange> {
	let last: Exchange | undefined;
	for await (const exchange of harness.ask(question, signal)) {
		last = exchange;
	}
	assert.ok(last, "the run produced no exchange");
	return last;
}

const toolMessages = (messages: { role: string; content: string }[]) =>
	messages.filter((m) => m.role === "tool");

test("question -> real tools discovered -> tool call run on the real server -> answer", async () => {
	const { harness, received } = harnessFor(
		[
			{ calls: [{ arguments: { q: "coffee filters" }, name: "search" }] },
			{ text: ["You bought ", "two things."] },
		],
		realServerTransport(rsFetch),
	);
	const exchange = await ask(harness, "Which coffee filters did I buy?");

	assert.equal(exchange.status, "answered", exchange.message ?? "");
	assert.deepEqual(received[0]?.toolNames.sort(), [
		"aggregate",
		"fetch",
		"query_records",
		"read_record_field",
		"schema",
		"search",
	]);
	const step = exchange.parts.find((p) => p.type === "tool");
	assert.ok(step && step.type === "tool");
	assert.equal(step.name, "search");
	assert.equal(step.isError, false);
	assert.match(step.text ?? "", /Melitta filters/);
	assert.ok((step.durationMs ?? -1) >= 0);
	assert.equal(
		exchange.parts.at(-1)?.type === "text" &&
			exchange.parts.at(-1)?.type === "text"
			? (exchange.parts.at(-1) as { text: string }).text
			: "",
		"You bought two things.",
	);
	assert.equal(exchange.details.steps, 2);
	assert.equal(exchange.details.toolCalls, 1);
	assert.equal(exchange.details.promptTokens, 40);
	assert.equal(exchange.details.completionTokens, 10);
	assert.ok(
		exchange.details.timeToFirstTokenMs !== null &&
			exchange.details.totalMs !== null,
	);
	// The model's second turn saw the tool result as a tool message.
	assert.match(
		toolMessages(received[1]?.messages ?? [])[0]?.content ?? "",
		/Chemex filters/,
	);
});

test("an invalid call goes back to the model as the tool result and the corrected call runs", async () => {
	const { harness, received } = harnessFor(
		[
			{ calls: [{ arguments: { limit: 500 }, name: "search" }] },
			{ calls: [{ arguments: { q: "filters", limit: 5 }, name: "search" }] },
			{ text: ["Done."] },
		],
		realServerTransport(rsFetch),
	);
	const exchange = await ask(harness, "q");
	const tools = exchange.parts.filter((p) => p.type === "tool");
	assert.equal(tools.length, 2);
	assert.equal(tools[0]?.type === "tool" && tools[0].isError, true);
	const first = toolMessages(received[1]?.messages ?? [])[0]?.content ?? "";
	assert.match(first, /Invalid arguments for search/);
	assert.match(first, /arguments\.q is required/);
	assert.match(first, /arguments\.limit must be at most 100/);
	assert.equal(tools[1]?.type === "tool" && tools[1].isError, false);
	assert.equal(exchange.status, "answered");
	assert.equal(exchange.details.steps, 3);
});

test("a call for a tool that was not offered is refused to the model, not run", async () => {
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		[
			{ calls: [{ arguments: {}, name: "delete_everything" }] },
			{ text: ["ok"] },
		],
		fake.fetch,
	);
	await ask(harness, "q");
	assert.match(
		toolMessages(received[1]?.messages ?? [])[0]?.content ?? "",
		/Unknown tool "delete_everything".*lookup/,
	);
	assert.equal(fake.callsTo("delete_everything").length, 0);
});

test("only read-only tools are offered", async () => {
	const fake = createFakeMcp({
		tools: [
			lookupTool("marked_read", { readOnlyHint: true }),
			lookupTool("marked_write", { readOnlyHint: false }),
			lookupTool("marked_destructive", {
				destructiveHint: true,
				readOnlyHint: true,
			}),
			lookupTool("unmarked_unlisted"),
			lookupTool("unmarked_listed"),
			lookupTool("listed_but_marked_write", { readOnlyHint: false }),
		],
	});
	const { harness, received } = harnessFor([{ text: ["hi"] }], fake.fetch, {
		fallbackReadToolNames: ["unmarked_listed", "listed_but_marked_write"],
	});
	await ask(harness, "q");
	assert.deepEqual(received[0]?.toolNames, ["marked_read", "unmarked_listed"]);
});

test("a long result is shortened for the model with a visible note", async () => {
	const fake = createFakeMcp({
		call: () => ({ content: [{ text: "x".repeat(20_000), type: "text" }] }),
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		[{ calls: [{ arguments: { q: "a" }, name: "lookup" }] }, { text: ["ok"] }],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	const content = toolMessages(received[1]?.messages ?? [])[0]?.content ?? "";
	assert.match(content, /result shortened: 6000 of 20000 characters shown/);
	assert.ok(content.length < 6300);
	const step = exchange.parts.find((p) => p.type === "tool");
	assert.ok(
		step?.type === "tool" &&
			step.shownChars === 6000 &&
			step.totalChars === 20_000,
	);
});

test("the result limit is a setting", async () => {
	const fake = createFakeMcp({
		call: () => ({ content: [{ text: "y".repeat(500), type: "text" }] }),
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		[{ calls: [{ arguments: { q: "a" }, name: "lookup" }] }, { text: ["ok"] }],
		fake.fetch,
		{
			limits: { maxResultChars: 100 },
		},
	);
	await ask(harness, "q");
	assert.match(
		toolMessages(received[1]?.messages ?? [])[0]?.content ?? "",
		/100 of 500 characters shown/,
	);
});

test("a model that keeps calling tools stops at 12 steps with a clear message", async () => {
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		[{ calls: [{ arguments: { q: "again" }, name: "lookup" }] }],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "step-cap");
	assert.equal(received.length, 13);
	assert.match(
		exchange.message ?? "",
		/I ran out of steps before I could answer/,
	);
	assert.equal(exchange.details.limits.maxSteps, 12);
});

test("at the step cap the model gets one last turn with no tools and the person gets its answer", async () => {
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		(_input, index) =>
			index < 12
				? { calls: [{ arguments: { q: "again" }, name: "lookup" }] }
				: { text: ["From what I found, ", "your wife is Ana."] },
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "answered");
	assert.equal(exchange.message, undefined);
	assert.equal(received.length, 13);
	assert.deepEqual(received[12]?.toolNames, []);
	const last = received[12]?.messages.at(-1);
	assert.equal(last?.role, "user");
	assert.match(last?.content ?? "", /could not find/);
	assert.equal(exchange.details.steps, 12);
	assert.ok(
		exchange.parts.some(
			(p) => p.type === "text" && p.text === "From what I found, your wife is Ana.",
		),
	);
	// The instruction is not kept: the next question starts from tool results and the answer.
	await ask(harness, "next");
	const next = received.at(-1)?.messages ?? [];
	assert.ok(!next.some((m) => m.role === "user" && /could not find/.test(m.content)));
	assert.ok(next.some((m) => m.role === "assistant" && m.content.includes("your wife is Ana")));
});

test("if the last turn also writes nothing, the person still gets the step-cap message", async () => {
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		(_input, index) =>
			index < 3
				? { calls: [{ arguments: { q: "again" }, name: "lookup" }] }
				: { text: [] },
		fake.fetch,
		{ limits: { maxSteps: 3 } },
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "step-cap");
	assert.equal(received.length, 4);
});

test("a failed or invalid final turn leaves no partial answer or unrun call in the result", async () => {
	const fake = createFakeMcp({ tools: [lookupTool("lookup", { readOnlyHint: true })] });
	for (const final of [
		{ text: ["unsupported"], error: "model failed" },
		{ text: ["unsupported"], calls: [{ name: "lookup", arguments: { q: "unrun" } }] },
	]) {
		const { harness } = harnessFor((_input, index) => index === 0
			? { calls: [{ name: "lookup", arguments: { q: "found" } }] }
			: final, fake.fetch, { limits: { maxSteps: 1 } });
		const exchange = await ask(harness, "q");
		assert.equal(exchange.status, "step-cap");
		assert.ok(!JSON.stringify(exchange.parts).includes("unsupported"));
		assert.ok(!JSON.stringify(exchange.parts).includes("unrun"));
		assert.match(buildReport(exchange), /Diagnostic: Final answer/);
	}
});

test("a synchronous failure starting the final turn reaches the step-cap fallback", async () => {
	const fake = createFakeMcp({ tools: [lookupTool("lookup", { readOnlyHint: true })] });
	const scripted = createScriptedModel([{ calls: [{ name: "lookup", arguments: { q: "found" } }] }]);
	const { harness } = harnessFor([], fake.fetch, {
		limits: { maxSteps: 1 },
		model: {
			name: "throws",
			generate(input) {
				if (input.tools.length === 0) throw new Error("provider failed to start");
				return scripted.model.generate(input);
			},
		},
	});
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "step-cap");
	assert.match(
		buildReport(exchange),
		/provider_error\): The model provider failed while generating an answer\./,
	);
});

test("an invalid call counts against the step cap", async () => {
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		[{ calls: [{ arguments: {}, name: "lookup" }] }],
		fake.fetch,
		{ limits: { maxSteps: 3 } },
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "step-cap");
	assert.equal(received.length, 4);
	assert.equal(fake.callsTo("lookup").length, 0);
	assert.equal(exchange.details.timeToFirstTokenMs, null);
});

test("first word measures the wait from the question to streamed words", async () => {
	let now = 100;
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness } = harnessFor(
		(_input, turn) => {
			if (turn === 0) {
				now += 6_000;
				return {
					calls: [{ arguments: { q: "filters" }, name: "lookup" }],
					usage: { timeToFirstTokenMs: 150 },
				};
			}
			now += 2_000;
			return { reasoning: ["Found it."], text: ["One filter."] };
		},
		fake.fetch,
		{ now: () => now },
	);
	const exchange = await ask(harness, "Which filter?");
	assert.equal(exchange.status, "answered");
	assert.equal(exchange.details.timeToFirstTokenMs, 8_000);
});

test("Stop mid-stream keeps the text already shown", async () => {
	const { harness } = harnessFor(
		[{ hang: true, text: ["Looking at ", "your orders"] }],
		createFakeMcp({ tools: [] }).fetch,
	);
	const seen: Exchange[] = [];
	const run = (async () => {
		for await (const exchange of harness.ask("q")) {
			seen.push(exchange);
			if (
				exchange.parts.some(
					(p) => p.type === "text" && p.text.includes("your orders"),
				)
			) {
				harness.stop();
			}
		}
	})();
	await run;
	const last = seen.at(-1);
	assert.equal(last?.status, "stopped");
	assert.equal(
		last?.parts[0]?.type === "text" ? last.parts[0].text : "",
		"Looking at your orders",
	);
});

test("Stop mid-request aborts the request and ends the run", async () => {
	let sawAbort = false;
	const fake = createFakeMcp({
		call: (_name, _args, signal) =>
			new Promise((_, reject) => {
				signal.addEventListener("abort", () => {
					sawAbort = true;
					reject(new DOMException("Aborted", "AbortError"));
				});
			}),
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness } = harnessFor(
		[{ calls: [{ arguments: { q: "a" }, name: "lookup" }] }],
		fake.fetch,
	);
	let last: Exchange | undefined;
	for await (const exchange of harness.ask("q")) {
		last = exchange;
		if (
			exchange.parts.some((p) => p.type === "tool" && p.status === "running")
		) {
			setTimeout(() => harness.stop(), 5);
		}
	}
	assert.ok(sawAbort);
	assert.equal(last?.status, "stopped");
	const step = last?.parts.find((p) => p.type === "tool");
	assert.ok(step?.type === "tool" && step.status === "done");
});

test("a stopped question leaves a conversation the next question can continue", async () => {
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		(_input, index) =>
			index === 0 ? { hang: true, text: ["partial"] } : { text: ["fine"] },
		fake.fetch,
	);
	for await (const exchange of harness.ask("first")) {
		if (exchange.parts.length > 0) {
			harness.stop();
		}
	}
	await ask(harness, "second");
	const roles = (received[1]?.messages ?? []).map((m) => m.role);
	assert.deepEqual(roles, ["system", "user", "assistant", "user"]);
});

test("reset discards a result that arrives late and clears everything", async () => {
	let release: (() => void) | undefined;
	const fake = createFakeMcp({
		// Ignores the abort signal on purpose, like a stuck connection that answers after the reset.
		call: () =>
			new Promise((resolve) => {
				release = () =>
					resolve({ content: [{ text: "late answer", type: "text" }] });
			}),
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		(_input, index) =>
			index === 0
				? { calls: [{ arguments: { q: "a" }, name: "lookup" }] }
				: { text: ["new"] },
		fake.fetch,
	);
	const delivered: Exchange[] = [];
	const run = (async () => {
		for await (const exchange of harness.ask("old question")) {
			delivered.push(exchange);
			if (
				exchange.parts.some((p) => p.type === "tool" && p.status === "running")
			) {
				setTimeout(() => {
					harness.reset();
					release?.();
				}, 5);
			}
		}
	})();
	await run;
	assert.ok(
		delivered.every((e) => e.status === "running"),
		"nothing after the reset is delivered",
	);
	assert.equal(harness.exchanges.length, 0);
	await ask(harness, "new question");
	assert.deepEqual(
		(received.at(-1)?.messages ?? [])
			.filter((m) => m.role !== "system")
			.map((m) => m.content),
		["new question"],
	);
	assert.ok(!JSON.stringify(received.at(-1)).includes("late answer"));
});

test("the conversation carries over to the next question", async () => {
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		[{ text: ["one"] }, { text: ["two"] }],
		fake.fetch,
	);
	await ask(harness, "How many filters?");
	await ask(harness, "How much were they?");
	const contents = (received[1]?.messages ?? [])
		.filter((m) => m.role !== "system")
		.map((m) => m.content);
	assert.deepEqual(contents, [
		"How many filters?",
		"one",
		"How much were they?",
	]);
	assert.equal(harness.exchanges.length, 2);
});

test("neither the server's own credential nor the transport's headers reach the model or a report", async () => {
	const realFetch = realServerTransport(rsFetch);
	const withSession: McpFetch = (url, init) =>
		realFetch(url, {
			...init,
			headers: {
				...init.headers,
				cookie: "session=SESSION-SECRET",
				"x-csrf-token": "CSRF-SECRET",
			},
		});
	const { harness, received } = harnessFor(
		[
			{ calls: [{ arguments: { q: "filters" }, name: "search" }] },
			{ text: ["done"] },
		],
		withSession,
	);
	const exchange = await ask(harness, "q");
	const everything = JSON.stringify([received, exchange, harness.exchanges]);
	for (const secret of [SECRET_IN_SERVER, "SESSION-SECRET", "CSRF-SECRET"]) {
		assert.ok(!everything.includes(secret), `${secret} leaked`);
	}
});

test("the tool list comes from the server on every question and follows changes", async () => {
	const fake = createFakeMcp({
		tools: [lookupTool("one", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		[{ text: ["a"] }, { text: ["b"] }],
		fake.fetch,
	);
	await ask(harness, "first");
	fake.setTools([
		lookupTool("two", { readOnlyHint: true }),
		lookupTool("three", { readOnlyHint: true }),
	]);
	await ask(harness, "second");
	assert.deepEqual(received[0]?.toolNames, ["one"]);
	// The model is always given tools sorted by name, whatever order the server listed them in.
	assert.deepEqual(received[1]?.toolNames, ["three", "two"]);
});

test("another MCP server works with the same harness, unchanged", async () => {
	const other = createFakeMcp({
		call: (name, args) => ({
			content: [
				{ text: `${name} says hello to ${String(args.q)}`, type: "text" },
			],
		}),
		tools: [
			{
				...lookupTool("greet", { readOnlyHint: true }),
				description: "Greets someone",
			},
		],
	});
	const { harness, received } = harnessFor(
		[
			{ calls: [{ arguments: { q: "Ada" }, name: "greet" }] },
			{ text: ["Said hello."] },
		],
		other.fetch,
	);
	const exchange = await ask(harness, "Say hello to Ada");
	assert.equal(exchange.status, "answered");
	assert.match(
		toolMessages(received[1]?.messages ?? [])[0]?.content ?? "",
		/greet says hello to Ada/,
	);
});

test("a tool error from the server goes back to the model, which can recover", async () => {
	const fake = createFakeMcp({
		call: () => ({
			content: [{ text: "stream not found", type: "text" }],
			isError: true,
		}),
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		[
			{ calls: [{ arguments: { q: "a" }, name: "lookup" }] },
			{ text: ["I could not find it."] },
		],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "answered");
	const message = toolMessages(received[1]?.messages ?? [])[0] as {
		content: string;
		isError?: boolean;
	};
	assert.equal(message.isError, true);
	assert.match(message.content, /stream not found/);
});

test("an ended session ends the run without telling the model", async () => {
	const fake = createFakeMcp({ status: 401, tools: [] });
	const { harness, received } = harnessFor([{ text: ["x"] }], fake.fetch);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "access-ended");
	assert.equal(received.length, 0);
});

test("a server that does not answer is an error, never an empty answer", async () => {
	const down: McpFetch = () => Promise.reject(new TypeError("network"));
	const { harness } = harnessFor([{ text: ["x"] }], down);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "error");
	assert.equal(
		exchange.message,
		"Couldn’t read your records: DataConnect could not be reached.",
	);
	assert.match(exchange.detail ?? "", /did not answer the initialize request/);
	assert.match(buildReport(exchange), /Detail: could_not_connect/);
	assert.doesNotMatch(buildReport(exchange), /did not answer the initialize request/);
});

test("the model's reasoning is kept in order as reasoning parts, apart from the answer, the model's history and the details", async () => {
	const fake = createFakeMcp({ tools: [lookupTool("search", { readOnlyHint: true })] });
	const { harness, received } = harnessFor(
		[
			{
				calls: [{ arguments: { q: "x" }, name: "search" }],
				reasoning: ["I should ", "search."],
				text: ["Searching."],
				usage: { completionTokens: 7, promptTokens: 10 },
			},
			{
				reasoning: ["Two hits."],
				text: ["You have two."],
				usage: { completionTokens: 3, promptTokens: 20 },
			},
		],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "answered");
	assert.deepEqual(
		exchange.parts.map((p) =>
			p.type === "tool" ? `tool:${p.name}` : `${p.type}:${p.text}`,
		),
		[
			"reasoning:I should search.",
			"text:Searching.",
			"tool:search",
			"reasoning:Two hits.",
			"text:You have two.",
		],
	);
	assert.equal(exchange.details.completionTokens, 10);
	assert.equal(exchange.details.steps, 2);
	assert.equal(exchange.details.toolCalls, 1);
	const sent = JSON.stringify(received[1]?.messages);
	assert.doesNotMatch(sent, /I should search|Two hits/);
	const report = buildReport(exchange);
	assert.match(report, /Reasoning:\nI should search\./);
	assert.doesNotMatch(report, /Answer text:\nI should/);
});

test("a stopped run keeps the reasoning it had written", async () => {
	const fake = createFakeMcp({ tools: [] });
	const { harness } = harnessFor([{ hang: true, reasoning: ["Thinking about it"] }], fake.fetch);
	let last: Exchange | undefined;
	for await (const exchange of harness.ask("q")) {
		last = exchange;
		if (exchange.parts.length > 0) {
			harness.stop();
		}
	}
	assert.equal(last?.status, "stopped");
	assert.deepEqual(last?.parts, [{ text: "Thinking about it", type: "reasoning" }]);
});

test("a tool call that cannot connect keeps technical details out of its message and report", async () => {
	const base = createFakeMcp({ tools: [lookupTool("search", { readOnlyHint: true })] });
	const flaky: McpFetch = (url, init) =>
		(JSON.parse(init.body) as { method?: string }).method === "tools/call"
			? Promise.reject(new TypeError("network"))
			: base.fetch(url, init);
	const { harness } = harnessFor(
		[{ calls: [{ arguments: { q: "x" }, name: "search" }] }],
		flaky,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "error");
	const step = exchange.parts.find((p) => p.type === "tool");
	assert.ok(step?.type === "tool");
	assert.equal(step.isError, true);
	assert.match(step.text ?? "", /search call/);
	assert.match(step.text ?? "", /connection failed before any reply/);
	assert.equal(step.failureCode, "could_not_connect");
	assert.equal(
		exchange.message,
		"Couldn’t read your records: DataConnect could not be reached.",
	);
	const report = buildReport(exchange);
	assert.match(report, /Detail: could_not_connect/);
	assert.doesNotMatch(report, /search call|connection failed before any reply/);
});

test("a server error keeps its technical text in the step and copies only its code and status", async () => {
	const base = createFakeMcp({ tools: [lookupTool("query_records", { readOnlyHint: true })] });
	const flaky: McpFetch = (url, init) =>
		(JSON.parse(init.body) as { method?: string }).method === "tools/call"
			? Promise.resolve(new Response('{"error":"PRIVATE_BODY_SENTINEL"}', { status: 500 }))
			: base.fetch(url, init);
	const { harness } = harnessFor(
		[{ calls: [{ arguments: { q: "x" }, name: "query_records" }] }],
		flaky,
	);
	const exchange = await ask(harness, "q");
	const step = exchange.parts.find((p) => p.type === "tool");
	assert.ok(step?.type === "tool");
	assert.equal(step.failureCode, "server_error");
	assert.equal(step.failureStatus, 500);
	assert.match(step.text ?? "", /query_records call.*PRIVATE_BODY_SENTINEL/);
	const report = buildReport(exchange);
	assert.match(report, /Detail: server_error, HTTP 500/);
	assert.doesNotMatch(report, /PRIVATE_BODY_SENTINEL|query_records call/);
});

test("Copy report uses our provider diagnostic and never includes the provider error text", async () => {
	const providerError = "PROVIDER-SECRET-7f3c9a";
	const fake = createFakeMcp({ tools: [] });
	const { harness } = harnessFor(
		[{ error: providerError, text: ["So far"] }],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "error");
	const report = buildReport(exchange);
	assert.doesNotMatch(report, new RegExp(providerError));
	assert.equal(exchange.message, "The model provider failed while generating an answer.");
	assert.equal(
		exchange.parts[0]?.type === "text" ? exchange.parts[0].text : "",
		"So far",
	);
	assert.match(report, /Result: error - The model provider failed while generating an answer\./);
	assert.match(report, /Detail: provider_error/);
});

test("a local model diagnostic is coded and appears only in the report Detail", async () => {
	const diagnostic = "LOCAL-DIAGNOSTIC-SENTINEL";
	const fake = createFakeMcp({ tools: [] });
	const { harness } = harnessFor(
		[{ error: diagnostic, errorSource: "diagnostic" }],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	const report = buildReport(exchange);
	assert.equal(exchange.failureCode, "model_error");
	assert.equal(exchange.message, "Couldn’t read your records: something went wrong.");
	assert.equal(exchange.detail, diagnostic);
	assert.match(report, new RegExp(`Detail: model_error: ${diagnostic}`));
	assert.equal(report.split(diagnostic).length - 1, 1);
	assert.doesNotMatch(exchange.message ?? "", new RegExp(diagnostic));
});

test("a recovered tool failure does not hide the final model diagnostic", async () => {
	const fake = createFakeMcp({ tools: [] });
	const { harness } = harnessFor([
		{ calls: [{ arguments: {}, name: "unknown" }] },
		{ error: "FINAL-DIAGNOSTIC", errorSource: "diagnostic" },
	], fake.fetch);
	const report = buildReport(await ask(harness, "q"));
	assert.match(report, /Detail: unknown/);
	assert.match(report, /Detail: model_error: FINAL-DIAGNOSTIC/);
});

test("a model memory limit before the step cap gives a clear recovery instruction", async () => {
	const fake = createFakeMcp({ tools: [] });
	const model = { name: "memory", async *generate() {
		yield { type: "error" as const, source: "provider" as const, message: "secret provider prose", code: "context-length-exceeded" as const };
	} };
	const { harness } = harnessFor([], fake.fetch, { model });
	const exchange = await ask(harness, "q");
	assert.equal(exchange.message, "The conversation no longer fits in the model’s memory. Clear the thread and ask again.");
	assert.doesNotMatch(buildReport(exchange), /secret provider prose/);
});

test("one question at a time", async () => {
	const fake = createFakeMcp({ tools: [] });
	const { harness } = harnessFor([{ delayMs: 20, text: ["a"] }], fake.fetch);
	const first = harness.ask("one");
	const pending = first.next();
	await assert.rejects(() => harness.ask("two").next(), /already running/);
	await pending;
	while (!(await first.next()).done) {
		// drain
	}
});

test("Not right marks one exchange", async () => {
	const fake = createFakeMcp({ tools: [] });
	const { harness } = harnessFor([{ text: ["a"] }], fake.fetch);
	const exchange = await ask(harness, "q");
	harness.mark(exchange.id, true);
	assert.equal(harness.exchanges[0]?.marked, true);
});

// --- readTool: the host's own guarded reads ---------------------------------

const readHarness = (
	fake: ReturnType<typeof createFakeMcp>,
	extra: Partial<HarnessOptions> = {},
) =>
	createAskHarness({
		model: createScriptedModel([{ text: ["x"] }]).model,
		settings,
		transport: { fetch: fake.fetch, url: "/mcp" },
		...extra,
	});

test("readTool: runs a read-only tool, checks arguments against the schema, caps the result", async () => {
	const fake = createFakeMcp({
		call: () => ({
			content: [{ text: "y".repeat(500), type: "text" }],
			structuredContent: { ok: true },
		}),
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const harness = readHarness(fake, { limits: { maxResultChars: 100 } });
	const ok = await harness.readTool("lookup", { q: "a" });
	assert.equal(ok.status, "ok");
	if (ok.status === "ok") {
		assert.equal(ok.shownChars, 100);
		assert.equal(ok.totalChars, 500);
		assert.match(ok.text, /result shortened: 100 of 500 characters shown/);
		assert.deepEqual(ok.structured, { ok: true });
	}
	const bad = await harness.readTool("lookup", { limit: 1000 });
	assert.equal(bad.status, "error");
	assert.equal(
		fake.requests.filter((r) => r.body.method === "tools/call").length,
		1,
		"the invalid call never reached the server",
	);
});

test("readTool: only tools the server marks read-only; a destructive or unmarked tool is refused", async () => {
	const fake = createFakeMcp({
		tools: [
			lookupTool("danger", { destructiveHint: true }),
			lookupTool("unmarked"),
		],
	});
	const harness = readHarness(fake);
	assert.equal((await harness.readTool("danger", { q: "a" })).status, "error");
	assert.equal((await harness.readTool("unmarked", { q: "a" })).status, "error");
	assert.equal((await harness.readTool("missing", {})).status, "error");
	assert.equal(
		fake.requests.filter((r) => r.body.method === "tools/call").length,
		0,
	);
});

test("readTool: a refused session is reported as access ended", async () => {
	const harness = readHarness(createFakeMcp({ status: 401, tools: [] }));
	assert.deepEqual(await harness.readTool("lookup", { q: "a" }), {
		status: "access-ended",
	});
});

test("readTool: a tool's own error comes back as an error, a transport failure too", async () => {
	const failing = createFakeMcp({
		call: () => ({ content: [{ text: "Error: nope", type: "text" }], isError: true }),
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	assert.equal((await readHarness(failing).readTool("lookup", { q: "a" })).status, "error");
	const down = createFakeMcp({ status: 500, tools: [] });
	assert.equal((await readHarness(down).readTool("lookup", { q: "a" })).status, "error");
});

test("readTool: reset() discards a result that arrives late; the caller's abort does too", async () => {
	let release: (() => void) | undefined;
	const fake = createFakeMcp({
		call: () =>
			new Promise((resolve) => {
				release = () =>
					resolve({ content: [{ text: "late", type: "text" }] });
			}),
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const harness = readHarness(fake);
	const pending = harness.readTool("lookup", { q: "a" });
	await new Promise((r) => setTimeout(r, 20));
	harness.reset();
	release?.();
	assert.deepEqual(await pending, { status: "discarded" });

	const controller = new AbortController();
	const aborted = harness.readTool("lookup", { q: "a" }, controller.signal);
	await new Promise((r) => setTimeout(r, 20));
	controller.abort();
	release?.();
	assert.deepEqual(await aborted, { status: "discarded" });
});

test("the instructions say to write dates in words and never print internal ids", () => {
	assert.match(DEFAULT_SYSTEM_PROMPT, /dates the way a person says them/);
	assert.match(DEFAULT_SYSTEM_PROMPT, /Never write record ids/);
});

test("the instructions say the records are the person's own and a question about their life is answered by looking", () => {
	assert.match(DEFAULT_SYSTEM_PROMPT, /person’s own records/);
	assert.match(DEFAULT_SYSTEM_PROMPT, /answered by looking in their records first/);
	assert.match(DEFAULT_SYSTEM_PROMPT, /do not infer or disclose unneeded third-party information/i);
});

const bigLookup = () =>
	createFakeMcp({
		call: () => ({
			content: [{ text: "x".repeat(8000), type: "text" }],
			structuredContent: { hits: [{ a: 1 }, { a: 2 }, { a: 3 }] },
		}),
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});

const withMemory = (contextTokens: number, maxTokens = 6144) => () => ({
	contextTokens,
	maxTokens,
	thinking: false,
});

test("twenty questions that each look something up stay inside 16k, and nothing is told to clear the thread", async () => {
	const fake = bigLookup();
	const { harness, received } = harnessFor(
		(_input, index) =>
			index % 2 === 0
				? { calls: [{ arguments: { q: "a" }, name: "lookup" }] }
				: { text: ["Here is what I found."] },
		fake.fetch,
		{ countRecords: (s) => (s as { hits: unknown[] }).hits.length, settings: withMemory(16_384) },
	);
	for (let n = 1; n <= 20; n++) {
		const exchange = await ask(harness, `question ${n}`);
		assert.equal(exchange.status, "answered", `question ${n}`);
		assert.equal(exchange.message, undefined);
	}
	assert.equal(received.length, 40);
	for (const request of received) {
		const fixed =
			estimateTokens(DEFAULT_SYSTEM_PROMPT) +
			estimateTokens(JSON.stringify(request.tools));
		const used = request.messages
			.filter((m) => m.role !== "system")
			.reduce((sum, m) => sum + messageTokens(m), 0);
		assert.ok(fixed + used + 6144 <= 16_384, `${fixed + used} tokens`);
	}
	// What the person sees is untouched, and the model was told what it had looked up.
	assert.equal(harness.exchanges.length, 20);
	const lastRequest = received.at(-1)?.messages ?? [];
	assert.ok(
		lastRequest.some(
			(m) => m.role === "tool" && /3 records found/.test(m.content),
		),
	);
	assert.ok(
		lastRequest.some((m) => m.role === "assistant" && m.content === "Here is what I found."),
	);
});

test("a lookup whose result was set aside can be run again", async () => {
	const fake = bigLookup();
	const call = { arguments: { q: "same" }, name: "lookup" };
	const { harness, received } = harnessFor(
		[{ calls: [call] }, { calls: [call] }, { text: ["done"] }],
		fake.fetch,
		{ settings: withMemory(8_000, 6_000) },
	);
	const result = await ask(harness, "question");
	assert.equal(result.status, "answered");
	assert.match(toolMessages(received[1]?.messages ?? [])[0]?.content ?? "", /set aside/);
	assert.equal(fake.callsTo("lookup").length, 2);
});

test("large lookups in the current question are set aside before memory full, with every tool call paired", async () => {
	const fake = bigLookup();
	const contextTokens = 8_000;
	const { harness, received } = harnessFor(
		(_input, index) =>
			index < 6
				? { calls: [{ arguments: { q: `lookup ${index}` }, name: "lookup" }] }
				: { text: ["Here is the answer."] },
		fake.fetch,
		{
			countRecords: (s) => (s as { hits: unknown[] }).hits.length,
			settings: withMemory(contextTokens, 6_000),
		},
	);
	const exchange = await ask(harness, "Summarize these six lookups.");
	assert.equal(exchange.status, "answered", exchange.message ?? "");
	assert.equal(received.length, 7);

	const last = received.at(-1)?.messages ?? [];
	const calls = last.flatMap((message) =>
		message.role === "assistant"
			? (message.toolCalls ?? []).map((call) => call.id)
			: [],
	);
	const toolResults = last.filter((message) => message.role === "tool");
	const results = toolResults.map((message) => message.toolCallId);
	assert.match(
		toolResults[0]?.content ?? "",
		/lookup \{"q":"lookup 0"\}: 3 records found/,
		"the oldest lookup result was set aside first",
	);
	assert.deepEqual(results, calls, "every tool call still has exactly one result");
	const fixed =
		estimateTokens(DEFAULT_SYSTEM_PROMPT) +
		estimateTokens(JSON.stringify(received[0]?.tools ?? [])) +
		256 +
		6_000;
	assert.ok(
		fixed +
			messageTokens({ content: "Summarize these six lookups.", role: "user" }) <
			contextTokens,
		"the bare question plus fixed prompt, tool list, and reply fits",
	);
});

test("when even the set-aside conversation is too long, the oldest questions leave the model's view and the exchange says so", async () => {
	const fake = bigLookup();
	const { harness, received } = harnessFor(
		(_input, index) =>
			index % 2 === 0
				? { calls: [{ arguments: { q: "a" }, name: "lookup" }] }
				: { text: ["ok ".repeat(300)] },
		fake.fetch,
		{ settings: withMemory(4000, 1000) },
	);
	let said = 0;
	for (let n = 1; n <= 12; n++) {
		const exchange = await ask(harness, `question number ${n}`);
		assert.equal(exchange.status, "answered");
		said += exchange.droppedEarlier === true ? 1 : 0;
	}
	assert.equal(said, 1, "the thread says so once, where it first happened");
	const last = received.at(-1)?.messages ?? [];
	assert.ok(!last.some((m) => m.content === "question number 1"));
	assert.ok(last.some((m) => m.content === "question number 12"));
	assert.equal(harness.exchanges.length, 12);
});

test("one question that cannot fit by itself ends with a plain message that does not say to clear the thread", async () => {
	const fake = bigLookup();
	const { harness } = harnessFor(
		[{ calls: [{ arguments: { q: "a" }, name: "lookup" }] }, { text: ["no"] }],
		fake.fetch,
		{ settings: withMemory(1500, 1000) },
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "error");
	assert.match(exchange.message ?? "", /needs more memory than the model has/);
	assert.doesNotMatch(exchange.message ?? "", /[Cc]lear the thread/);
});

test("at the step limit, a last turn that fails for memory shows the step-limit message, not a crash", async () => {
	const fake = createFakeMcp({ tools: [lookupTool("lookup", { readOnlyHint: true })] });
	const { harness, received } = harnessFor(
		(_input, index) =>
			index < 12
				? { calls: [{ arguments: { q: "again" }, name: "lookup" }] }
				: { error: "This session is too long for the model: 33027 tokens, and it can read 32768 at most." },
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(received.length, 13);
	assert.equal(exchange.status, "step-cap");
	assert.match(exchange.message ?? "", /I ran out of steps before I could answer/);
});

test("an answer cut at the length limit goes on once by itself, in the same answer", async () => {
	const { harness, received } = harnessFor(
		[
			{ cutOff: true, text: ["The first half, "] },
			{ text: ["and the second half."] },
		],
		createFakeMcp({ tools: [] }).fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "answered");
	const texts = exchange.parts.filter((p) => p.type === "text");
	assert.equal(texts.length, 1);
	assert.equal(texts[0]?.type === "text" && texts[0].text, "The first half, and the second half.");
	assert.equal(received.length, 2);
	assert.deepEqual(received[1]?.toolNames, []);
	const second = received[1]?.messages ?? [];
	assert.equal(second.at(-2)?.content, "The first half, ");
	assert.equal(second.at(-1)?.role, "user");
	// The next question starts from the joined answer, without the instruction.
	await ask(harness, "next");
	const next = received.at(-1)?.messages ?? [];
	assert.ok(next.some((m) => m.role === "assistant" && m.content === "The first half, and the second half."));
	assert.equal(next.filter((m) => m.role === "user").length, 2);
});

test("an answer cut twice is left cut with the text so far, for the person to continue", async () => {
	const { harness, received } = harnessFor(
		[
			{ cutOff: true, text: ["One, "] },
			{ cutOff: true, text: ["two, "] },
		],
		createFakeMcp({ tools: [] }).fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(received.length, 2);
	assert.equal(exchange.status, "cut-off");
	assert.equal(exchange.message, undefined);
	assert.equal(
		exchange.parts.map((p) => (p.type === "text" ? p.text : "")).join(""),
		"One, two, ",
	);
});

test("continuation keeps streamed reasoning separate from the answer", async () => {
	const { harness } = harnessFor(
		[{ cutOff: true, text: ["first"] }, { reasoning: ["thinking"], text: [" second"] }],
		createFakeMcp({ tools: [] }).fetch,
	);
	const result = await ask(harness, "q");
	assert.deepEqual(result.parts.map((p) => `${p.type}:${"text" in p ? p.text : ""}`), ["text:first", "reasoning:thinking", "text: second"]);
});

test("a continuation memory failure keeps the answer and reports the recovery action", async () => {
	const { harness } = harnessFor(
		[{ cutOff: true, text: ["First answer"] }, { error: "limit", errorCode: "context-length-exceeded" }],
		createFakeMcp({ tools: [] }).fetch,
	);
	const result = await ask(harness, "q");
	assert.equal(result.status, "error");
	assert.match(result.message ?? "", /memory.*Clear the thread/);
	assert.equal(result.parts.filter((p) => p.type === "text").map((p) => p.text).join(""), "First answer");
});

test("a continuation provider failure keeps the answer and reports the provider error", async () => {
	const { harness } = harnessFor(
		[{ cutOff: true, text: ["First answer"] }, { error: "private provider detail" }],
		createFakeMcp({ tools: [] }).fetch,
	);
	const result = await ask(harness, "q");
	assert.equal(result.status, "error");
	assert.equal(result.failureCode, "provider_error");
	assert.doesNotMatch(result.message ?? "", /private provider detail/);
	assert.equal(result.parts.filter((p) => p.type === "text").map((p) => p.text).join(""), "First answer");
});

test("continuation trims only exact overlap of at least 20 characters and discards failed partials", async () => {
	const original = "Beginning: abcdefghijklmnopqrst";
	for (const [more, expected] of [
		[{ text: ["abcdefghijklmnopqrst and more"] }, `${original} and more`],
		[{ text: ["rst and more"] }, `${original}rst and more`],
		[{ text: ["discard me"], error: "failed" }, original],
	] as [import("./testing/scripted-model.ts").ScriptedTurn, string][]) {
		const { harness } = harnessFor([{ cutOff: true, text: [original] }, more], createFakeMcp({ tools: [] }).fetch);
		const result = await ask(harness, "q");
		assert.equal(result.parts.filter((p) => p.type === "text").map((p) => p.text).join(""), expected);
	}
});

test("an identical failed lookup can be retried once, then the third attempt is blocked", async () => {
	let calls = 0;
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
		call: () => {
			calls++;
			return {
				isError: true,
				content: [{ type: "text", text: "temporary failure" }],
			};
		},
	});
	const call = { name: "lookup", arguments: { q: "same" } };
	const { harness, received } = harnessFor(
		[
			{ calls: [call] },
			{ calls: [call] },
			{ calls: [call] },
			{ text: ["done"] },
		],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "answered");
	assert.equal(calls, 2);
	assert.equal(exchange.details.steps, 4, "the blocked third call still counts as a step");
	assert.match(
		toolMessages(received[3]?.messages ?? []).at(-1)?.content ?? "",
		/This lookup failed twice/,
	);
});

test("an identical lookup is blocked after its one retry succeeds", async () => {
	let calls = 0;
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
		call: () => {
			calls++;
			return calls === 1
				? {
						isError: true,
						content: [{ type: "text", text: "temporary failure" }],
					}
				: { content: [{ type: "text", text: "found" }] };
		},
	});
	const call = { name: "lookup", arguments: { q: "same" } };
	const { harness, received } = harnessFor(
		[
			{ calls: [call] },
			{ calls: [call] },
			{ calls: [call] },
			{ text: ["done"] },
		],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "answered");
	assert.equal(calls, 2);
	assert.equal(exchange.details.steps, 4, "the blocked third call still counts as a step");
	assert.match(
		toolMessages(received[3]?.messages ?? []).at(-1)?.content ?? "",
		/You already looked this up in this question/,
	);
});

test("the same call made again in one question is not run again; the model is told and it counts as a step", async () => {
	const fake = createFakeMcp({
		tools: [lookupTool("lookup", { readOnlyHint: true })],
	});
	const { harness, received } = harnessFor(
		[
			{ calls: [{ arguments: { limit: 5, q: "wife" }, name: "lookup" }] },
			{ calls: [{ arguments: { q: "wife", limit: 5 }, name: "lookup" }] },
			{ calls: [{ arguments: { q: "spouse" }, name: "lookup" }] },
			{ text: ["Done."] },
		],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.status, "answered");
	assert.equal(fake.callsTo("lookup").length, 2, "the repeat did not reach the server");
	assert.equal(exchange.details.steps, 4);
	const second = toolMessages(received[2]?.messages ?? []);
	assert.match(second.at(-1)?.content ?? "", /You already looked this up in this question/);
	// A new question may look the same thing up again.
	const again = createFakeMcp({ tools: [lookupTool("lookup", { readOnlyHint: true })] });
	const next = harnessFor(
		[{ calls: [{ arguments: { q: "wife" }, name: "lookup" }] }, { text: ["a"] }, { calls: [{ arguments: { q: "wife" }, name: "lookup" }] }, { text: ["b"] }],
		again.fetch,
	);
	await ask(next.harness, "one");
	await ask(next.harness, "two");
	assert.equal(again.callsTo("lookup").length, 2);
});

test("a latest question reaches the model with the instruction to list records sorted by their date, never to word-search", async () => {
	const fake = createFakeMcp({ tools: [] });
	const { harness, received } = harnessFor([{ text: ["x"] }], fake.fetch);
	await ask(harness, "what is my latest record");
	const system = received[0]?.messages.find((m) => m.role === "system")?.content ?? "";
	assert.match(system, /newest, oldest, latest, most recent or date-range/);
	assert.match(system, /never use a word search/);
	assert.match(system, /query_records sorted by that field/);
});

test("Details counts the prompt tokens worked through apart from the ones the engine reused, per step and in all", async () => {
	const fake = createFakeMcp({ tools: [lookupTool("search", { readOnlyHint: true })] });
	const { harness } = harnessFor(
		[
			{
				calls: [{ arguments: { q: "x" }, name: "search" }],
				usage: { cachedPromptTokens: 0, completionTokens: 5, promptTokens: 4_853 },
			},
			{
				text: ["Done."],
				usage: { cachedPromptTokens: 4_859, completionTokens: 5, promptTokens: 5_274 },
			},
		],
		fake.fetch,
	);
	const exchange = await ask(harness, "q");
	assert.equal(exchange.details.promptTokens, 10_127);
	assert.equal(
		promptTokensWords(exchange.details),
		"prompt tokens processed 5,268 (4,853 + 415 by step), reused 4,859",
	);
	assert.match(buildReport(exchange), /prompt tokens processed 5,268 .* reused 4,859 over all steps/);
});

test("a turn whose engine gave no cache figure is counted whole and said so", async () => {
	const fake = createFakeMcp({ tools: [] });
	const { harness } = harnessFor([{ text: ["x"], usage: { promptTokens: 20 } }], fake.fetch);
	const exchange = await ask(harness, "q");
	assert.equal(promptTokensWords(exchange.details), "20 prompt tokens (reuse not reported)");
});
