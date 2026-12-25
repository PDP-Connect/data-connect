// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What an owner's delete of one record keeps (PDPP Core 8.14: a deletion is permanent).
 *
 * The record's row and every version of it keep the record ID, version, times, the deleted mark and the date fields a
 * reader still has to test. Everything else is removed. A row or version emptied this way carries
 * `erased_kept_fields`, the JSON array of the fields it kept; NULL means it was never erased. Every reader that
 * would test, compare or rewrite content asks this column, never the shape of what is left. A source's delete erases
 * nothing. This module does no I/O.
 */

import {
	type CompiledFilterInput,
	passesRequestFilters,
} from "./record-filters.ts";
import { encodeKey } from "./record-key.ts";

/** The one expired-history answer (HTTP 410), whether history was pruned or erased. It names no record. */
export const EXPIRED_HISTORY_MESSAGE =
	"changes_since cursor predates pruned change history; full re-sync required";

/** The fields an erased row or version kept, or null when it was never erased. */
export function erasedKeptFields(column: unknown): ReadonlySet<string> | null {
	return typeof column === "string"
		? new Set(JSON.parse(column) as string[])
		: null;
}

/**
 * Whether a record stays deleted whatever a later sync or import sends for its key: the owner deleted it. Every write
 * path asks here, so this is the one place that decides it.
 */
export function ownerDeleteHoldsKey(
	current:
		| { deleted?: unknown; erased_kept_fields?: unknown }
		| null
		| undefined,
): boolean {
	return (
		Boolean(current?.deleted) && typeof current?.erased_kept_fields === "string"
	);
}

/**
 * Whether a record that took the place of another is settled: it is stored, or the owner deleted it. In the second case
 * the older copy of what they deleted must go too.
 */
export function isStoredOrOwnerDeleted(
	row:
		| { deleted?: unknown; erased_kept_fields?: unknown }
		| null
		| undefined,
): boolean {
	return Boolean(row) && (!row?.deleted || ownerDeleteHoldsKey(row));
}

/**
 * The stored keys that a delete names in `replaced_by`, each once. Null when the list proves nothing: it is empty,
 * malformed, or names the record itself. The record then stays.
 */
export function replacementKeys(
	value: unknown,
	ownKey: string,
): string[] | null {
	if (!Array.isArray(value) || value.length === 0) {
		return null;
	}
	const isPart = (part: unknown) => typeof part === "string" && part !== "";
	const isKey = (key: unknown) =>
		isPart(key) || (Array.isArray(key) && key.length > 0 && key.every(isPart));
	const keys = [...new Set(value.map(encodeKey))];
	return value.every(isKey) && !keys.includes(ownKey) ? keys : null;
}

const lacks = (data: Record<string, unknown>, field: string): boolean =>
	!Object.hasOwn(data, field) || data[field] === null;

/**
 * Whether a live stored record stays when an incomplete copy (`only_if_absent`) arrives. It stays, unless the copy names
 * in `missing_fields` what it lacks and the stored one lacks all of that too: then nothing can get lost. "Lacks" means
 * absent or null, at the top level; an empty text, 0 and false are values. A list that is empty or malformed, names a
 * field that `declaredFields` does not have, or one that the copy does have, proves nothing.
 */
