// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { OpenExternalLink } from "../../app/(console)/components/open-external-link.tsx";
import type { RecordRef } from "../../lib/ask/records/record-refs.ts";

/**
 * A record a step returned, as a compact tappable row (56 px). It opens the
 * record in Explore in a new tab, so the chat in this tab is not lost. Every
 * piece of text here is data from the record, rendered as plain text. The
 * link goes through the console's shared link component, which is how the
 * desktop app hands links to the system; it is not a bare anchor of our own.
 */
export function AskRecordRow({ record }: { record: RecordRef }) {
	const line = [record.source, record.date].filter(Boolean).join(" · ");
	return (
		<OpenExternalLink
			className="flex h-14 min-h-11 items-center gap-2.5 border-border border-b px-1 text-left last:border-b-0 hover:bg-secondary"
			href={record.href}
			rel="noopener noreferrer"
			target="_blank"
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
		</OpenExternalLink>
	);
}
