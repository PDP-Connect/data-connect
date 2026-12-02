// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ChatModelAdapter, ChatModelRunResult } from "@assistant-ui/react";
import type { Exchange } from "../../lib/ask/harness/exchange.ts";
import type { AskHarness } from "../../lib/ask/harness/harness.ts";

type Content = NonNullable<ChatModelRunResult["content"]>;

/**
 * Lets assistant-ui's local runtime drive the harness. One send is one
 * question. AssistantMessage subscribes to the exchange for live updates.
 * Give the runtime its ID at the start and the completed content at the end.
 */
export function createAskChatAdapter(harness: AskHarness): ChatModelAdapter {
	return {
		async *run({ messages, abortSignal }) {
			const question = lastUserText(messages);
			if (!question) {
				return;
			}
			let sentId = false;
			for await (const exchange of harness.ask(question, abortSignal)) {
				if (sentId && exchange.status === "running") continue;
				sentId = true;
				yield {
					content: toContent(exchange),
					metadata: { custom: { exchangeId: exchange.id } },
				};
			}
		},
	};
}

function lastUserText(
	messages: readonly { content: readonly unknown[]; role: string }[],
): string {
	const last = [...messages].reverse().find((m) => m.role === "user");
	return (last?.content ?? [])
		.map((part) =>
			(part as { text?: string; type: string }).type === "text"
				? ((part as { text: string }).text ?? "")
				: "",
		)
		.join("\n")
		.trim();
}

export function toContent(exchange: Exchange): Content {
	return exchange.parts.map((part) =>
		part.type === "text" || part.type === "reasoning"
			? { text: part.text, type: part.type }
			: {
					args: toArgs(part.arguments),
					argsText: part.argumentsText,
					isError: part.isError,
					...(part.status === "running" ? {} : { result: part.text ?? "" }),
					toolCallId: part.id,
					toolName: part.name,
					type: "tool-call" as const,
				},
	) as Content;
}

function toArgs(value: unknown): Record<string, never> {
	return (
		value && typeof value === "object" && !Array.isArray(value) ? value : {}
	) as Record<string, never>;
}
