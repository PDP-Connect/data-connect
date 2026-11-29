// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { PDPP_MCP_TOOL_NAMES } from "../../../../../../reference-implementation/vendor/mcp-server/src/server.ts";
import { createMcpClient } from "../harness/mcp-client.ts";
import { realServerTransport } from "../harness/testing/real-server.ts";
import { selectReadOnlyTools } from "../harness/tool-set.ts";
import { DATACONNECT_READ_TOOL_NAMES } from "./read-tool-names.ts";

const client = createMcpClient({
	fetch: realServerTransport(
		(async () => new Response("{}")) as unknown as typeof fetch,
	),
	url: "/mcp",
});

test("the fallback read-tool names match the server's own tool names", () => {
	assert.deepEqual(
		[...DATACONNECT_READ_TOOL_NAMES].sort(),
		[...PDPP_MCP_TOOL_NAMES].sort(),
	);
});

test("the real server marks every tool read-only, so all are offered", async () => {
	const discovered = await client.listTools(new AbortController().signal);
	assert.deepEqual(
		selectReadOnlyTools(discovered)
			.map((t) => t.name)
			.sort(),
		[...PDPP_MCP_TOOL_NAMES].sort(),
	);
});

test("the real tool list's size in the model's prompt, per tool", async () => {
	const tools = selectReadOnlyTools(
		await client.listTools(new AbortController().signal),
	);
	const rows = tools.map((tool) => ({
		chars: JSON.stringify(tool).length,
		name: tool.name,
	}));
	const total = rows.reduce((sum, row) => sum + row.chars, 0);
	console.log(
		`real tool list (name + description + input schema): ${total} characters, about ${Math.round(total / 4)} tokens at 4 characters per token`,
	);
	for (const row of rows) {
		console.log(
			`  ${row.name}: ${row.chars} characters, about ${Math.round(row.chars / 4)} tokens`,
		);
	}
	// A regression guard, not a promise: the server's own test allows 24 KiB for the whole list including output schemas.
	assert.ok(total < 24 * 1024);
});
