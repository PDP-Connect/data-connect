// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type {
	GenerateInput,
	Model,
	ModelEvent,
	ModelMessage,
	ToolSpec,
	Usage,
} from "../types.ts";

/** One scripted model turn. */
export interface ScriptedTurn {
	/** End the turn marked as cut off at the answer length limit. */
	cutOff?: boolean;
	calls?: { arguments: unknown; id?: string; name: string }[];
	/** Wait this long before the first event. */
	delayMs?: number;
	/** After the text, wait until the run is stopped instead of finishing. */
	hang?: boolean;
	/** Report an error instead of finishing. */
	error?: string;
	errorCode?: "context-length-exceeded";
	errorSource?: "diagnostic" | "provider";
	/** The model's thinking, streamed before its text. */
	reasoning?: string[];
	text?: string[];
	usage?: Usage;
}

export type ScriptedPlan =
	| readonly ScriptedTurn[]
	| ((input: GenerateInput, turnIndex: number) => ScriptedTurn);

/** A deterministic stand-in for a real model, for tests. Remembers every request it received. */
export function createScriptedModel(plan: ScriptedPlan, name = "scripted") {
	const received: {
		messages: ModelMessage[];
		toolNames: string[];
		tools: ToolSpec[];
	}[] = [];
	const model: Model = {
		name,
		async *generate(input) {
			const index = received.length;
			received.push({
				messages: structuredClone(input.messages) as ModelMessage[],
				toolNames: input.tools.map((tool) => tool.name),
				tools: structuredClone(input.tools) as ToolSpec[],
			});
			const turn =
				typeof plan === "function"
					? plan(input, index)
					: (plan[Math.min(index, plan.length - 1)] ?? {});
			if (turn.delayMs) {
				await sleep(turn.delayMs, input.signal);
			}
			for (const delta of turn.reasoning ?? []) {
				input.signal.throwIfAborted();
				yield { delta, type: "reasoning" } satisfies ModelEvent;
			}
			for (const delta of turn.text ?? []) {
				input.signal.throwIfAborted();
				yield { delta, type: "text" } satisfies ModelEvent;
			}
			if (turn.hang) {
				await new Promise<void>((_, reject) => {
					input.signal.addEventListener(
						"abort",
						() => reject(new DOMException("Aborted", "AbortError")),
						{ once: true },
					);
				});
			}
			if (turn.error) {
				yield {
					...(turn.errorCode ? { code: turn.errorCode } : {}),
					message: turn.error,
					source: turn.errorSource ?? "provider",
					type: "error",
				} satisfies ModelEvent;
				return;
			}
			for (const call of turn.calls ?? []) {
				yield { ...call, type: "tool_call" } satisfies ModelEvent;
			}
			yield {
				...(turn.cutOff ? { cutOff: true } : {}),
				type: "done",
				usage: turn.usage ?? { completionTokens: 5, promptTokens: 20 },
			} satisfies ModelEvent;
		},
	};
	return { model, received };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(new DOMException("Aborted", "AbortError"));
			},
			{ once: true },
		);
	});
}
