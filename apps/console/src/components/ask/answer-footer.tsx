// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Button } from "../../app/(console)/components/button.tsx";
import { CopyReportButton } from "../copy-report-button.tsx";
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
	const { details } = exchange;
	return (
		<div className="mt-1 text-sm">
			<div className="flex flex-wrap items-center gap-x-5">
				<details className="min-w-0">
					<summary className="flex min-h-11 min-w-11 cursor-pointer items-center text-primary">
						Details
					</summary>
					<p className="pb-2 text-muted-foreground" data-ask-details="">
						{promptTokensWords(details)} over all steps ·{" "}
						{details.completionTokens} completion tokens · first word {seconds(details.timeToFirstTokenMs)}{" "}
						· total {seconds(details.totalMs)} · AI: {details.modelName} · runs on: {runsOn}
					</p>
					{exchange.detail ? (
						<p className="rr-g-group__note" data-ask-detail="">
							Detail: {exchange.detail}
						</p>
					) : null}
				</details>
				<Button tone="link"
					aria-pressed={exchange.marked}
					className="min-h-11 min-w-11 text-primary"
					onClick={() => onMark(!exchange.marked)}
					type="button"
				>
					{exchange.marked ? "Marked as not right" : "Not right"}
				</Button>
				{exchange.marked ? (
					<CopyReportButton className="min-h-11 min-w-11 text-primary" report={buildReport(exchange)} />
				) : null}
			</div>
		</div>
	);
}
