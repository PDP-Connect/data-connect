// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { humanizeFieldLabel } from "@pdpp/display";
import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { exploreRecordRow, exploreRecordSecond } from "../../app/(console)/explore/explore-presentation.ts";
import type { RecordRef } from "../../lib/ask/records/record-refs.ts";

/**
 * The words on a record's row and over its sheet, from Explore's own row text
 * so a record reads the same in Chat as in Explore: its title, then "Source ·
 * Kind of data" ("Reddit · Comments"), which tells apart rows with one title.
 * Who a record is from comes first, as on every record row. A row carries no date (a search hit has none); the sheet passes the one the
 * fetched record has, as a relative or calendar date, never a raw time.
 */
export function recordRowText(
	record: RecordRef,
	displayAt: string | null | undefined,
	/** `dateKnown: false` when the stream's date field could not be checked: the line says so where the date would be. */
	options: { dateKnown?: boolean; /** The person's language, from the console layout. */ language: string; /** The clock the date is read against; the real one when left out. */ now?: number },
): {
	line: string;
	title: string;
} {
	const row = exploreRecordRow(
		{
		connectionDisplayName:
			record.source ?? humanizeFieldLabel(record.connectorId),
		displayAt: displayAt ?? "",
		preview: record.preview ?? undefined,
		stream: record.stream,
		},
		options.now ?? Date.now(),
		// Chat is drawn only in the browser, so a date is in the viewer's own zone.
		Intl.DateTimeFormat().resolvedOptions().timeZone,
		options.language,
	);
	return {
		line: [
			exploreRecordSecond(
				{ connectionDisplayName: row.source, preview: record.preview ?? undefined, stream: record.stream },
				{ account: row.source },
			) ?? [row.kind, row.source].join(" · "),
			row.time,
			options.dateKnown === false ? TIME_NOT_AVAILABLE : "",
		]
			.filter(Boolean)
			.join(" · "),
		title: row.title,
	};
}
