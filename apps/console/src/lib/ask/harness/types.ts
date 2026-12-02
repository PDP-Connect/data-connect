// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Neutral shapes shared by the agent harness, the Model implementations (the
 * engine slice) and the MCP transport (the console-session slice). Nothing in
 * this folder knows what the tools are about.
 */

export type JsonObject = { [key: string]: unknown };

/** A tool as the MCP server describes it in `tools/list`. Never hand-written. */
export interface ToolSpec {
	description: string;
	inputSchema: JsonObject;
	name: string;
}

export interface ToolCall {
	/** Arguments exactly as the model proposed them (parsed JSON, or the raw text if it did not parse). */
	arguments: unknown;
	id: string;
	name: string;
}

export type ModelMessage =
	| { content: string; role: "system" | "user" }
	| { content: string; role: "assistant"; toolCalls?: ToolCall[] }
	| {
			content: string;
			isError?: boolean;
			name: string;
			role: "tool";
			/** One line standing in for `content` once the conversation is short of room (see memory.ts). */
			summary?: string;
			toolCallId: string;
	  };

export interface ModelSettings {
	/** Tokens the model can hold at once, reply included. Left out where nothing is known: then nothing is set aside. */
	contextTokens?: number;
	maxTokens?: number;
	repeatPenalty?: number;
	temperature?: number;
	/** What the model reads about each tool; "full" when unset. The harness checks calls against the full schema either way. */
	toolDescriptionMode?: "full" | "short";
	/** Thinking on or off, where the model supports it. */
	thinking: boolean;
	topK?: number;
	topP?: number;
}

export interface Usage {
	/** Prompt tokens the engine reused from its cache instead of working through; absent when it did not say. */
	cachedPromptTokens?: number;
	completionTokens?: number;
	promptTokens?: number;
	timeToFirstTokenMs?: number;
	totalMs?: number;
}

export type ModelEvent =
	| { delta: string; type: "text" }
	/** The model's own thinking, streamed before or between its words. Shown to the person, never sent back to the model. */
	| { delta: string; type: "reasoning" }
	/** `id` is optional: families whose native format has no call ids leave it out and the harness assigns one. */
	| { arguments: unknown; id?: string; name: string; type: "tool_call" }
	/** `cutOff`: the model stopped because it ran out of answer length, not because it was done. */
	| { cutOff?: boolean; type: "done"; usage: Usage }
	| { message: string; source: "diagnostic" | "provider"; type: "error"; code?: "context-length-exceeded" };

export interface GenerateInput {
	messages: readonly ModelMessage[];
	settings: ModelSettings;
	signal: AbortSignal;
	tools: readonly ToolSpec[];
}

/**
 * What the engine slice implements. One call is one model turn: it streams text,
 * may propose tool calls, and ends with `done` (or `error`). A family adapter
 * turns these neutral messages and tools into the model's native format and back.
 */
export interface Model {
	readonly name: string;
	generate(input: GenerateInput): AsyncIterable<ModelEvent>;
}

/**
 * Posts one MCP Streamable HTTP JSON-RPC message. Fetch-shaped on purpose: the
 * host decides the URL and the credentials (the console session), the harness
 * never sees either.
 */
export type McpFetch = (
	input: string,
	init: {
		body: string;
		headers: Record<string, string>;
		method: "POST" | "DELETE";
		signal: AbortSignal;
	},
) => Promise<Response>;

/** Fixed limits, shown under each answer so the person judging sees what applied. */
export interface HarnessLimits {
	/** Characters of one tool result fed back to the model. */
	maxResultChars: number;
	/** Model turns per question. */
	maxSteps: number;
	/** Time allowed for one MCP request. */
	requestTimeoutMs: number;
}

export const MAX_STEPS = 12;
export const DEFAULT_MAX_RESULT_CHARS = 6000;
export const REQUEST_TIMEOUT_MS = 20_000;
