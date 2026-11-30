// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatRecordFieldValue } from "@pdpp/display";
import type { AskHarness } from "../harness/harness.ts";
import { pickSemanticTimestamp } from "../../../app/(console)/lib/semantic-timestamp.ts";
import type { RecordRef } from "./record-refs.ts";

/**
 * Reads one record for the record sheet, through the harness's guarded read
 * path with the server's `fetch` tool. Like record-refs, this is DataConnect-
 * aware code kept out of the harness.
 */
export interface RecordView {
	/** False when the stream's schema could not be read, so its declared time field is unknown and no date is shown; true when it was read (a stream that declares no time field has none). */
	dateChecked: boolean;
	/** The readable fields by name, for Explore's record body to label and lay out. */
	data: Record<string, string>;
	/** The record's own time as the server wrote it (ISO), when `fetch` returned one. */
	displayAt: string | null;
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
	const [result, schema] = await Promise.all([
		harness.readTool("fetch", { id: fetchHandle(ref) }, signal),
		harness.readTool(
			"schema",
			{
				stream: ref.stream,
				...(ref.connectionId ? { connection_id: ref.connectionId } : {}),
			},
			signal,
		),
	]);
	switch (result.status) {
		case "ok":
			return {
				status: "ok",
				view: {
					...buildRecordView(
						result.structured,
						harness.limits.maxResultChars,
						schema.status === "ok" ? declaredTimeField(schema.structured) : null,
					),
					dateChecked: schema.status === "ok",
				},
			};
		case "error":
			return { message: "This record could not be opened.", status: "error" };
		default:
			return result;
	}
}

/** Handles and bookkeeping the sheet already shows or has no use for; listing them again is noise. */
const HIDDEN_KEYS = new Set([
	"connection_id",
	"connector_id",
	"connector_key",
	"emitted_at",
	"id",
	"object",
	"record_id",
	"record_key",
	"stream",
	"title",
	"url",
]);
const IDENTIFIER_FIELD = /(?:^|[_\s-])id$|Id$/;

/**
 * `fetch` returns a document: `text` (the record's text, or its fields as JSON)
 * and `metadata`. Shows the text's fields when it is a JSON object, otherwise
 * the text as one field, then the metadata's plain values. Values read as
 * Explore reads them (lists joined, numbers grouped), everything is data shown
 * as plain text, and the whole is held to `limit` characters.
 */
/** The time fields a stream declares, in the shape the record page hands to the shared date function. */
export interface DeclaredTimeFields {
	consent_time_field: string | null;
	cursor_field: string | null;
}

/** The time fields the stream declares, as Explore reads them from the manifest. */
export function declaredTimeField(
	schema: unknown,
	depth = 0,
): DeclaredTimeFields | null {
	if (depth > 4 || schema === null || typeof schema !== "object") {
		return null;
	}
	const object = schema as Record<string, unknown>;
	const named = (key: string) => {
		const field = object[key];
		return typeof field === "string" && field.length > 0 ? field : null;
	};
	const consent = named("consent_time_field");
	const cursor = named("cursor_field");
	if (consent || cursor) {
		return { consent_time_field: consent, cursor_field: cursor };
	}
	for (const child of Object.values(object)) {
		const found = declaredTimeField(child, depth + 1);
		if (found) {
			return found;
		}
	}
	return null;
}

export function buildRecordView(
	structured: unknown,
	limit: number,
	declared: DeclaredTimeFields | null = null,
): RecordView {
	const document = asObject(structured) ?? {};
	const data: Record<string, string> = {};
	const text = typeof document.text === "string" ? document.text : "";
	const parsed = parseObject(text);
	if (parsed) {
		addFields(data, parsed);
	} else if (text.length > 0) {
		data.text = text;
	}
	const metadata = asObject(document.metadata);
	if (metadata) {
		addFields(data, metadata);
	}
	// The record page's own rule: the stream's declared time field, shown once (in the header), never beside the fields.
	const semantic = pickSemanticTimestamp(
		declared,
		{ ...metadata, ...parsed },
	);
	if (semantic) {
		delete data[semantic.field];
	}
	return capFields(data, limit, semantic?.value ?? null);
}

function addFields(into: Record<string, string>, source: Record<string, unknown>) {
	for (const [key, raw] of Object.entries(source)) {
		if (
			raw === null ||
			raw === undefined ||
			HIDDEN_KEYS.has(key) ||
			IDENTIFIER_FIELD.test(key) ||
			key in into
		) {
			continue;
		}
		const formatted = formatRecordFieldValue(raw, key, undefined);
		const value =
			formatted?.kind === "plain"
				? formatted.text
				: typeof raw === "string"
					? raw
					: plain(raw);
		if (value.length > 0) {
			into[key] = value;
		}
	}
}

function plain(value: unknown): string {
	if (typeof value === "object") {
		return JSON.stringify(value) ?? "";
	}
	return String(value);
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

function capFields(
	data: Record<string, string>,
	limit: number,
	displayAt: string | null,
): RecordView {
	const total = Object.values(data).reduce((sum, v) => sum + v.length, 0);
	if (total <= limit) {
		return { data, dateChecked: true, displayAt, note: null };
	}
	const kept: Record<string, string> = {};
	let remaining = limit;
	for (const [key, value] of Object.entries(data)) {
		if (remaining <= 0) {
			break;
		}
		if (value.length <= remaining) {
			kept[key] = value;
			remaining -= value.length;
			continue;
		}
		let end = remaining;
		const last = value.charCodeAt(end - 1);
		if (last >= 0xd8_00 && last <= 0xdb_ff) {
			end -= 1;
		}
		kept[key] = `${value.slice(0, end)}…`;
		remaining = 0;
	}
	return {
		data: kept,
		dateChecked: true,
		displayAt,
		note: `Shortened: ${limit} of ${total} characters shown. Open in Explore to see all of it.`,
	};
}
