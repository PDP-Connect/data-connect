// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The slice of the engine's OpenAI-shaped chat API that Ask uses, written out
 * so the adapter and its tests do not import the engine.
 */

export interface ChatToolCallDelta {
	function?: { arguments?: string; name?: string };
	id?: string;
	index?: number;
}

export interface ChatChunk {
	choices: {
		delta?: {
			content?: string | null;
			reasoning_content?: string | null;
			tool_calls?: ChatToolCallDelta[];
		};
		finish_reason?: string | null;
	}[];
	timings?: {
		decode_tokens_per_second?: number;
		first_token_ms?: number;
		prompt_tokens_per_second?: number;
	};
	usage?: {
		completion_tokens?: number;
		prompt_tokens?: number;
		prompt_tokens_details?: { cached_tokens?: number };
	};
}

export type ChatRequestMessage =
	| { content: string; role: "system" | "user" }
	| {
			content: string;
			role: "assistant";
			tool_calls?: {
				function: { arguments: string; name: string };
				id: string;
				type: "function";
			}[];
	  }
	| { content: string; role: "tool"; tool_call_id: string };

export interface ChatRequest {
	max_tokens: number;
	messages: ChatRequestMessage[];
	min_p: number;
	model: string;
	reasoning_effort?: "none";
	repetition_penalty: number;
	stream: true;
	stream_options: { include_usage: true };
	temperature: number;
	tools?: {
		function: { description: string; name: string; parameters: unknown };
		type: "function";
	}[];
	top_k: number;
	top_p: number;
}

export type ChatClient = (
	request: ChatRequest,
	signal: AbortSignal,
) => Promise<AsyncIterable<ChatChunk>>;

/** What the engine reported for one turn, for the settings screen and for measuring. */
export interface TurnStats {
	cachedPromptTokens?: number;
	decodeTokensPerSecond?: number;
	finishReason?: string;
	promptTokensPerSecond?: number;
}
