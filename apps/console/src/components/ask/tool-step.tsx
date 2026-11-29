// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { ToolStep } from "../../lib/ask/harness/exchange.ts";
import { extractRecordRefs } from "../../lib/ask/records/record-refs.ts";
import { AskRecordRow } from "./ask-record-row.tsx";

const ROWS_SHOWN = 3;

/** One tool call: what was called, what came back, how long it took. Collapsed by default. */
export function ToolStepView({ step }: { step: ToolStep }) {
	const [showAll, setShowAll] = useState(false);
	const records =
		step.status === "done" && !step.isError
			? extractRecordRefs(step.structured)
			: [];
	const shown = showAll ? records : records.slice(0, ROWS_SHOWN);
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
			</details>
			{shown.length > 0 ? (
				<div className="mt-1">
					{shown.map((record) => (
						<AskRecordRow key={record.href} record={record} />
					))}
					{records.length > ROWS_SHOWN && !showAll ? (
						<button
							className="min-h-11 px-1 text-primary text-xs"
							onClick={() => setShowAll(true)}
							type="button"
						>
							Show all {records.length}
						</button>
					) : null}
				</div>
			) : null}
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
