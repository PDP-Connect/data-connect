// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type Exchange, promptTokensWords } from "./exchange.ts";
import { resultWords, stepWords } from "../records/step-words.ts";

function failureLabel(code: string, status?: number, detail?: string): string {
	const statusText = status === undefined ? "" : `, HTTP ${status}`;
	const detailText = detail ? `: ${detail}` : "";
	return `Detail: ${code}${statusText}${detailText}`;
}

function stepStatus(
	part: Extract<Exchange["parts"][number], { type: "tool" }>,
	seconds: (ms: number | null) => string,
): string {
	if (part.status === "running") {
		return "  still running";
	}
	if (part.status === "not-run") {
		return `  ${resultWords(part)}`;
	}
	if (part.isError) {
		return `  ${failureLabel(part.failureCode ?? "unknown", part.failureStatus)}`;
	}
	return `  ok, ${seconds(part.durationMs ?? null)}, ${part.shownChars ?? 0} of ${part.totalChars ?? 0} characters shown`;
}

/**
 * Plain text for "Copy report": the question, what was shown, each step and
 * the numbers under the answer. Built only from the exchange's text, never its
 * display payloads, requests or headers, so no credential can appear in it.
 */
export function buildReport(exchange: Exchange, runsOn = "unknown"): string {
	const { details } = exchange;
	const seconds = (ms: number | null) =>
		ms === null ? "n/a" : `${(ms / 1000).toFixed(1)} s`;
	const lines: string[] = [
		`Question: ${exchange.question}`,
		`Result: ${exchange.status}${exchange.message ? ` - ${exchange.message}` : ""}`,
	];
	if (exchange.diagnostic) {
		lines.push(`Diagnostic: ${exchange.diagnostic}`);
	}
	const lastPart = exchange.parts.at(-1);
	const hasFailedStep = lastPart?.type === "tool" && lastPart.isError &&
		lastPart.failureCode !== undefined && lastPart.failureCode === exchange.failureCode &&
		lastPart.failureStatus === exchange.failureStatus;
	if (exchange.failureCode && !hasFailedStep) {
		const modelDetail =
			exchange.failureCode === "model_error" || exchange.failureCode === "provider_error"
				? exchange.detail
				: undefined;
		lines.push(failureLabel(exchange.failureCode, exchange.failureStatus, modelDetail));
	}
	if (exchange.marked) {
		lines.push("Marked: not right");
	}
	for (const part of exchange.parts) {
		if (part.type === "text") {
			lines.push("", "Answer text:", part.text);
		} else if (part.type === "reasoning") {
			lines.push("", "Reasoning:", part.text);
		} else {
			lines.push(
				"",
				`Step: ${stepWords(part)}`,
				stepStatus(part, seconds),
				part.text && !part.isError ? `  Result: ${part.text}` : "",
			);
		}
	}
	lines.push(
		"",
		`Details: ${details.steps} steps, ${details.toolCalls} tool calls, ${promptTokensWords(details)} over all steps, ${details.completionTokens} completion tokens, first word ${seconds(details.timeToFirstTokenMs)}, total ${seconds(details.totalMs)}, AI ${details.modelName}, runs on ${runsOn}`,
		`Limits: ${details.limits.maxSteps} steps, ${details.limits.maxResultChars} characters per result, ${details.limits.requestTimeoutMs / 1000} s per request`,
	);
	return lines.join("\n");
}
