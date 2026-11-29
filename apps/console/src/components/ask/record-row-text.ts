// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { humanizeFieldLabel } from "@pdpp/display";
import { exploreRecordRow } from "../../app/(console)/explore/explore-presentation.ts";
import type { RecordRef } from "../../lib/ask/records/record-refs.ts";

/**
 * The words on a record's row and over its sheet: Explore's own row text, so a
 * record reads the same in Chat as in Explore (its title, the source, and a
 * relative or calendar date, never a raw time).
 */
export function recordRowText(record: RecordRef): {
	line: string;
	title: string;
} {
	const row = exploreRecordRow({
		connectionDisplayName:
			record.source ?? humanizeFieldLabel(record.connectorId),
		displayAt: record.displayAt ?? "",
		preview: record.preview ?? undefined,
		stream: record.stream,
	});
	return {
		line: [row.source, row.time].filter(Boolean).join(" · "),
		title: row.title,
	};
}
