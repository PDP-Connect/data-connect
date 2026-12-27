// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Exchange } from "../harness/exchange.ts";

export interface RecordedCall {
	readonly name: string;
	readonly args: unknown;
	readonly result: unknown;
	readonly text: string;
	readonly isError: boolean;
	readonly clipped: boolean;
}
export interface RecordedTurn {
	readonly userText: string;
	readonly calls: readonly RecordedCall[];
	readonly finalText: string;
	readonly outcome: string;
	readonly steps: number;
	readonly stepLimit: number;
}
export function recordExchange(exchange: Exchange): RecordedTurn {
	return {
		userText: exchange.question,
		calls: exchange.parts.flatMap((p) =>
			p.type === "tool" && p.status === "done"
				? [
						{
							name: p.name,
							args: p.arguments,
							result: p.structured,
							text: p.text ?? "",
							isError: p.isError,
							clipped:
								(p.totalChars ?? 0) > (p.shownChars ?? p.totalChars ?? 0),
						},
					]
				: [],
		),
		finalText: exchange.parts
			.slice(exchange.parts.findLastIndex((part) => part.type === "tool") + 1)
			.flatMap((p) => (p.type === "text" ? [p.text] : []))
			.join(""),
		outcome: exchange.status,
		steps: exchange.details.steps,
		stepLimit: exchange.details.limits.maxSteps,
	};
}
