// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Exchange, ExchangePart, ToolStep } from "./exchange.ts";
import { STEP_CAP_MESSAGE } from "./exchange.ts";
import {
	isAbortError,
	McpAccessEndedError,
	type McpClient,
} from "./mcp-client.ts";
import {
	clipResult,
	parseToolArguments,
	selectReadOnlyTools,
} from "./tool-set.ts";
import { prefixKeyOf, toolsForModel } from "./tool-prompt.ts";
import type {
	HarnessLimits,
	Model,
	ModelMessage,
	ModelSettings,
	ToolCall,
	ToolSpec,
	Usage,
} from "./types.ts";

/** What the person reads when the model ends a turn without writing anything. */
export const EMPTY_ANSWER_MESSAGE = "The answer came back empty.";
const PROVIDER_ERROR_CODE = "provider_error";
const PROVIDER_ERROR_MESSAGE = "The model provider failed while generating an answer.";

/** Said to the model on the one turn after the last step, when it may not call tools. */
export const FINAL_TURN_NUDGE =
	"You have no steps left, and no tools. Answer now from what you found above. Say plainly what you could not find.";

export interface AgentRun {
	exchangeId: string;
	fallbackReadToolNames: readonly string[];
	history: readonly ModelMessage[];
	/** False once the host has reset: from then on nothing is delivered. */
	isCurrent: () => boolean;
	limits: HarnessLimits;
	mcp: McpClient;
	model: Model;
	now: () => number;
	/** Told the identity of the system prompt + tools every turn starts with. */
	onPrefix: (key: string) => void;
	question: string;
	settings: ModelSettings;
	signal: AbortSignal;
	systemPrompt: string;
}

interface TurnResult {
	calls: ToolCall[];
	failure?: { code: string; message: string };
	text: string;
}

export interface Snapshot {
	exchange: Exchange;
	/** The conversation as the model should see it next time. */
	messages: ModelMessage[];
}

/**
 * The model-proposes / harness-runs / result-returns cycle, for one question.
 * Yields a snapshot of the exchange after each change. Ends at the first
 * answer, at the step cap, on Stop, or on a failure that is not the model's to
 * fix (the server unreachable or refusing the session).
 */
