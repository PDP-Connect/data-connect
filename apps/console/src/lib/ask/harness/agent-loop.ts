// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Exchange, ExchangePart, ToolStep } from "./exchange.ts";
import { STEP_CAP_MESSAGE } from "./exchange.ts";
import { DOWNLOAD_DECLINED_MESSAGE } from "../engine/model-gate.ts";
import { failureSentence, type FailureCode } from "./failure-words.ts";
import {
	isAbortError,
	McpAccessEndedError,
	type McpClient,
	McpTransportError,
} from "./mcp-client.ts";
import {
	clipResult,
	parseToolArguments,
	selectReadOnlyTools,
} from "./tool-set.ts";
import {
	estimateTokens,
	fitToMemory,
	lookupSummary,
	MEMORY_FULL_MESSAGE,
	messageTokens,
} from "./memory.ts";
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

/** Said to the model when its answer was cut at the length limit; for that turn only. */
export const CONTINUE_NUDGE = "Go on from exactly where you stopped.";

/** What the model gets back instead of running the same call twice in one question. */
export const REPEATED_CALL_REPLY =
	"You already looked this up in this question; the result is above. Use it, or look for something different.";
const REPEATED_FAILURE_REPLY = "This lookup failed twice; try something different.";

/** JSON with object keys in order, so the same arguments written in a different order are the same. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(canonicalJson).join(",")}]`;
	}
	if (value && typeof value === "object") {
		return `{${Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** Tokens kept free for the chat template around the messages. */
const TEMPLATE_TOKENS = 256;

export interface AgentRun {
	/** How many records a tool's own result holds, for the line that replaces a set-aside result; the caller knows the result shapes. */
	countRecords?: (structured: unknown) => number;
	/** The thread has already said that the oldest messages left the model's view; it says so once. */
	droppedBefore: boolean;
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
	cutOff?: boolean;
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
			promptSteps: [],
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
	const finish = (
		status: Exchange["status"],
		message?: string,
		detail?: string,
		failureCode?: FailureCode,
		failureStatus?: number,
	): Snapshot => {
		closeOpenCalls();
		exchange.status = status;
		if (message !== undefined) {
			exchange.message = message;
		}
		if (detail !== undefined) {
			exchange.detail = detail;
		}
		if (failureCode !== undefined) {
			exchange.failureCode = failureCode;
		}
		if (failureStatus !== undefined) {
			exchange.failureStatus = failureStatus;
		}
		exchange.details.totalMs = run.now() - startedAt;
		return snapshot();
	};

	function finishFailure(failure: NonNullable<TurnResult["failure"]>): Snapshot {
		if (failure.message === DOWNLOAD_DECLINED_MESSAGE) {
			return finish("error", failure.message);
		}
		if (failure.code === "context-length-exceeded") {
			return finish("error", "The conversation no longer fits in the model's memory. Clear the thread and ask again.");
		}
		if (failure.code === PROVIDER_ERROR_CODE) {
			return finish("error", PROVIDER_ERROR_MESSAGE, undefined, "provider_error");
		}
		return finish("error", failureSentence("unknown"), failure.message, "model_error");
	}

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
		const fixedTokens =
			estimateTokens(run.systemPrompt) +
			estimateTokens(JSON.stringify(toolsShown)) +
			TEMPLATE_TOKENS;
		/** Makes room for the next turn: `extra` tokens more than the messages. False if this question alone does not fit. */
		const makeRoom = (extra: number): boolean => {
			const context = run.settings.contextTokens;
			if (context === undefined) {
				return true;
			}
			const room =
				context - (run.settings.maxTokens ?? 0) - fixedTokens - extra;
			const fit = fitToMemory(messages, room);
			messages.splice(0, messages.length, ...fit.messages);
			if (fit.dropped && !run.droppedBefore) {
				exchange.droppedEarlier = true;
			}
			return fit.fits;
		};

