// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { type Exchange, promptTokensWords } from "../../lib/ask/harness/exchange.ts";
import { buildReport } from "../../lib/ask/harness/report.ts";

const seconds = (ms: number | null) =>
	ms === null ? "n/a" : `${(ms / 1000).toFixed(1)} s`;

/** Under each answer: the numbers for judging it, "Not right", and "Copy report" (copied in this tab; nothing is sent). */
export function AnswerFooter({
	exchange,
	onMark,
	runsOn = "unknown",
}: {
	exchange: Exchange;
	onMark: (marked: boolean) => void;
	/** What the model ran on, as the page's device check read it. */
	runsOn?: string;
}) {
	const [copied, setCopied] = useState(false);
	const { details } = exchange;
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(buildReport(exchange, runsOn));
			setCopied(true);
		} catch {
			setCopied(false);
		}
	};
	return (
		<div className="mt-1 text-xs">
			<div className="flex flex-wrap items-center gap-x-5">
				<details className="min-w-0">
					<summary className="flex min-h-11 cursor-pointer items-center text-primary">
						Details
					</summary>
					<p className="pb-2 text-muted-foreground" data-ask-details="">
						{details.steps} steps · {details.toolCalls} tool calls ·{" "}
						{promptTokensWords(details)} over all steps ·{" "}
						{details.completionTokens} completion tokens · first word {seconds(details.timeToFirstTokenMs)}{" "}
						· total {seconds(details.totalMs)} · AI: {details.modelName} · runs on: {runsOn}
						<br />
						Limits: {details.limits.maxSteps} steps per question,{" "}
						{details.limits.maxResultChars} characters per result
					</p>
				</details>
				<button
					aria-pressed={exchange.marked}
					className="min-h-11 text-primary"
					onClick={() => onMark(!exchange.marked)}
					type="button"
				>
					{exchange.marked ? "Marked as not right" : "Not right"}
				</button>
				{exchange.marked ? (
					<button
						className="min-h-11 text-primary"
						onClick={copy}
						type="button"
					>
						{copied ? "Copied" : "Copy report"}
					</button>
				) : null}
			</div>
		</div>
	);
}
