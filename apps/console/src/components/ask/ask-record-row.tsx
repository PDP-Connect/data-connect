// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatCount } from "@pdpp/display/plain-words";
import { Button } from "../../app/(console)/components/button.tsx";
import { useState } from "react";
import type { ToolStep } from "../../lib/ask/harness/exchange.ts";
import {
	extractRecordRefs,
	type RecordRef,
} from "../../lib/ask/records/record-refs.ts";
import { usePersonDate } from "../../app/(console)/history/person-date-context.tsx";
import { recordRowText } from "./record-row-text.ts";
import { useOpenRecord } from "./record-sheet.tsx";

/**
 * A record a step returned, as a compact tappable row (56 px). Tapping opens
 * the record in the sheet over the thread, so the chat is never navigated
 * away from. Every piece of text here is data from the record, rendered as
 * plain text.
 */
export function AskRecordRow({ record }: { record: RecordRef }) {
	const open = useOpenRecord();
	const { language } = usePersonDate();
	const { line, title } = recordRowText(record, undefined, { language });
	return (
		<button
			aria-haspopup="dialog"
			className="flex w-full h-14 min-h-11 items-center gap-2.5 border-border border-b px-1 text-left last:border-b-0 hover:bg-secondary"
			onClick={(event) => open(record, event.currentTarget)}
			type="button"
		>
			<span
				aria-hidden="true"
				className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-secondary font-semibold text-sm"
			>
				{(record.source ?? record.connectorId).slice(0, 1).toUpperCase()}
			</span>
			<span className="flex min-w-0 flex-col">
				<strong className="rr-g-text-body truncate font-medium">{title}</strong>
				{line ? (
					<small className="rr-g-text-small truncate text-muted-foreground">
						{line}
					</small>
				) : null}
			</span>
		</button>
	);
}

const ROWS_SHOWN = 3;

/** The records an answer's steps opened, once each, as rows under the answer. */
export function recordsFromSteps(steps: readonly ToolStep[]): RecordRef[] {
	const found = new Map<string, RecordRef>();
	for (const step of steps) {
		if (step.status !== "done" || step.isError) {
			continue;
		}
		for (const record of extractRecordRefs(step.structured)) {
			found.set(record.href, record);
		}
	}
	return [...found.values()];
}

export function AnswerRecords({ records }: { records: readonly RecordRef[] }) {
	const { language } = usePersonDate();
	const [showAll, setShowAll] = useState(false);
	if (records.length === 0) {
		return null;
	}
	const shown = showAll ? records : records.slice(0, ROWS_SHOWN);
	return (
		<div className="mt-1" data-ask-records="">
			{shown.map((record) => (
				<AskRecordRow key={record.href} record={record} />
			))}
			{records.length > ROWS_SHOWN && !showAll ? (
				<Button tone="link"
					className="min-h-11 px-1 text-primary text-xs"
					onClick={() => setShowAll(true)}
					type="button"
				>
					Show all {formatCount(records.length, language)}
				</Button>
			) : null}
		</div>
	);
}