export async function* runAgent(run: AgentRun): AsyncGenerator<Snapshot> {
	const { limits, signal } = run;
	const startedAt = run.now();
	const messages: ModelMessage[] = [
		...run.history,
		{ content: run.question, role: "user" },
	];
	const exchange: Exchange = {
		details: {
			completionTokens: 0,
			limits,
			modelName: run.model.name,
			promptTokens: 0,
			steps: 0,
			timeToFirstTokenMs: null,
			toolCalls: 0,
			totalMs: null,
		},
		id: run.exchangeId,
		marked: false,
		parts: [],
		question: run.question,
		status: "running",
	};
	const snapshot = (): Snapshot => ({
		exchange: {
			...exchange,
			details: { ...exchange.details },
			parts: exchange.parts.map((part) => ({ ...part })),
		},
		messages: [...messages],
	});
	const finish = (status: Exchange["status"], message?: string): Snapshot => {
		closeOpenCalls();
		exchange.status = status;
		if (message !== undefined) {
			exchange.message = message;
		}
		exchange.details.totalMs = run.now() - startedAt;
		return snapshot();
	};

	yield snapshot();
	let tools: ToolSpec[] = [];
	let toolsShown: ToolSpec[] = [];
	try {
		tools = selectReadOnlyTools(
			await run.mcp.listTools(signal),
			run.fallbackReadToolNames,
		);
		if (!run.isCurrent()) {
			return;
		}
		toolsShown = toolsForModel(tools, run.settings.toolDescriptionMode);
		run.onPrefix(prefixKeyOf(run.systemPrompt, toolsShown));

		for (let step = 1; step <= limits.maxSteps; step++) {
			exchange.details.steps = step;
			const turn = yield* takeTurn(step);
			if (!run.isCurrent()) {
				return;
			}
			if (turn.failure) {
				exchange.diagnostic = `${turn.failure.code}: ${turn.failure.message}`;
				yield finish("error", turn.failure.message);
				return;
			}
			if (signal.aborted) {
				keepPartialText(turn.text);
				yield finish("stopped");
				return;
			}
			if (turn.calls.length === 0) {
				messages.push({ content: turn.text, role: "assistant" });
				yield turn.text.trim().length > 0
					? finish("answered")
					: finish("error", EMPTY_ANSWER_MESSAGE);
				return;
			}
			messages.push({
				content: turn.text,
				role: "assistant",
				toolCalls: turn.calls,
			});
			for (const call of turn.calls) {
				const result = await execute(call, tools);
				if (!run.isCurrent()) {
					return;
				}
				if (result) {
					messages.push(result);
				}
				yield snapshot();
				if (signal.aborted) {
					yield finish("stopped");
					return;
				}
			}
		}
		// The steps are spent. Rather than hand back a list, ask once more with
		// the tools off, so what was found becomes an answer.
		const finalStart = exchange.parts.length;
		const last = yield* takeTurn(limits.maxSteps + 1, FINAL_TURN_NUDGE);
		if (!run.isCurrent()) {
			return;
		}
		if (signal.aborted) {
			keepPartialText(last.text);
			yield finish("stopped");
			return;
		}
		if (!last.failure && last.calls.length === 0 && last.text.trim()) {
			messages.push({ content: last.text, role: "assistant" });
			yield finish("answered");
			return;
		}
		exchange.parts.splice(finalStart);
		exchange.diagnostic = last.failure
			? `Final answer failed (${last.failure.code}): ${last.failure.message}`
			: last.calls.length ? "Final answer requested a tool when none were available." : "Final answer was empty.";
		yield finish("step-cap", STEP_CAP_MESSAGE);
	} catch (error) {
		if (!run.isCurrent()) {
			return;
		}
		if (signal.aborted || isAbortError(error)) {
			yield finish("stopped");
		} else if (error instanceof McpAccessEndedError) {
			yield finish("access-ended");
		} else {
			yield finish(
				"error",
				error instanceof Error ? error.message : "Something went wrong.",
			);
		}
	}

	/** One model generation. Text and proposed calls appear in the exchange as they stream. */
	async function* takeTurn(
		step: number,
		/** A last instruction the model sees for this turn only, with the tools off. */
		nudge?: string,
	): AsyncGenerator<Snapshot, TurnResult> {
		const calls: ToolCall[] = [];
		let text = "";
		let textPart: (ExchangePart & { type: "text" }) | null = null;
		const usage: Usage = {};
		const messagesForModel: ModelMessage[] = run.systemPrompt
			? [{ content: run.systemPrompt, role: "system" }, ...messages]
			: [...messages];
		if (nudge) {
			messagesForModel.push({ content: nudge, role: "user" });
		}
		try {
			const stream = run.model.generate({
				messages: messagesForModel,
				settings: run.settings,
				signal,
				tools: nudge ? [] : toolsShown,
			});
			for await (const event of abortable(stream, signal)) {
				if (!run.isCurrent()) {
					return { calls, text };
				}
				if (
					event.type !== "done" &&
					exchange.details.timeToFirstTokenMs === null
				) {
					exchange.details.timeToFirstTokenMs = run.now() - startedAt;
				}
				if (event.type === "text") {
					text += event.delta;
					if (!textPart) {
						textPart = { text: "", type: "text" };
						exchange.parts.push(textPart);
					}
					textPart.text += event.delta;
					yield snapshot();
				} else if (event.type === "tool_call") {
					const call: ToolCall = {
						arguments: event.arguments,
						id: event.id ?? `call_${step}_${calls.length + 1}`,
						name: event.name,
					};
					calls.push(call);
					exchange.parts.push(runningStep(call));
					textPart = null;
					yield snapshot();
				} else if (event.type === "error") {
					return {
						calls,
						failure: event.source === "provider"
							? { code: PROVIDER_ERROR_CODE, message: PROVIDER_ERROR_MESSAGE }
							: { code: "model_error", message: event.message },
						text,
					};
				} else {
					Object.assign(usage, event.usage);
				}
			}
		} catch (error) {
			if (signal.aborted || isAbortError(error)) {
				return { calls, text };
			}
			return {
				calls,
				failure: { code: PROVIDER_ERROR_CODE, message: PROVIDER_ERROR_MESSAGE },
				text,
			};
		}
		exchange.details.promptTokens += usage.promptTokens ?? 0;
		exchange.details.completionTokens += usage.completionTokens ?? 0;
		if (step === 1 && usage.timeToFirstTokenMs !== undefined) {
			exchange.details.timeToFirstTokenMs = usage.timeToFirstTokenMs;
		}
		return { calls, text };
	}

	async function execute(
		call: ToolCall,
		offered: readonly ToolSpec[],
	): Promise<ModelMessage | null> {
		const part = exchange.parts.find(
			(p): p is ExchangePart & { type: "tool" } =>
				p.type === "tool" && p.id === call.id,
		);
		exchange.details.toolCalls += 1;
		const began = run.now();
		const spec = offered.find((tool) => tool.name === call.name);
		let outcome: { isError: boolean; structured?: unknown; text: string };
		if (!spec) {
			outcome = {
				isError: true,
				text: `Unknown tool "${call.name}". The tools you can use are: ${offered.map((tool) => tool.name).join(", ") || "none"}.`,
			};
		} else {
			const parsed = parseToolArguments(spec, call.arguments);
			if (parsed.ok) {
				try {
					outcome = await run.mcp.callTool(spec.name, parsed.value, signal);
				} catch (error) {
					settle(part, began, {
						isError: true,
						text: "The request did not complete.",
					});
					throw error;
				}
			} else {
				outcome = { isError: true, text: parsed.error };
			}
		}
		if (!run.isCurrent()) {
			return null;
		}
		const clipped = clipResult(outcome.text, limits.maxResultChars);
		settle(part, began, { ...outcome, ...clipped });
		return {
			content: clipped.text,
			isError: outcome.isError,
			name: call.name,
			role: "tool",
			toolCallId: call.id,
		};
	}

	function settle(
		part: (ExchangePart & { type: "tool" }) | undefined,
		began: number,
		outcome: {
			isError: boolean;
			shownChars?: number;
			structured?: unknown;
			text: string;
			totalChars?: number;
		},
	) {
		if (!part) {
			return;
		}
		part.status = "done";
		part.durationMs = run.now() - began;
		part.isError = outcome.isError;
		part.text = outcome.text;
		part.structured = outcome.structured;
		part.shownChars = outcome.shownChars ?? outcome.text.length;
		part.totalChars = outcome.totalChars ?? outcome.text.length;
	}

	/** A stopped or failed run must leave no tool call without a result, or the next question's history is malformed. */
	function closeOpenCalls() {
		for (const part of exchange.parts) {
			if (part.type === "tool" && part.status === "running") {
				part.status = "done";
				part.isError = true;
				part.text = "Not run: the question stopped first.";
			}
		}
		const lastAssistant = [...messages]
			.reverse()
			.find((m) => m.role === "assistant");
		for (const call of lastAssistant?.role === "assistant"
			? (lastAssistant.toolCalls ?? [])
			: []) {
			if (
				!messages.some((m) => m.role === "tool" && m.toolCallId === call.id)
			) {
				messages.push({
					content: "Not run: the question stopped first.",
					isError: true,
					name: call.name,
					role: "tool",
					toolCallId: call.id,
				});
			}
		}
	}

	function keepPartialText(text: string) {
		if (text.length > 0) {
			messages.push({ content: text, role: "assistant" });
		}
	}
}

function runningStep(call: ToolCall): ExchangePart & { type: "tool" } {
	const step: ToolStep = {
		arguments: call.arguments,
		argumentsText:
			typeof call.arguments === "string"
				? call.arguments
				: JSON.stringify(call.arguments ?? {}),
		id: call.id,
		isError: false,
		name: call.name,
		status: "running",
	};
	return { type: "tool", ...step };
}

async function* abortable<T>(
	source: AsyncIterable<T>,
	signal: AbortSignal,
): AsyncGenerator<T> {
	const iterator = source[Symbol.asyncIterator]();
	let onAbort: () => void = () => undefined;
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () =>
			reject(
				signal.reason instanceof Error
					? signal.reason
					: new DOMException("Aborted", "AbortError"),
			);
		if (signal.aborted) {
			onAbort();
		} else {
			signal.addEventListener("abort", onAbort, { once: true });
		}
	});
	aborted.catch(() => undefined);
	try {
		while (true) {
			const next = await Promise.race([iterator.next(), aborted]);
			if (next.done) {
				return;
			}
			yield next.value;
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
		Promise.resolve(iterator.return?.()).catch(() => undefined);
	}
}
