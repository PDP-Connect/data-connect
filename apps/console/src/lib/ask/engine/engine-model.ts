// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type {
	GenerateInput,
	Model,
	ModelEvent,
	ModelMessage,
	Usage,
} from "../harness/types.ts";
import type {
	ChatChunk,
	ChatClient,
	ChatRequest,
	ChatRequestMessage,
	TurnStats,
} from "./engine-types.ts";
import type { ModelEntry } from "./models.ts";
import type { EngineSettings } from "./settings.ts";

export interface EngineModelOptions {
	chat: ChatClient;
	entry: ModelEntry;
	/** For tests. */
	now?: () => number;
	onTurn?: (stats: TurnStats) => void;
	/** Reads the settings at the start of each turn. */
	settings?: () => Partial<EngineSettings>;
}

const toArgumentsText = (args: unknown): string =>
	typeof args === "string" ? args : JSON.stringify(args ?? {});

export function toChatMessages(
	messages: readonly ModelMessage[],
): ChatRequestMessage[] {
	return messages.map((m): ChatRequestMessage => {
		if (m.role === "assistant") {
			return m.toolCalls?.length
				? {
						content: m.content,
						role: "assistant",
						tool_calls: m.toolCalls.map((c) => ({
							function: {
								arguments: toArgumentsText(c.arguments),
								name: c.name,
							},
							id: c.id,
							type: "function" as const,
						})),
					}
				: { content: m.content, role: "assistant" };
		}
		if (m.role === "tool") {
			return { content: m.content, role: "tool", tool_call_id: m.toolCallId };
		}
		return { content: m.content, role: m.role };
	});
}

export function buildRequest(
	entry: ModelEntry,
	input: GenerateInput,
): ChatRequest {
	const s = input.settings as GenerateInput["settings"] &
		Partial<EngineSettings>;
	const topP = s.topP ?? entry.sampling.topP;
	return {
		max_tokens: s.maxTokens ?? entry.maxTokens,
		messages: toChatMessages(input.messages),
		model: entry.engineModel,
		...(entry.thinking.switchable && !s.thinking
			? { reasoning: { effort: "none" as const } }
			: {}),
		repetition_penalty: s.repeatPenalty ?? entry.sampling.repeatPenalty,
		stream: true,
		stream_options: { include_usage: true },
		temperature: s.temperature ?? entry.sampling.temperature,
		...(input.tools.length
			? {
					tools: input.tools.map((t) => ({
						function: {
							description: t.description,
							name: t.name,
							parameters: t.inputSchema,
						},
						type: "function" as const,
					})),
				}
			: {}),
		top_k: s.topK ?? entry.sampling.topK,
		...(topP === undefined ? {} : { top_p: topP }),
	};
}

