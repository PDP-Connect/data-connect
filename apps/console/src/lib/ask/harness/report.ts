// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type Exchange, promptTokensWords } from "./exchange.ts";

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
	if (exchange.detail) {
		lines.push(`Detail: ${exchange.detail}`);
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
				`Step: ${part.name} ${part.argumentsText}`,
				`  ${part.status === "running" ? "still running" : `${part.isError ? "error" : "ok"}, ${seconds(part.durationMs ?? null)}, ${part.shownChars ?? 0} of ${part.totalChars ?? 0} characters shown`}`,
				part.text ? `  Result: ${part.text}` : "",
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