export function storedCopyStays(
	copy: { data?: unknown; missing_fields?: unknown },
	stored: unknown,
	declaredFields: object | null | undefined,
): boolean {
	const { data, missing_fields: missing } = copy;
	if (
		!(Array.isArray(missing) && missing.length > 0 && declaredFields) ||
		!isJsonObject(data) ||
		!isJsonObject(stored)
	) {
		return true;
	}
	return !missing.every(
		(field) =>
			typeof field === "string" &&
			Object.hasOwn(declaredFields, field) &&
			lacks(data, field) &&
			lacks(stored, field),
	);
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `ownerDeleteHoldsKey` as a SQL condition on `records`, for both databases. A statement that clears a stream or a
 * connection's records while the connection stays leaves these rows, so only removing the connection forgets an owner's
 * delete. `queries/records/delete/delete-records-by-stream.sql` states the same condition.
 */
export const OWNER_HELD_ROW_SQL =
	"(deleted AND erased_kept_fields IS NOT NULL)";

interface GrantRow {
	expires_at?: unknown;
	grant_json: unknown;
}

interface GrantedStream {
	instance_ids?: unknown;
	name?: unknown;
	time_constraint?: { field?: unknown } | null;
}

/**
 * The date fields to keep for one stream of one connection: each field an unexpired grant limits it by, so that app is
 * still told of the delete, and the field the source declares as the record's consent time. `grants` are the grants
 * still in force.
 */
export function dateFieldsToKeep(
	grants: readonly GrantRow[],
	{
		connectorInstanceId,
		stream,
	}: { connectorInstanceId: string; stream: string },
	consentTimeField: unknown,
	now: number = Date.now(),
): string[] {
	const fields = new Set<string>();
	if (typeof consentTimeField === "string" && consentTimeField) {
		fields.add(consentTimeField);
	}
	for (const row of grants) {
		if (
			typeof row.expires_at === "string" &&
			Date.parse(row.expires_at) <= now
		) {
			continue;
		}
		const grant = (
			typeof row.grant_json === "string"
				? JSON.parse(row.grant_json)
				: row.grant_json
		) as {
			streams?: GrantedStream[];
		} | null;
		for (const granted of grant?.streams ?? []) {
			const field = granted.time_constraint?.field;
			const reaches =
				!Array.isArray(granted.instance_ids) ||
				granted.instance_ids.includes(connectorInstanceId);
			if (
				granted.name === stream &&
				reaches &&
				typeof field === "string" &&
				field
			) {
				fields.add(field);
			}
		}
	}
	return [...fields].sort();
}

// `JSON.rawJSON` writes a number back exactly as it was read, so a kept timestamp or amount loses no digit.
const rawJson = (JSON as unknown as { rawJSON: (text: string) => unknown })
	.rawJSON;

/** A record's stored JSON with every member but `kept` removed. */
export function keepFields(
	recordJson: string,
	kept: readonly string[],
): string {
	const data = JSON.parse(
		recordJson,
		(_key, value: unknown, context?: { source?: string }) =>
			typeof value === "number" && context?.source
				? rawJson(context.source)
				: value,
	) as Record<string, unknown>;
	return JSON.stringify(
		Object.fromEntries(
			kept
				.filter((field) => Object.hasOwn(data, field))
				.map((f) => [f, data[f]]),
		),
	);
}

/**
 * Whether the version in force at a sync token's horizon passed the app's request filter, for a version the caller's
 * grant could read. An erased version answers from the fields it kept. When the filter also names a removed field and
 * nothing kept rules the version out, the server no longer holds the history to answer, so the token is expired.
 */
export function passedFiltersAtHorizon(
	previous: {
		data: Record<string, unknown> | null;
		erasedKept: ReadonlySet<string> | null;
	},
	filters: readonly CompiledFilterInput[],
): boolean {
	const { data, erasedKept } = previous;
	if (!erasedKept) {
		return passesRequestFilters(data, filters);
	}
	const testable = filters.filter((filter) => erasedKept.has(filter.field));
	if (!passesRequestFilters(data, testable)) {
		return false;
	}
	if (testable.length < filters.length) {
		throw Object.assign(new Error(EXPIRED_HISTORY_MESSAGE), {
			code: "cursor_expired",
		});
	}
	return true;
}

interface RefusedLine {
	data?: Record<string, unknown> | null;
	key?: unknown;
	record_key?: unknown;
}

function refusedLine(payload: unknown): RefusedLine | null {
	try {
		return JSON.parse(
			Buffer.isBuffer(payload) ? payload.toString("utf8") : String(payload),
			// A whole number too large for a JavaScript number would read as its neighbour, which is another record.
			(_key, value: unknown, context?: { source?: string }) =>
				Number.isInteger(value) && !Number.isSafeInteger(value)
					? context?.source
					: value,
		);
	} catch {
		return null;
	}
}

/**
 * The records a refused NDJSON line is a copy of: the one whose key it names and the one whose primary key its data
 * carries. They differ in a line that was refused because they differ, and its content is then a copy of both. None
 * when the line is not readable JSON. The one answer for the check that keeps such a line from being stored and for the
 * erasure of those already stored.
 */
export function refusedLineKeys(
	payload: unknown,
	primaryKey: readonly string[],
): string[] {
	const line = refusedLine(payload);
	const keys = new Set<string>();
	const named = line?.key ?? line?.record_key;
	if (named !== undefined && named !== null) {
		keys.add(encodeKey(named));
	}
	const values = primaryKey.map((field) => line?.data?.[field]);
	if (
		values.length > 0 &&
		values.every((value) => value !== undefined && value !== null)
	) {
		keys.add(encodeKey(values.length === 1 ? values[0] : values.map(String)));
	}
	return [...keys];
}

/** Whether a refused line is a copy of one record. */
export function isRefusedCopyOf(
	payload: unknown,
	recordKey: string,
	primaryKey: readonly string[],
): boolean {
	return refusedLineKeys(payload, primaryKey).includes(recordKey);
}

function parsedJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** Walk stored JSON, reading through the base64 JSON that page cursors nest inside it. */
function someObject(
	value: unknown,
	matches: (object: Record<string, unknown>) => boolean,
): boolean {
	if (typeof value === "string") {
		const decoded = value.startsWith("ey")
			? parsedJson(Buffer.from(value, "base64").toString("utf8"))
			: null;
		return decoded !== null && someObject(decoded, matches);
	}
	if (Array.isArray(value)) {
		return value.some((item) => someObject(item, matches));
	}
	if (value === null || typeof value !== "object") {
		return false;
	}
	const object = value as Record<string, unknown>;
	return (
		matches(object) ||
		Object.values(object).some((item) => someObject(item, matches))
	);
}

/** One saved page cursor, as the registry holds it. */
export interface SavedPageCursor {
	connector_instance_ids: string | null;
	internal_cursor: string;
	stream: string | null;
}

/**
 * Whether a saved page cursor holds a position on this record: its connection, stream and key. A position holds the
 * record's sort value, which is a copy of a field. `identities` are the record's key and its stored primary-key text.
 * A cursor saved before the registry named its connections and stream is judged on the identities alone.
 */
export function cursorHoldsRecord(
	cursor: SavedPageCursor,
	identities: ReadonlySet<string>,
	record: { connectorInstanceId: string; stream: string },
): boolean {
	const holds = (value: unknown): boolean =>
		someObject(value, (object) => {
			if (!Object.hasOwn(object, "cursor_value")) {
				return false;
			}
			const parts = object.primary_key;
			const key =
				Array.isArray(parts) && parts.length > 0
					? encodeKey(parts.length === 1 ? parts[0] : parts)
					: null;
			return (
				(key !== null && identities.has(key)) ||
				(typeof object.primary_key_text === "string" &&
					identities.has(object.primary_key_text))
			);
		});
	const state = parsedJson(cursor.internal_cursor);
	if (cursor.stream === null || cursor.connector_instance_ids === null) {
		return holds(state);
	}
	if (cursor.stream !== record.stream) {
		return false;
	}
	const connections = JSON.parse(cursor.connector_instance_ids) as string[];
	const index = connections.indexOf(record.connectorInstanceId);
	if (index < 0) {
		return false;
	}
	if (connections.length === 1) {
		return holds(state);
	}
	// A read over several connections keeps one resume position per connection, and names the last row's connection.
	const { after, at } = (state ?? {}) as {
		after?: unknown[];
		at?: { binding?: unknown; key?: unknown } | null;
	};
	return holds(after?.[index]) || (at?.binding === index && holds(at.key));
}

/** Whether a saved search result set holds a hit on this record. A hit holds a snippet of its text. */
export function snapshotHoldsRecord(
	resultsJson: string,
	record: { connectorInstanceId: string; recordKey: string; stream: string },
): boolean {
	return someObject(
		parsedJson(resultsJson),
		(object) =>
			object.recordKey === record.recordKey &&
			object.stream === record.stream &&
			(object.connectorInstanceId ?? record.connectorInstanceId) ===
				record.connectorInstanceId,
	);
}
