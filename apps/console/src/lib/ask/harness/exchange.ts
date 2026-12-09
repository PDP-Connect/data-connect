// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatCount } from "@pdpp/display/plain-words";
import type { HarnessLimits } from "./types.ts";
import type { FailureCode } from "./failure-words.ts";

/** One tool call in the thread, with what came back. */
export interface ToolStep {
	arguments: unknown;
	argumentsText: string;
	durationMs?: number;
	failureCode?: FailureCode;
	failureStatus?: number;
	id: string;
	isError: boolean;
	name: string;
	/** Characters of the result the model was given (before the shortening note). */
	shownChars?: number;
	status: "done" | "not-run" | "running";
	/** Display-only payload from the server. Never sent to the model or copied into reports. */
	structured?: unknown;
	/** What the model read, including any shortening note. */
	text?: string;
	totalChars?: number;
}

export type ExchangePart =
	| { text: string; type: "text" }
	/** What the model thought, in the order it thought it. Not part of the answer, the conversation it is sent, or the counts. */
	| { text: string; type: "reasoning" }
	| ({ type: "tool" } & ToolStep);

export type ExchangeStatus =
	| "access-ended"
	| "answered"
	/** Stopped for answer length, twice: the person can ask it to go on. */
	| "cut-off"
	| "error"
	| "running"
	| "step-cap"
	| "stopped";

/** What one model turn read: all its prompt tokens, and how many of them the engine reused (null: it did not say). */
export interface PromptStep {
	cached: number | null;
	prompt: number;
}

/** Numbers under each answer, for the person judging it. */
export interface RunDetails {
	completionTokens: number;
	limits: HarnessLimits;
	modelName: string;
	/** Every model turn's prompt, in order. */
	promptSteps: PromptStep[];
	promptTokens: number;
	steps: number;
	timeToFirstTokenMs: number | null;
	toolCalls: number;
	totalMs: number | null;
}

export interface Exchange {
	details: RunDetails;
	diagnostic?: string;
	/** The oldest questions and answers no longer fit and were left out of what the model sees (the person still sees them). */
	droppedEarlier?: boolean;
	/** Technical failure text for Details; model failures also copy it under the report's Detail line. */
	detail?: string;
	failureCode?: FailureCode;
	failureStatus?: number;
	id: string;
	/** Set when the run ended without an answer: what the person should read. */
	message?: string;
	question: string;
	parts: ExchangePart[];
	/** "Not right" was pressed. */
	marked: boolean;
	status: ExchangeStatus;
}

const count = (n: number) => formatCount(n, "en-US");

/**
 * The prompt tokens line, said once for the page and the report: tokens worked
 * through, and apart from them tokens the engine reused from its cache. A turn
 * whose engine gave no cache figure is counted whole and said so.
 */
export function promptTokensWords(details: RunDetails): string {
	const steps = details.promptSteps;
	if (steps.length === 0 || steps.some((s) => s.cached === null)) {
		return `${count(details.promptTokens)} prompt tokens (reuse not reported)`;
	}
	const processed = steps.map((s) => s.prompt - (s.cached ?? 0));
	const reused = steps.reduce((sum, s) => sum + (s.cached ?? 0), 0);
	return `prompt tokens processed ${count(processed.reduce((a, b) => a + b, 0))}${steps.length > 1 ? ` (${processed.map(count).join(" + ")} by step)` : ""}, reused ${count(reused)}`;
}

/** What the thread says when the steps run out; the page adds the records found so far after it. */
export const STEP_CAP_MESSAGE = "I ran out of steps before I could answer.";