		for (let step = 1; step <= limits.maxSteps; step++) {
			exchange.details.steps = step;
			if (!makeRoom(0)) {
				yield finish("error", MEMORY_FULL_MESSAGE);
				return;
			}
			const turn = yield* takeTurn(step);
			if (!run.isCurrent()) {
				return;
			}
			if (turn.failure) {
				yield finishFailure(turn.failure);
				return;
			}
			if (signal.aborted) {
				keepPartialText(turn.text);
				yield finish("stopped");
				return;
			}
			if (turn.calls.length === 0) {
				let text = turn.text;
				let cutOff = turn.cutOff === true;
				if (
					cutOff &&
					text.trim().length > 0 &&
					makeRoom(estimateTokens(text))
				) {
					// Cut at the length limit: go on once, in the same answer.
					const continuationStart = exchange.parts.length;
					const more = yield* takeTurn(step, { partial: text });
					if (!run.isCurrent()) {
						return;
					}
					if (signal.aborted) {
						messages.push({ content: text + more.text, role: "assistant" });
						yield finish("stopped");
						return;
					}
					if (more.failure) {
						exchange.parts.splice(continuationStart);
						messages.push({ content: text, role: "assistant" });
						yield finishFailure(more.failure);
						return;
					}
					if (!more.failure && more.calls.length === 0) {
						let overlap = Math.min(text.length, more.text.length);
						while (overlap >= 20 && !more.text.startsWith(text.slice(-overlap))) {
							overlap--;
						}
						let remove = overlap >= 20 ? overlap : 0;
						for (const part of exchange.parts.slice(continuationStart)) {
							if (part.type === "text" && remove > 0) {
								const count = Math.min(remove, part.text.length);
								part.text = part.text.slice(count);
								remove -= count;
							}
						}
						const continuation = more.text.slice(overlap >= 20 ? overlap : 0);
						const previous = exchange.parts[continuationStart - 1];
						const first = exchange.parts[continuationStart];
						if (previous?.type === "text" && first?.type === "text") {
							previous.text += first.text;
							exchange.parts.splice(continuationStart, 1);
						}
						text += continuation;
						cutOff = more.cutOff === true;
					} else {
						exchange.parts.splice(continuationStart);
					}
				}
				messages.push({ content: text, role: "assistant" });
				yield text.trim().length === 0
					? finish("error", EMPTY_ANSWER_MESSAGE)
					: finish(cutOff ? "cut-off" : "answered");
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
		const nudgeTokens = messageTokens({
			content: FINAL_TURN_NUDGE,
			role: "user",
		});
		const last = makeRoom(nudgeTokens)
			? yield* takeTurn(limits.maxSteps + 1, { nudge: FINAL_TURN_NUDGE })
			: ({
					calls: [],
					failure: { code: "model_error", message: MEMORY_FULL_MESSAGE },
					text: "",
				} satisfies TurnResult);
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
		if (last.failure?.code === PROVIDER_ERROR_CODE) {
			exchange.diagnostic = `Final answer failed (${last.failure.code}): ${last.failure.message}`;
		} else if (last.failure) {
			exchange.failureCode = "model_error";
			exchange.detail = last.failure.message;
		} else {
			exchange.diagnostic = last.calls.length
				? "Final answer requested a tool when none were available."
				: "Final answer was empty.";
		}
		yield finish("step-cap", STEP_CAP_MESSAGE);
	} catch (error) {
		if (!run.isCurrent()) {
			return;
		}
		if (signal.aborted || isAbortError(error)) {
			yield finish("stopped");
		} else if (error instanceof McpAccessEndedError) {
			const stepHasDetail = exchange.parts.some(
				(part) => part.type === "tool" && part.isError,
			);
			yield finish(
				"access-ended",
				failureSentence(error.failureCode),
				stepHasDetail ? undefined : error.message,
				error.failureCode,
				error.status,
			);
		} else if (error instanceof McpTransportError) {
			const stepHasDetail = exchange.parts.some(
				(part) => part.type === "tool" && part.isError,
			);
			yield finish(
				"error",
				failureSentence(error.failureCode),
				stepHasDetail ? undefined : error.message,
				error.failureCode,
				error.status,
			);
		} else {
			const detail = error instanceof Error ? error.message : "Something went wrong.";
			yield finish(
				"error",
				failureSentence("unknown"),
				detail,
				"unknown",
			);
		}
	}

	/** One model generation. Text and proposed calls appear in the exchange as they stream. */
	async function* takeTurn(
		step: number,
		/** For one turn with the tools off: a last instruction the model sees, or the answer it is going on with. */
		special?: { nudge?: string; partial?: string },
	): AsyncGenerator<Snapshot, TurnResult> {
		const nudge =
			special?.partial === undefined ? special?.nudge : CONTINUE_NUDGE;
		const calls: ToolCall[] = [];
		let text = "";
		let cutOff = false;
		/** The part now being written: a run of reasoning or of words, closed when the other kind or a tool call comes. */
		let open: { text: string; type: "reasoning" | "text" } | null = null;
		const usage: Usage = {};
		const messagesForModel: ModelMessage[] = run.systemPrompt
			? [{ content: run.systemPrompt, role: "system" }, ...messages]
			: [...messages];
		if (special?.partial !== undefined) {
			messagesForModel.push({ content: special.partial, role: "assistant" });
		}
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
				if (event.type === "text" || event.type === "reasoning") {
					if (event.delta && exchange.details.timeToFirstTokenMs === null) {
						exchange.details.timeToFirstTokenMs = run.now() - startedAt;
					}
					if (event.type === "text") {
						text += event.delta;
					}
					if (open?.type !== event.type) {
						const part: ExchangePart =
							event.type === "text"
								? { text: "", type: "text" }
								: { text: "", type: "reasoning" };
						exchange.parts.push(part);
						open = part as { text: string; type: "reasoning" | "text" };
					}
					open.text += event.delta;
					yield snapshot();
				} else if (event.type === "tool_call") {
					const call: ToolCall = {
						arguments: event.arguments,
						id: event.id ?? `call_${step}_${calls.length + 1}`,
						name: event.name,
					};
					calls.push(call);
					exchange.parts.push(runningStep(call));
					open = null;
					yield snapshot();
				} else if (event.type === "error") {
					return {
						calls,
						failure: event.code === "context-length-exceeded"
							? { code: "context-length-exceeded", message: "" }
							: event.source === "provider"
							? { code: PROVIDER_ERROR_CODE, message: PROVIDER_ERROR_MESSAGE }
							: { code: "model_error", message: event.message },
						text,
					};
				} else {
					Object.assign(usage, event.usage);
					cutOff = event.cutOff === true;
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
		exchange.details.promptSteps.push({
			cached: usage.cachedPromptTokens ?? null,
			prompt: usage.promptTokens ?? 0,
		});
		exchange.details.completionTokens += usage.completionTokens ?? 0;
		return { calls, cutOff, text };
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
		let suppressed = false;
		if (!spec) {
			outcome = {
				isError: true,
				text: `Unknown tool "${call.name}". The tools you can use are: ${offered.map((tool) => tool.name).join(", ") || "none"}.`,
			};
		} else {
			const parsed = parseToolArguments(spec, call.arguments);
			const key = `${spec.name} ${canonicalJson(parsed.ok ? parsed.value : null)}`;
			const currentMessages = messages.slice(
				messages.findLastIndex((message) => message.role === "user"),
			);
			const matchingIds = currentMessages.flatMap((message) =>
				message.role === "assistant"
					? (message.toolCalls ?? [])
							.filter((previous) => `${previous.name} ${canonicalJson(previous.arguments)}` === key)
							.map((previous) => previous.id)
					: [],
			);
			const retained = currentMessages.filter(
				(result) => result.role === "tool" && matchingIds.includes(result.toolCallId) && result.content !== result.summary,
			);
			const failedTwice = retained.filter((result) => result.role === "tool" && result.isError).length >= 2;
			const succeeded = retained.some((result) => result.role === "tool" && !result.isError);
			if (parsed.ok && (failedTwice || succeeded)) {
				suppressed = true;
				outcome = failedTwice && !succeeded
					? { isError: true, text: REPEATED_FAILURE_REPLY }
					: { isError: false, text: REPEATED_CALL_REPLY };
			} else if (parsed.ok) {
				try {
					outcome = await run.mcp.callTool(spec.name, parsed.value, signal);
				} catch (error) {
					const failure = mcpFailure(error);
					settle(part, began, {
						...failure,
						isError: true,
						text:
							isAbortError(error) || !(error instanceof Error)
								? "The request did not complete."
								: error.message,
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
		const recordCount =
			outcome.structured === undefined
				? undefined
				: run.countRecords?.(outcome.structured);
		return {
			content: clipped.text,
			isError: outcome.isError,
			name: call.name,
			role: "tool",
			summary: suppressed ? clipped.text : lookupSummary(call, {
				isError: outcome.isError,
				...(recordCount === undefined ? {} : { recordCount }),
			}),
			toolCallId: call.id,
		};
	}

	function settle(
		part: (ExchangePart & { type: "tool" }) | undefined,
		began: number,
		outcome: {
			isError: boolean;
			failureCode?: FailureCode;
			failureStatus?: number;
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
		part.failureCode = outcome.failureCode;
		part.failureStatus = outcome.failureStatus;
		part.text = outcome.text;
		part.structured = outcome.structured;
		part.shownChars = outcome.shownChars ?? outcome.text.length;
		part.totalChars = outcome.totalChars ?? outcome.text.length;
	}

	/** A stopped or failed run must leave no tool call without a result, or the next question's history is malformed. */
	function closeOpenCalls() {
		for (const part of exchange.parts) {
			if (part.type === "tool" && part.status === "running") {
				part.status = "not-run";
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

function mcpFailure(error: unknown): {
	failureCode: FailureCode;
	failureStatus?: number;
} {
	if (error instanceof McpTransportError) {
		return {
			failureCode: error.failureCode,
			...(error.status === undefined ? {} : { failureStatus: error.status }),
		};
	}
	if (error instanceof McpAccessEndedError) {
		return { failureCode: error.failureCode, failureStatus: error.status };
	}
	return { failureCode: "unknown" };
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
