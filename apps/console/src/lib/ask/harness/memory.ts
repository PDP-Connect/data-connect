// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ModelMessage, ToolCall } from "./types.ts";

/**
 * What the model is shown when the conversation would not fit in its memory.
 * Nothing here knows the model: the caller says how many tokens are free.
 * Old lookup results go first, because the answer that used them is already in
 * the conversation; then the oldest questions with their answers. The person
 * keeps seeing all of it.
 */

/** Said when one question, with nothing before it, still does not fit. */
export const MEMORY_FULL_MESSAGE =
	"This question needs more memory than the model has. Ask a narrower question, or choose a longer conversation memory in the model settings.";

// English text runs near 4 characters a token and JSON nearer 3: count the larger.
const CHARS_PER_TOKEN = 3;
const TOKENS_PER_MESSAGE = 8;

export function estimateTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function messageTokens(message: ModelMessage): number {
	let tokens = TOKENS_PER_MESSAGE + estimateTokens(message.content);
	if (message.role === "assistant") {
		for (const call of message.toolCalls ?? []) {
			tokens += estimateTokens(
				`${call.name}${JSON.stringify(call.arguments ?? {})}`,
			);
		}
	}
	return tokens;
}

/** The line that stands in for a lookup's result once it is set aside. */
export function lookupSummary(
	call: ToolCall,
	outcome: { isError: boolean; recordCount?: number },
): string {
	const args = JSON.stringify(call.arguments ?? {});
	const asked = `${call.name} ${args.length > 120 ? `${args.slice(0, 120)}…` : args}`;
	const found = outcome.isError
		? "it returned an error"
		: outcome.recordCount === undefined
			? "result"
			: `${outcome.recordCount} ${outcome.recordCount === 1 ? "record" : "records"} found`;
	return `[Looked up with ${asked}: ${found}. The full result was set aside to make room; look again if you need it.]`;
}

export interface Fit {
	/** Whole questions and answers were left out. */
	dropped: boolean;
	/** Within `room`. False only when the current question alone is too big. */
	fits: boolean;
	messages: ModelMessage[];
}

/**
 * `messages` is the conversation, ending with the current question and what
 * has happened in it so far. `room` is the tokens it may use.
 */
export function fitToMemory(
	messages: readonly ModelMessage[],
	room: number,
): Fit {
	const work = [...messages];
	let total = work.reduce((sum, m) => sum + messageTokens(m), 0);
	const lastUser = work.findLastIndex((m) => m.role === "user");
	const lastAssistant = work.findLastIndex((m) => m.role === "assistant");

	const setAside = (from: number, until: number) => {
		for (let i = from; i < until && total > room; i++) {
			const m = work[i];
			if (
				m?.role === "tool" &&
				m.summary !== undefined &&
				m.content !== m.summary
			) {
				const shorter = { ...m, content: m.summary };
				total += messageTokens(shorter) - messageTokens(m);
				work[i] = shorter;
			}
		}
	};
	// Earlier questions first, oldest first; then this question's own older lookups.
	setAside(0, lastUser);
	setAside(lastUser + 1, lastAssistant);

	let dropped = false;
	while (total > room) {
		const next = work.findIndex((m, i) => i > 0 && m.role === "user");
		if (next === -1 || next >= work.findLastIndex((m) => m.role === "user")) {
			break;
		}
		for (const gone of work.splice(0, next)) {
			total -= messageTokens(gone);
		}
		dropped = true;
	}
	return { dropped, fits: total <= room, messages: work };
}
