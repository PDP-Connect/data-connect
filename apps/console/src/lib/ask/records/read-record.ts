// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { AskHarness } from "../harness/harness.ts";
import type { RecordRef } from "./record-refs.ts";

/**
 * Reads one record for the record sheet, through the harness's guarded read
 * path with the server's `fetch` tool. Like record-refs, this is DataConnect-
 * aware code kept out of the harness.
 */
export interface RecordField {
	label: string;
	value: string;
}

export interface RecordView {
	fields: RecordField[];
	/** Set when a value was cut to fit the cap, saying how much is shown. */
	note: string | null;
}

export type RecordRead =
	| { status: "ok"; view: RecordView }
	| { status: "error"; message: string }
	| { status: "access-ended" }
	| { status: "discarded" };

/** The self-contained handle `fetch` takes: `connection_id/stream:record_id`. */
export function fetchHandle(ref: RecordRef): string {
	const local = `${ref.stream}:${ref.recordId}`;
	return ref.connectionId ? `${ref.connectionId}/${local}` : local;
}

export async function readRecord(
	harness: AskHarness,
	ref: RecordRef,
	signal?: AbortSignal,
): Promise<RecordRead> {
	const result = await harness.readTool(
		"fetch",
		{ id: fetchHandle(ref) },
		signal,
	);
	switch (result.status) {
		case "ok":
			return {
				status: "ok",
				view: buildRecordView(result.structured, harness.limits.maxResultChars),
			};
		case "error":
			return { message: "This record could not be opened.", status: "error" };
		default:
			return result;
	}
}

/** Handles the sheet already shows or links with; listing them again is noise. */
const HANDLE_KEYS = new Set([
	"connection_id",
	"connector_id",
	"connector_key",
	"id",
	"record_id",
	"record_key",
	"stream",
	"title",
	"url",
]);

/**
 * `fetch` returns a document: `text` (the record's text, or its fields as JSON)
 * and `metadata`. Shows the text's fields when it is a JSON object, otherwise
 * the text as one field, then the metadata's plain values. Everything is data,
 * shown as plain text, and the whole is held to `limit` characters.
 */
export function buildRecordView(structured: unknown, limit: number): RecordView {
	const document = asObject(structured) ?? {};
	const fields: RecordField[] = [];
	const text = typeof document.text === "string" ? document.text : "";
	const parsed = parseObject(text);
	if (parsed) {
		addFields(fields, parsed, false);
	} else if (text.length > 0) {
		fields.push({ label: "Text", value: text });
	}
	const metadata = asObject(document.metadata);
	if (metadata) {
		addFields(fields, metadata, true);
	}
	return capFields(fields, limit);
}

function addFields(
	into: RecordField[],
	source: Record<string, unknown>,
	skipHandles: boolean,
) {
	for (const [key, raw] of Object.entries(source)) {
		if (raw === null || raw === undefined || (skipHandles && HANDLE_KEYS.has(key))) {
			continue;
		}
		const value = typeof raw === "string" ? raw : plain(raw);
		if (value.length > 0 && !into.some((f) => f.label === label(key))) {
			into.push({ label: label(key), value });
		}
	}
}

function plain(value: unknown): string {
	if (typeof value === "object") {
		return JSON.stringify(value) ?? "";
	}
	return String(value);
}

function label(key: string): string {
	const spaced = key.replace(/[_-]+/g, " ").trim();
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function asObject(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function parseObject(text: string): Record<string, unknown> | null {
	if (!text.trimStart().startsWith("{")) {
		return null;
	}
	try {
		return asObject(JSON.parse(text));
	} catch {
		return null;
	}
}

function capFields(fields: RecordField[], limit: number): RecordView {
	const total = fields.reduce((sum, f) => sum + f.value.length, 0);
	if (total <= limit) {
		return { fields, note: null };
	}
	const kept: RecordField[] = [];
	let remaining = limit;
	for (const field of fields) {
		if (remaining <= 0) {
			break;
		}
		if (field.value.length <= remaining) {
			kept.push(field);
			remaining -= field.value.length;
			continue;
		}
		let end = remaining;
		const last = field.value.charCodeAt(end - 1);
		if (last >= 0xd8_00 && last <= 0xdb_ff) {
			end -= 1;
		}
		kept.push({ label: field.label, value: `${field.value.slice(0, end)}…` });
		remaining = 0;
	}
	return {
		fields: kept,
		note: `Shortened: ${limit} of ${total} characters shown. Open in Explore to see all of it.`,
	};
}
