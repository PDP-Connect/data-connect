// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buildRecordPreview, type RecordPreview } from "@pdpp/display";
import { explorerPeekParam } from "@pdpp/operator-ui/components/views/explorer-utils";

/**
 * Finds the records a DataConnect MCP tool returned, so the thread can show
 * each as a row that opens in Explore. This is the only place that knows
 * DataConnect's result shapes; the harness passes tool results through it
 * without reading them. A record needs its connector, stream and record id (a
 * bare id cannot be opened); the connection is kept when the result has it.
 */
export interface RecordRef {
	connectionId: string | null;
	connectorId: string;
	/** The record's own time as the server wrote it (ISO), when the result carries one. */
	displayAt: string | null;
	href: string;
	/**
	 * What Explore's row reads its title from: the result's own title, else the
	 * readable fields of the record. Null when the result has neither, and the
	 * row then names the kind of record (as Explore does).
	 */
	preview: RecordPreview | null;
	recordId: string;
	/** The source's display name, when the result carries one. */
	source: string | null;
	stream: string;
}

const MAX_DEPTH = 4;
/**
 * Where a record carries its own time when its stream declares none, best
 * first. The ingest time (`emitted_at`) is not on the list: it says when
 * DataConnect copied the record, not when it happened.
 */
export const RECORD_DATE_FIELDS = [
	"display_at",
	"source_created_at",
	"timestamp",
	"date",
	"created_at",
	"saved_at",
	"played_at",
	"updated_at",
];


export function extractRecordRefs(structured: unknown): RecordRef[] {
	const found = new Map<string, RecordRef>();
	walk(structured, 0, found);
	return [...found.values()];
}

function walk(value: unknown, depth: number, found: Map<string, RecordRef>) {
	if (depth > MAX_DEPTH || value === null || typeof value !== "object") {
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			walk(item, depth + 1, found);
		}
		return;
	}
	const object = value as Record<string, unknown>;
	const ref = toRef(object);
	if (ref) {
		found.set(
			[ref.connectorId, ref.connectionId ?? "", ref.stream, ref.recordId].join(
				"\u0000",
			),
			ref,
		);
		return;
	}
	for (const child of Object.values(object)) {
		walk(child, depth + 1, found);
	}
}

function toRef(object: Record<string, unknown>): RecordRef | null {
	const stream = text(object.stream);
	const connectorId = text(object.connector_key) ?? text(object.connector_id);
	const recordId =
		text(object.record_key) ?? text(object.record_id) ?? text(object.key);
	if (!(stream && connectorId && recordId)) {
		return null;
	}
	const connectionId = text(object.connection_id);
	const data =
		object.data && typeof object.data === "object"
			? (object.data as Record<string, unknown>)
			: {};
	const params = new URLSearchParams({
		peek: explorerPeekParam({ connectionId, connectorId, recordId, stream }),
	});
	const source = text(object.display_name);
	const ownTitle = [text(object.title), text(data.title), text(data.name)].find(
		(title) =>
			title !== null &&
			!isIdentityTitle(title, stream, [
				source,
				connectorId,
				connectionId,
			]),
	);
	const snippet = text(object.snippet)
		?.replace(/<\/?mark>/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return {
		connectionId,
		connectorId,
		displayAt:
			RECORD_DATE_FIELDS.map((field) => text(object[field]) ?? text(data[field])).find(
				Boolean,
			) ?? null,
		href: `/explore?${params.toString()}`,
		preview:
			ownTitle || snippet
				? { kind: "generic", title: ownTitle ?? (snippet as string) }
				: buildRecordPreview("generic", object.data ? data : null),
		recordId,
		source,
		stream,
	};
}

/**
 * The server names a result "<source> / <stream> / <time>" when the record has
 * no title of its own. That is a handle, not a title, so it is not shown as one.
 */
function isIdentityTitle(
	title: string,
	stream: string,
	sources: readonly (string | null)[],
): boolean {
	const [first, second] = title.split(" / ");
	return second === stream && sources.includes(first ?? null);
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}
