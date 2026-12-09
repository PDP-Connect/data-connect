// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "@pdpp/display/plain-words";
import { usePersonDate } from "../../app/(console)/history/person-date-context.tsx";
import { ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import type {
	ExchangePart,
	ToolStep,
} from "../../lib/ask/harness/exchange.ts";
import { resultWords, stepWords } from "../../lib/ask/records/step-words.ts";

/** What the step timer needs from the page, so a test can stand in for it. */
export interface StepClock {
	clear(id: unknown): void;
	every(tick: () => void): unknown;
	now(): number;
}

const realClock: StepClock = {
	clear: (id) => clearInterval(id as ReturnType<typeof setInterval>),
	every: (tick) => setInterval(tick, 1000),
	now: () => Date.now(),
};

/**
 * Milliseconds since `settled` last changed (never negative, even if the clock is set back); starts over then, and stops with `running`.
 * `settled` moves when a step begins or ends, so time already in a finished step's own duration is never counted again.
 */
function useSinceSettled(settled: string, running: boolean, clock: StepClock) {
	// The count belongs to the step state it was made for; any other state starts again at zero.
	const [counted, setCounted] = useState<{ clock: StepClock; ms: number; running: boolean; settled: string } | null>(null);
	const ms =
		counted !== null && counted.settled === settled && counted.running === running && counted.clock === clock
			? counted.ms
			: 0;
	useEffect(() => {
		if (!running) {
			return;
		}
		const start = clock.now();
		const id = clock.every(() => setCounted({ clock, ms: Math.max(0, clock.now() - start), running, settled }));
		return () => clock.clear(id);
	}, [settled, running, clock]);
	return ms;
}

/** The one line of a fold, as tall as a finger, with its mark first. */
const GAP = "gap-2";
const FOLD_LINE = `flex min-h-11 cursor-pointer items-center ${GAP}`;
const FOLD_MARK = "size-4 shrink-0 group-open:rotate-90";

/** What the model wrote, between the tool calls. Reasoning is the same column, upright and quieter. */
const TRACE_TEXT = "my-2 text-muted-foreground";

/**
 * What a question is doing before its first step: opening the model (with how far the load has got) or thinking, and for how long.
 */
export function WorkingLine({
	clock = realClock,
	loadProgress,
}: {
	clock?: StepClock;
	/** 0 to 1 while the model loads into memory; null once it is open. */
	loadProgress: number | null;
}) {
	// Opening and thinking are different phases: the clock starts over between them.
	const seconds = Math.floor(
		useSinceSettled(loadProgress === null ? "thinking" : "opening", true, clock) / 1000,
	);
	const label =
		loadProgress === null
			? "Thinking"
			: Number.isFinite(loadProgress)
				? `Opening the model · ${Math.floor(Math.min(1, Math.max(0, loadProgress)) * 100)}%`
				: "Opening the model";
	return (
		<p className="text-muted-foreground text-sm" role="status">
			{`${label} · ${seconds} s`}
		</p>
	);
}

/**
 * The run itself, as one block: the model's thinking and words in order, each
 * tool call as a row with what it asked and what came back. Open while the
 * question runs and when it ends without an answer, since the trace is what
 * explains that; folded to one line, "Looked in your records · 7 steps · 0.4 s",
 * once answered, and open again on tap.
 */
export function StepsView({
	answering = false,
	clock = realClock,
	folded = false,
	parts,
	running,
	unfinished = false,
}: {
	/** The answer's own text has started to arrive after the last step. */
	answering?: boolean;
	clock?: StepClock;
	/** The question was answered: show the one line. A stopped or failed run is not folded. */
	folded?: boolean;
	parts: readonly ExchangePart[];
	running: boolean;
	/** The run failed or was stopped before it finished: the line says how far it got, not that it looked. */
	unfinished?: boolean;
}) {
	const steps = parts.filter(
		(part): part is ToolStep & { type: "tool" } => part.type === "tool",
	);
	const sinceMs = useSinceSettled(
		`${parts.length}:${steps.filter((step) => step.status === "done").length}`,
		running,
		clock,
	);
	const seconds = Math.floor(sinceMs / 1000);
	const ms = steps.reduce((sum, step) => sum + (step.durationMs ?? 0), 0);
	// While running, the line is the finished steps plus the time since the last one began or ended, so it never reads less than the rows under it.
	const runningTotal = ((ms + sinceMs) / 1000).toFixed(1);
	const { language } = usePersonDate();
	const count = countWords(steps.length, { one: "step", other: "steps" }, language);
	const stopped =
		unfinished && !running && steps.length > 0 ? `Stopped after ${count}` : null;
	// The person's own tap wins from then on. A change the page makes (folding when the answer lands) fires the same event, so only a difference from what was asked for counts.
	const [tapped, setTapped] = useState<boolean | null>(null);
	const open = tapped ?? !folded;
	return (
		<details
			className="group my-2 text-sm"
			data-ask-steps=""
			onToggle={(event) => {
				if (event.currentTarget.open !== open) {
					setTapped(event.currentTarget.open);
				}
			}}
			open={open}
		>
			<summary className={`${FOLD_LINE} text-muted-foreground`}>
				<ChevronRight
					aria-hidden="true"
					className={FOLD_MARK}
				/>
				{stopped ??
					(steps.length === 0
					? running
						? `Thinking · ${seconds} s`
						: "What it was thinking"
					: running && answering
						? `Looked in your records · ${count}`
						: running
							? `Looking in your records · ${count} · ${runningTotal} s`
							: `Looked in your records · ${count} · ${(ms / 1000).toFixed(1)} s`)}
			</summary>
			{parts.map((part, index) =>
				part.type === "tool" ? (
					<ToolStepView key={part.id} seconds={seconds} step={part} />
				) : part.type === "reasoning" ? (
					<p
						className={`${TRACE_TEXT} rr-g-wrap-anywhere whitespace-pre-wrap break-words opacity-70`}
						data-ask-reasoning=""
						// biome-ignore lint/suspicious/noArrayIndexKey: parts are only ever appended, so an index is a stable identity
						key={`r${index}`}
					>
						{part.text}
					</p>
				) : (
					<p
						className={TRACE_TEXT}
						// biome-ignore lint/suspicious/noArrayIndexKey: parts are only ever appended, so an index is a stable identity
						key={`t${index}`}
					>
						{part.text}
					</p>
				),
			)}
		</details>
	);
}

/** One tool call as one line in plain words with its clock or result; tapping it opens the raw call and what came back. */
function ToolStepView({ seconds, step }: { seconds: number; step: ToolStep }) {
	const took =
		step.durationMs === undefined
			? null
			: `${(step.durationMs / 1000).toFixed(1)} s`;
	const shortened =
		step.totalChars !== undefined &&
		step.shownChars !== undefined &&
		step.shownChars < step.totalChars
			? `result shortened: ${step.shownChars} of ${step.totalChars} characters shown`
			: null;
	const result = step.status === "running" ? null : resultWords(step);
	// A failure says why on a line under the title at any width, and nothing else sits beside it; any other result sits beside the title when there is room.
	const failed = step.isError && result !== null;
	const outcome =
		step.status === "running"
			? `${seconds} s`
			: failed
				? result
				: [result, took].filter(Boolean).join(" · ");
	return (
		<div className="my-2" data-ask-step={step.name}>
			<details className="group rounded-md border border-border bg-secondary/40">
				<summary className={`${FOLD_LINE} px-3 text-sm`}>
					<ChevronRight
						aria-hidden="true"
						className={`${FOLD_MARK} text-muted-foreground`}
					/>
					{/* Narrow: the title and, under it, the result and time. Wide: one line. */}
					<span
						className={`min-w-0 flex-1 ${failed ? "" : "sm:flex sm:items-baseline sm:justify-between"} ${GAP}`}
					>
						<span className="rr-g-wrap-anywhere block sm:flex-1">
							{stepWords(step)}
						</span>
						<span
							className="rr-g-wrap-anywhere block text-muted-foreground text-xs sm:shrink-0"
							data-ask-step-outcome=""
						>
							{outcome}
						</span>
					</span>
				</summary>
				<div className="space-y-2 border-border border-t px-3 py-2 text-xs">
					<div>
						<div className="text-muted-foreground">
							Asked for · <span className="font-mono">{step.name}</span>
						</div>
						<pre className="whitespace-pre-wrap break-words font-mono">
							{prettyArguments(step)}
						</pre>
					</div>
					{step.text === undefined ? null : (
						<div>
							<div className="text-muted-foreground">
								{step.isError ? "Detail" : "Came back"}
								{shortened ? ` (${shortened})` : ""}
							</div>
							<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono">
								{step.text.length > 0
									? step.text
									: step.isError
										? "No reason came back."
										: "Nothing came back."}
							</pre>
						</div>
					)}
				</div>
			</details>
		</div>
	);
}

function prettyArguments(step: ToolStep): string {
	try {
		return JSON.stringify(step.arguments, null, 2) ?? step.argumentsText;
	} catch {
		return step.argumentsText;
	}
}
