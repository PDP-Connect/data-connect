// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RecordRef } from "../../lib/ask/records/record-refs.ts";
import { useOpenRecord } from "./record-sheet.tsx";

/**
 * A record a step returned, as a compact tappable row (56 px). Tapping opens
 * the record in the sheet over the thread, so the chat is never navigated
 * away from. Every piece of text here is data from the record, rendered as
 * plain text.
 */
export function AskRecordRow({ record }: { record: RecordRef }) {
	const open = useOpenRecord();
	const line = [record.source, record.date].filter(Boolean).join(" · ");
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
				<strong className="truncate font-medium text-sm leading-[21px]">
					{record.title}
				</strong>
				{line ? (
					<small className="truncate text-muted-foreground text-xs leading-[19px]">
						{line}
					</small>
				) : null}
			</span>
		</button>
	);
}
