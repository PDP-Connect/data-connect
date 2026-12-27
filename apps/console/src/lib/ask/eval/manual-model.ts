// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Model, ModelEvent, ModelMessage } from "../harness/types.ts";

export interface ManualModelOptions {
	baseUrl: string;
	model: string;
	apiKey?: string;
	temperature?: number;
	fetch?: typeof fetch;
}
function message(m: ModelMessage): unknown {
	if (m.role === "tool")
		return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
	if (m.role === "assistant")
		return {
			role: m.role,
			content: m.content,
			...(m.toolCalls?.length
				? {
						tool_calls: m.toolCalls.map((t) => ({
							id: t.id,
							type: "function",
							function: {
								name: t.name,
								arguments:
									typeof t.arguments === "string"
										? t.arguments
										: JSON.stringify(t.arguments),
							},
						})),
					}
				: {}),
		};
	return { role: m.role, content: m.content };
}
export function manualModel(o: ManualModelOptions): Model {
	const url = new URL(o.baseUrl.replace(/\/$/, "") + "/chat/completions");
	if (
		!["http:", "https:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new Error("Invalid evaluation endpoint");
	const request = o.fetch ?? fetch;
	return {
		name: o.model,
		async *generate(input): AsyncIterable<ModelEvent> {
			try {
				const response = await request(url, {
					method: "POST",
					redirect: "error",
					signal: input.signal,
					headers: {
						"content-type": "application/json",
						...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}),
					},
					body: JSON.stringify({
						model: o.model,
						temperature: o.temperature ?? 0,
						stream: false,
						messages: input.messages.map(message),
						tools: input.tools.map((t) => ({
							type: "function",
							function: {
								name: t.name,
								description: t.description,
								parameters: t.inputSchema,
							},
						})),
						...(input.settings.maxTokens
							? { max_tokens: input.settings.maxTokens }
							: {}),
					}),
				});
				if (!response.ok) {
					yield {
						type: "error",
						source: "provider",
						message: `Evaluation endpoint returned HTTP ${response.status}`,
					};
					return;
				}
				const v = (await response.json()) as {
					choices?: {
						message?: {
							content?: unknown;
							tool_calls?: {
								id?: string;
								function?: { name?: string; arguments?: unknown };
							}[];
						};
						finish_reason?: string;
					}[];
					usage?: { prompt_tokens?: number; completion_tokens?: number };
				};
				const choice = v.choices?.[0];
				if (!choice?.message) {
					yield {
						type: "error",
						source: "diagnostic",
						message: "Evaluation reply has no message",
					};
					return;
				}
				if (
					typeof choice.message.content === "string" &&
					choice.message.content
				)
					yield { type: "text", delta: choice.message.content };
				for (const t of choice.message.tool_calls ?? []) {
					if (typeof t.function?.name !== "string")
						throw new Error("Malformed evaluation tool call");
					let args = t.function.arguments;
					if (typeof args === "string") {
						try {
							args = JSON.parse(args);
						} catch {
							/* harness will validate malformed arguments */
						}
					}
					yield {
						type: "tool_call",
						id: t.id,
						name: t.function.name,
						arguments: args,
					};
				}
				yield {
					type: "done",
					cutOff: choice.finish_reason === "length",
					usage: {
						promptTokens: v.usage?.prompt_tokens,
						completionTokens: v.usage?.completion_tokens,
					},
				};
			} catch {
				// Do not echo the URL, key, raw exception, response body, or model-supplied reasoning.
				yield {
					type: "error",
					source: "diagnostic",
					message: "Evaluation endpoint request failed",
				};
			}
		},
	};
}
