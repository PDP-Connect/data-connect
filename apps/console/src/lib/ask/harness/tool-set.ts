// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { validateAgainstSchema } from "./json-schema.ts";
import type { DiscoveredTool } from "./mcp-client.ts";
import type { JsonObject, ToolSpec } from "./types.ts";

/**
 * Which discovered tools the model may be offered. A tool is offered only when
 * the server marks it read-only. When the server gives no read-only annotation
 * at all, the host's own list of the server's read tool names decides; with
 * neither, the tool is not offered. A tool the server marks destructive is
 * never offered.
 */
export function selectReadOnlyTools(
	discovered: readonly DiscoveredTool[],
	fallbackReadToolNames: readonly string[] = [],
): ToolSpec[] {
	const fallback = new Set(fallbackReadToolNames);
	const offered: ToolSpec[] = [];
	for (const tool of discovered) {
		const hint = tool.annotations?.readOnlyHint;
		const readOnly =
			hint === true || (hint === undefined && fallback.has(tool.name));
		if (readOnly && tool.annotations?.destructiveHint !== true) {
			offered.push({
				description: tool.description,
				inputSchema: tool.inputSchema,
				name: tool.name,
			});
		}
	}
	return offered;
}

export type ParsedArguments =
	| { ok: true; value: JsonObject }
	| { error: string; ok: false };

/** Turn what the model proposed into arguments the tool's own schema accepts, or say what is wrong. */
export function parseToolArguments(
	tool: ToolSpec,
	proposed: unknown,
): ParsedArguments {
	let value = proposed;
	if (typeof value === "string") {
		const text = value.trim();
		try {
			value = text.length === 0 ? {} : JSON.parse(text);
		} catch {
			return {
				error: `Invalid arguments for ${tool.name}: the arguments were not valid JSON.`,
				ok: false,
			};
		}
	}
	if (value === undefined || value === null) {
		value = {};
	}
	if (typeof value !== "object" || Array.isArray(value)) {
		return {
			error: `Invalid arguments for ${tool.name}: the arguments must be a JSON object.`,
			ok: false,
		};
	}
	const problems = validateAgainstSchema(value, tool.inputSchema);
	if (problems.length > 0) {
		return {
			error: `Invalid arguments for ${tool.name}: ${problems.slice(0, 8).join("; ")}.`,
			ok: false,
		};
	}
	return { ok: true, value: value as JsonObject };
}

export interface ClippedResult {
	shownChars: number;
	text: string;
	totalChars: number;
}

/** Cap one tool result at `limit` characters, saying so in the text the model reads. */
export function clipResult(text: string, limit: number): ClippedResult {
	if (text.length <= limit) {
		return { shownChars: text.length, text, totalChars: text.length };
	}
	let end = limit;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd8_00 && last <= 0xdb_ff) {
		end -= 1;
	}
	return {
		shownChars: end,
		text: `${text.slice(0, end)}\n[result shortened: ${end} of ${text.length} characters shown. Ask for less at a time, or use the tool's own paging, to see more.]`,
		totalChars: text.length,
	};
}