/** Arguments are JSON text. If the text does not parse, hand the text on: the harness tells the model what was wrong. */
export function parseArguments(text: string): unknown {
	if (!text.trim()) return {};
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

const ERROR_TEXT: Record<string, string> = {
	"context-length-exceeded":
		"The conversation no longer fits in the model's memory. Clear the thread and ask again.",
	"download-failed": "The model could not be downloaded.",
	"gpu-context-lost":
		"The graphics card stopped the model (the page lost its GPU). Reload the page and try again.",
	"model-not-loaded": "The model is not loaded.",
	"out-of-memory":
		"The device ran out of memory for the model. Close other tabs or use the short tool descriptions.",
	"storage-full": "There is not enough storage on this device for the model.",
	"worker-failed":
		"The model stopped unexpectedly. Reload the page and try again.",
};

export function plainEngineError(error: unknown): string {
	const code = (error as { code?: unknown })?.code;
	if (typeof code === "string" && ERROR_TEXT[code]) return ERROR_TEXT[code];
	const message = error instanceof Error ? error.message : String(error);
	return `The model failed: ${message}`;
}

const isAbort = (e: unknown) => (e as { name?: string })?.name === "AbortError";

interface PendingCall {
	args: string;
	id?: string;
	name: string;
}

export function createEngineModel(options: EngineModelOptions): Model {
	const { chat, entry } = options;
	const now = options.now ?? (() => performance.now());
	return {
		name: entry.label,
		async *generate(input): AsyncGenerator<ModelEvent> {
			const started = now();
			const merged = { ...input.settings, ...options.settings?.() };
			let stream: AsyncIterable<ChatChunk>;
			try {
				stream = await chat(
					buildRequest(entry, { ...input, settings: merged }),
					input.signal,
				);
			} catch (error) {
				if (input.signal.aborted || isAbort(error)) throw error;
				yield {
					message: plainEngineError(error),
					source: "provider",
					type: "error",
					...((error as { code?: unknown })?.code === "context-length-exceeded"
						? { code: "context-length-exceeded" as const }
						: {}),
				};
				return;
			}
			const calls = new Map<number, PendingCall>();
			let usageSeen: ChatChunk["usage"];
			let timings: ChatChunk["timings"];
			let finish: string | undefined;
			let firstTextMs: number | undefined;
			try {
				for await (const chunk of stream) {
					const choice = chunk.choices[0];
					const delta = choice?.delta;
					if (delta?.reasoning_content) {
						firstTextMs ??= now() - started;
						yield { delta: delta.reasoning_content, type: "reasoning" };
					}
					if (delta?.content) {
						firstTextMs ??= now() - started;
						yield { delta: delta.content, type: "text" };
					}
					for (const part of delta?.tool_calls ?? []) {
						const slot = calls.get(part.index ?? 0) ?? { args: "", name: "" };
						slot.id ??= part.id;
						slot.name += part.function?.name ?? "";
						slot.args += part.function?.arguments ?? "";
						calls.set(part.index ?? 0, slot);
					}
					if (choice?.finish_reason) finish = choice.finish_reason;
					usageSeen = chunk.usage ?? usageSeen;
					timings = chunk.timings ?? timings;
				}
			} catch (error) {
				if (input.signal.aborted || isAbort(error)) throw error;
				yield {
					message: plainEngineError(error),
					source: "provider",
					type: "error",
					...((error as { code?: unknown })?.code === "context-length-exceeded"
						? { code: "context-length-exceeded" as const }
						: {}),
				};
				return;
			}
			const ordered = [...calls.entries()]
				.sort(([a], [b]) => a - b)
				.map(([, c]) => c);
			for (const call of ordered) {
				if (!call.name) {
					yield {
						message: "The model started a tool call without naming a tool.",
						source: "diagnostic",
						type: "error",
					};
					return;
				}
				yield {
					arguments: parseArguments(call.args),
					...(call.id ? { id: call.id } : {}),
					name: call.name,
					type: "tool_call",
				};
			}
			if (finish === "length" && ordered.length === 0) {
				yield {
					message:
						"The answer was cut off at the token limit. Raise the limit in the model settings.",
					source: "diagnostic",
					type: "error",
				};
				return;
			}
			const usage: Usage = {
				...(usageSeen?.prompt_tokens_details?.cached_tokens === undefined
					? {}
					: {
							cachedPromptTokens: usageSeen.prompt_tokens_details.cached_tokens,
						}),
				...(usageSeen?.completion_tokens === undefined
					? {}
					: { completionTokens: usageSeen.completion_tokens }),
				...(usageSeen?.prompt_tokens === undefined
					? {}
					: { promptTokens: usageSeen.prompt_tokens }),
				timeToFirstTokenMs: Math.round(
					timings?.first_token_ms ?? firstTextMs ?? now() - started,
				),
				totalMs: Math.round(now() - started),
			};
			options.onTurn?.({
				...(usageSeen?.prompt_tokens_details?.cached_tokens === undefined
					? {}
					: {
							cachedPromptTokens: usageSeen.prompt_tokens_details.cached_tokens,
						}),
				...(timings?.decode_tokens_per_second === undefined
					? {}
					: { decodeTokensPerSecond: timings.decode_tokens_per_second }),
				...(finish ? { finishReason: finish } : {}),
				...(timings?.prompt_tokens_per_second === undefined
					? {}
					: { promptTokensPerSecond: timings.prompt_tokens_per_second }),
			});
			yield { type: "done", usage };
		},
	};
}
