// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { HarnessLimits } from "./types.ts";

/** One tool call in the thread, with what came back. */
export interface ToolStep {
	arguments: unknown;
	argumentsText: string;
	durationMs?: number;
	id: string;
	isError: boolean;
	name: string;
	/** Characters of the result the model was given (before the shortening note). */
	shownChars?: number;
	status: "done" | "running";
	/** Display-only payload from the server. Never sent to the model or copied into reports. */
	structured?: unknown;
	/** What the model read, including any shortening note. */
	text?: string;
	totalChars?: number;
}

export type ExchangePart =
	| { text: string; type: "text" }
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

/** Numbers under each answer, for the person judging it. */
export interface RunDetails {
	completionTokens: number;
	limits: HarnessLimits;
	modelName: string;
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
	id: string;
	/** Set when the run ended without an answer: what the person should read. */
	message?: string;
	question: string;
	parts: ExchangePart[];
	/** "Not right" was pressed. */
	marked: boolean;
	status: ExchangeStatus;
}

/** What the thread says when the steps run out; the page adds the records found so far after it. */
export const STEP_CAP_MESSAGE = "I ran out of steps before I could answer.";
