// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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
	/** Short date text, when the result carries one. */
	date: string | null;
	href: string;
	recordId: string;
	/** The source's display name, when the result carries one. */
	source: string | null;
	stream: string;
	title: string;
}

const MAX_DEPTH = 4;
const DATE_FIELDS = [
	"display_at",
	"emitted_at",
	"timestamp",
	"date",
	"created_at",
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
	return {
		connectionId,
		connectorId,
		date: shortDate(
			DATE_FIELDS.map((field) => text(object[field]) ?? text(data[field])).find(
				Boolean,
			) ?? null,
		),
		href: `/explore?${params.toString()}`,
		recordId,
		source: text(object.display_name),
		stream,
		title:
			text(object.title) ??
			text(data.title) ??
			text(data.name) ??
			`${stream} ${recordId}`,
	};
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function shortDate(raw: string | null): string | null {
	if (!raw) {
		return null;
	}
	const time = Date.parse(raw);
	if (Number.isNaN(time)) {
		return null;
	}
	return new Date(time).toLocaleDateString("en-US", {
		day: "numeric",
		month: "short",
		timeZone: "UTC",
		year: "numeric",
	});
}
