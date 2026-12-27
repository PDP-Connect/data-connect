// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { manualModel } from "./manual-model.ts";

const input = {
	messages: [{ role: "user" as const, content: "invented fixture" }],
	settings: { thinking: false },
	signal: new AbortController().signal,
	tools: [
		{
			name: "search",
			description: "read only",
			inputSchema: { type: "object" },
		},
	],
};
test("manual model adapter sends tool schema, parses tool calls and does not expose reasoning", async () => {
	const model = manualModel({
		baseUrl: "http://fixture.invalid/v1",
		model: "fixture",
		apiKey: "fixture-secret",
		fetch: async (url, init) => {
			assert.equal(String(url), "http://fixture.invalid/v1/chat/completions");
			assert.equal(
				new Headers(init?.headers).get("authorization"),
				"Bearer fixture-secret",
			);
			const payload = JSON.parse(String(init?.body));
			assert.equal(payload.tools[0].function.name, "search");
			return Response.json({
				choices: [
					{
						message: {
							content: "",
							reasoning_content: "not an answer",
							tool_calls: [
								{
									id: "call",
									function: { name: "search", arguments: '{"q":"filters"}' },
								},
							],
						},
						finish_reason: "tool_calls",
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 3 },
			});
		},
	});
	const events = [];
	for await (const e of model.generate(input)) events.push(e);
	assert.deepEqual(events[0], {
		type: "tool_call",
		id: "call",
		name: "search",
		arguments: { q: "filters" },
	});
	assert.equal(events.at(-1)?.type, "done");
	assert.ok(
		!JSON.stringify(events).includes("fixture-secret") &&
			!JSON.stringify(events).includes("not an answer"),
	);
});
test("local HTTP endpoint exercises manual model request", async (t) => {
	const server = createServer((req, res) => {
		assert.equal(req.url, "/v1/chat/completions");
		req.resume();
		req.on("end", () => {
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					choices: [
						{ message: { content: "Fixture answer" }, finish_reason: "stop" },
					],
				}),
			);
		});
	});
	t.after(() => server.close());
	await new Promise<void>((ok, fail) => {
		server.once("error", fail);
		server.listen(0, "127.0.0.1", ok);
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = manualModel({
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		model: "fixture",
	});
	const events = [];
	for await (const e of model.generate(input)) events.push(e);
	assert.equal(events[0]?.type, "text");
});
