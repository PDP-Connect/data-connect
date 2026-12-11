// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import {
	createMcpClient,
	McpAccessEndedError,
	McpProtocolError,
	McpTransportError,
} from "./mcp-client.ts";
import type { McpFetch } from "./types.ts";

const signal = () => new AbortController().signal;

function transport(
	handler: (body: Record<string, unknown>) => Response | Promise<Response>,
): McpFetch {
	return (_url, init) =>
		Promise.resolve(handler(JSON.parse(init.body) as Record<string, unknown>));
}
const sse = (id: unknown, result: unknown) =>
	new Response(
		`event: message\ndata: ${JSON.stringify({ id, jsonrpc: "2.0", result })}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);

test("reads replies sent as an event stream", async () => {
	const client = createMcpClient({
		fetch: transport((body) =>
			body.method === "notifications/initialized"
				? new Response(null, { status: 202 })
				: sse(
						body.id,
						body.method === "tools/list" ? { tools: [{ name: "a" }] } : {},
					),
		),
		url: "/mcp",
	});
	const tools = await client.listTools(signal());
	assert.deepEqual(
		tools.map((t) => t.name),
		["a"],
	);
});

test("follows tool list pages", async () => {
	const pages: Record<string, unknown> = {
		"": { nextCursor: "p2", tools: [{ name: "a" }] },
		p2: { tools: [{ name: "b" }] },
	};
	const client = createMcpClient({
		fetch: transport((body) => {
			if (body.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			const cursor = ((body.params as { cursor?: string } | undefined)
				?.cursor ?? "") as string;
			return Response.json({
				id: body.id,
				jsonrpc: "2.0",
				result: body.method === "tools/list" ? pages[cursor] : {},
			});
		}),
		url: "/mcp",
	});
	assert.deepEqual(
		(await client.listTools(signal())).map((t) => t.name),
		["a", "b"],
	);
});

test("401 and 403 mean the session ended", async () => {
	for (const status of [401, 403]) {
		const client = createMcpClient({
			fetch: transport(() => new Response("no", { status })),
			url: "/mcp",
		});
		await assert.rejects(() => client.listTools(signal()), McpAccessEndedError);
	}
});

test("other HTTP failures and network errors are transport errors", async () => {
	const bad = createMcpClient({
		fetch: transport(() => new Response("oops", { status: 502 })),
		url: "/mcp",
	});
	await assert.rejects(
		() => bad.listTools(signal()),
		(error) =>
			error instanceof McpTransportError &&
			error.failureCode === "server_error" &&
			error.status === 502,
	);
	const down = createMcpClient({
		fetch: () => Promise.reject(new TypeError("offline")),
		url: "/mcp",
	});
	await assert.rejects(
		() => down.listTools(signal()),
		(error) =>
			error instanceof McpTransportError &&
			error.failureCode === "could_not_connect",
	);
});

test("a request that takes too long is a transport error that says so", async () => {
	const slow: McpFetch = (_url, init) =>
		new Promise((_, reject) =>
			init.signal.addEventListener("abort", () =>
				reject(new DOMException("t", "TimeoutError")),
			),
		);
	const client = createMcpClient({
		fetch: slow,
		requestTimeoutMs: 10,
		url: "/mcp",
	});
	await assert.rejects(
		() => client.listTools(signal()),
		(error) =>
			error instanceof McpTransportError &&
			error.failureCode === "timed_out" &&
			/took too long/.test(error.message),
	);
});

test("a JSON-RPC error from tools/call becomes an error result the model can read", async () => {
	const client = createMcpClient({
		fetch: transport((body) =>
			body.method === "tools/call"
				? Response.json({
						error: { code: -32_602, message: "Invalid params" },
						id: body.id,
						jsonrpc: "2.0",
					})
				: body.method === "notifications/initialized"
					? new Response(null, { status: 202 })
					: Response.json({ id: body.id, jsonrpc: "2.0", result: {} }),
		),
		url: "/mcp",
	});
	const outcome = await client.callTool("t", {}, signal());
	assert.deepEqual(outcome, { isError: true, text: "Error: Invalid params" });
});

test("a JSON-RPC error from tools/list is a protocol error", async () => {
	const client = createMcpClient({
		fetch: transport((body) =>
			body.method === "notifications/initialized"
				? new Response(null, { status: 202 })
				: body.method === "tools/list"
					? Response.json({
							error: { code: -1, message: "nope" },
							id: body.id,
							jsonrpc: "2.0",
						})
					: Response.json({ id: body.id, jsonrpc: "2.0", result: {} }),
		),
		url: "/mcp",
	});
	await assert.rejects(() => client.listTools(signal()), McpProtocolError);
});

test("results keep text blocks for the model and structured data for display", async () => {
	const client = createMcpClient({
		fetch: transport((body) =>
			body.method === "tools/call"
				? Response.json({
						id: body.id,
						jsonrpc: "2.0",
						result: {
							content: [
								{ text: "line 1", type: "text" },
								{ data: "AAAA", mimeType: "image/png", type: "image" },
							],
							structuredContent: { n: 1 },
						},
					})
				: body.method === "notifications/initialized"
					? new Response(null, { status: 202 })
					: Response.json({ id: body.id, jsonrpc: "2.0", result: {} }),
		),
		url: "/mcp",
	});
	const outcome = await client.callTool("t", {}, signal());
	assert.equal(outcome.text, "line 1\n[image content not shown]");
	assert.deepEqual(outcome.structured, { n: 1 });
	assert.equal(outcome.isError, false);
});

test("the caller's abort ends the request with an AbortError", async () => {
	const controller = new AbortController();
	const hang: McpFetch = (_url, init) =>
		new Promise((_, reject) =>
			init.signal.addEventListener("abort", () =>
				reject(new DOMException("a", "AbortError")),
			),
		);
	const client = createMcpClient({ fetch: hang, url: "/mcp" });
	const pending = client.listTools(controller.signal);
	controller.abort();
	await assert.rejects(pending, (e: Error) => e.name === "AbortError");
});

test("a request that gets no reply says which call, that the connection failed before any reply, and how long it took", async () => {
	const down: McpFetch = () => Promise.reject(new TypeError("Failed to fetch"));
	const client = createMcpClient({ fetch: down, url: "/mcp" });
	await assert.rejects(
		() => client.listTools(signal()),
		(e: Error) =>
			e instanceof McpTransportError &&
			/initialize/.test(e.message) &&
			/connection failed before any reply/.test(e.message) &&
			/\d+(\.\d)? s/.test(e.message),
	);
});

test("a tool call that gets no reply names the tool", async () => {
	const client = createMcpClient({
		fetch: (_url, init) =>
			(JSON.parse(init.body) as { method?: string }).method === "tools/call"
				? Promise.reject(new TypeError("Failed to fetch"))
				: Promise.resolve(
						(JSON.parse(init.body) as { method?: string }).method ===
							"notifications/initialized"
							? new Response(null, { status: 202 })
							: Response.json({
									id: (JSON.parse(init.body) as { id: number }).id,
									jsonrpc: "2.0",
									result: {},
								}),
					),
		url: "/mcp",
	});
	await assert.rejects(
		() => client.callTool("search", {}, signal()),
		/search.*connection failed before any reply/,
	);
});

test("an HTTP error says the status and what the server wrote, shortened", async () => {
	const client = createMcpClient({
		fetch: transport(() => new Response(`Bad gateway ${"x".repeat(500)}`, { status: 502 })),
		url: "/mcp",
	});
	await assert.rejects(
		() => client.listTools(signal()),
		(e: Error) =>
			/502/.test(e.message) &&
			/Bad gateway/.test(e.message) &&
			e.message.length < 400,
	);
});

test("a request that took too long says so, with the call and the seconds", async () => {
	const slow: McpFetch = (_url, init) =>
		new Promise((_, reject) =>
			init.signal.addEventListener("abort", () =>
				reject(new DOMException("t", "TimeoutError")),
			),
		);
	const client = createMcpClient({ fetch: slow, requestTimeoutMs: 10, url: "/mcp" });
	await assert.rejects(
		() => client.listTools(signal()),
		/took too long.*initialize.*\d+(\.\d)? s/,
	);
});
