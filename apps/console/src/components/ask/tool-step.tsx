// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import type {
	ExchangePart,
	ToolStep,
} from "../../lib/ask/harness/exchange.ts";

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

/** Whole seconds since the step began; starts over when `step` changes, and stops with `running`. */
function useStepSeconds(step: number | string, running: boolean, clock: StepClock) {
	const [seconds, setSeconds] = useState(0);
	useEffect(() => {
		setSeconds(0);
		if (!running) {
			return;
		}
		const start = clock.now();
		const id = clock.every(() =>
			setSeconds(Math.floor((clock.now() - start) / 1000)),
		);
		return () => clock.clear(id);
	}, [step, running, clock]);
	return seconds;
}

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
	const seconds = useStepSeconds(
		loadProgress === null ? "thinking" : "opening",
		true,
		clock,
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
 * An answer's steps as one line, "Looked in your records · 7 steps · 0.4 s".
 * Tap to see each step, and what the model wrote between them.
 */
export function StepsView({
	answering = false,
	clock = realClock,
	parts,
	running,
}: {
	/** The answer's own text has started to arrive after the last step. */
	answering?: boolean;
	clock?: StepClock;
	parts: readonly ExchangePart[];
	running: boolean;
}) {
	const seconds = useStepSeconds(parts.length, running, clock);
	const steps = parts.filter(
		(part): part is ToolStep & { type: "tool" } => part.type === "tool",
	);
	const ms = steps.reduce((sum, step) => sum + (step.durationMs ?? 0), 0);
	const count = `${steps.length} ${steps.length === 1 ? "step" : "steps"}`;
	return (
		<details className="my-2 text-sm" data-ask-steps="">
			<summary className="flex min-h-11 cursor-pointer items-center text-muted-foreground">
				{running && answering
					? `Looked in your records · ${count}`
					: running
						? `Looking in your records · ${count} · ${seconds} s`
					: `Looked in your records · ${count} · ${(ms / 1000).toFixed(1)} s`}
			</summary>
			{parts.map((part, index) =>
				part.type === "tool" ? (
					<ToolStepView key={part.id} step={part} />
				) : (
					<p
						className="my-2 text-muted-foreground"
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

/** One tool call: what was called, what came back, how long it took. */
function ToolStepView({ step }: { step: ToolStep }) {
	const seconds =
		step.durationMs === undefined
			? null
			: `${(step.durationMs / 1000).toFixed(1)} s`;
	const shortened =
		step.totalChars !== undefined &&
		step.shownChars !== undefined &&
		step.shownChars < step.totalChars
			? `result shortened: ${step.shownChars} of ${step.totalChars} characters shown`
			: null;
	return (
		<div className="my-2" data-ask-step={step.name}>
			<details className="rounded-md border border-border bg-secondary/40">
				<summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 text-sm">
					<span className="font-mono text-xs">{step.name}</span>
					<span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
						{step.argumentsText}
					</span>
					<span className="shrink-0 text-muted-foreground text-xs">
						{step.status === "running"
							? "Running…"
							: step.isError
								? `Failed${seconds ? `, ${seconds}` : ""}`
								: (seconds ?? "")}
					</span>
				</summary>
				<div className="space-y-2 border-border border-t px-3 py-2 text-xs">
					<div>
						<div className="text-muted-foreground">Asked for</div>
						<pre className="whitespace-pre-wrap break-words font-mono">
							{prettyArguments(step)}
						</pre>
					</div>
					{step.text === undefined ? null : (
						<div>
							<div className="text-muted-foreground">
								Came back{shortened ? ` (${shortened})` : ""}
							</div>
							<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono">
								{step.text}
							</pre>
						</div>
					)}
				</div>
			</details>		</div>
	);
}

function prettyArguments(step: ToolStep): string {
	try {
		return JSON.stringify(step.arguments, null, 2) ?? step.argumentsText;
	} catch {
		return step.argumentsText;
	}
}
