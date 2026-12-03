// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { McpFetch } from "../types.ts";

export interface FakeTool {
	annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean };
	description: string;
	inputSchema: Record<string, unknown>;
	name: string;
}

export interface FakeToolResult {
	content?: { text: string; type: "text" }[];
	isError?: boolean;
	structuredContent?: unknown;
}

export interface FakeMcpOptions {
	/** Produces the result of `tools/call`. May wait; may ignore the abort signal on purpose. */
	call?: (
		name: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
	) => FakeToolResult | Promise<FakeToolResult>;
	/** Answer every request with this HTTP status instead (for example 401). */
	status?: number;
	tools: FakeTool[];
}

/**
 * A tiny MCP server behind a fetch-shaped transport, for tests that need a
 * second, different server or full control of results and timing. The real
 * server is exercised by `realServerTransport`.
 */
export function createFakeMcp(options: FakeMcpOptions) {
	const state = {
		options,
		requests: [] as {
			body: Record<string, unknown>;
			headers: Record<string, string>;
		}[],
	};
	const fetch: McpFetch = async (_url, init) => {
		const body = JSON.parse(init.body) as Record<string, unknown>;
		state.requests.push({ body, headers: init.headers });
		if (state.options.status) {
			return new Response("no", { status: state.options.status });
		}
		const id = body.id;
		const reply = (result: unknown) =>
			new Response(JSON.stringify({ id, jsonrpc: "2.0", result }), {
				headers: { "content-type": "application/json" },
			});
		switch (body.method) {
			case "initialize":
				return reply({
					capabilities: { tools: {} },
					protocolVersion: "2025-06-18",
					serverInfo: { name: "fake", version: "0" },
				});
			case "notifications/initialized":
				return new Response(null, { status: 202 });
			case "tools/list":
				return reply({ tools: state.options.tools });
			case "tools/call": {
				const params = body.params as {
					arguments: Record<string, unknown>;
					name: string;
				};
				const result = (await state.options.call?.(
					params.name,
					params.arguments,
					init.signal,
				)) ?? { content: [{ text: "ok", type: "text" }] };
				return reply(result);
			}
			default:
				return new Response(
					JSON.stringify({
						error: { code: -32_601, message: "Method not found" },
						id,
						jsonrpc: "2.0",
					}),
					{
						headers: { "content-type": "application/json" },
					},
				);
		}
	};
	return {
		callsTo: (name: string) =>
			state.requests.filter(
				(r) =>
					r.body.method === "tools/call" &&
					(r.body.params as { name: string }).name === name,
			),
		fetch,
		requests: state.requests,
		setTools(tools: FakeTool[]) {
			state.options.tools = tools;
		},
	};
}
