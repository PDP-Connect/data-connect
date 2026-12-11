// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Exchange } from "../harness/exchange.ts";

const ASKS_FOR_AN_END_OF_TIME = /\b(latest|newest|most recent|oldest|earliest)\b/i;

/**
 * What the page says, quietly, under an answer to a "latest" question that no
 * sorted read backs. A word search for "latest" finds records that contain the
 * word, not the newest one, so the answer may name the wrong record. The
 * harness can only check this after the fact: it cannot make the model sort.
 */
export const WORD_SEARCH_NOTE =
	"This answer came from a word search, not from records listed by date, so it may not be the latest. Ask for a date or a source to narrow it.";

/** A read the DataConnect server sorted: `query_records` with a `sort` argument, that did not fail. */
function isSortedRead(part: Exchange["parts"][number]): boolean {
	if (part.type !== "tool" || part.name !== "query_records" || part.isError) {
		return false;
	}
	const sort = (part.arguments as { sort?: unknown } | null)?.sort;
	return typeof sort === "string" && sort.length > 0;
}

export function recencyNote(exchange: Exchange): string | null {
	if (exchange.status !== "answered" || !ASKS_FOR_AN_END_OF_TIME.test(exchange.question)) {
		return null;
	}
	const reads = exchange.parts.filter((part) => part.type === "tool");
	return reads.length > 0 && !reads.some(isSortedRead) ? WORD_SEARCH_NOTE : null;
}
