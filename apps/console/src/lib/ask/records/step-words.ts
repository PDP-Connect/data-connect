// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ToolStep } from "../harness/exchange.ts";
import { extractRecordRefs } from "./record-refs.ts";

const text = (value: unknown): string | null =>
	typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const argument = (step: ToolStep, name: string): string | null =>
	step.arguments && typeof step.arguments === "object"
		? text((step.arguments as Record<string, unknown>)[name])
		: null;

const REASON_CHARS = 160;

/** What a tool call is doing, in the words a person would use. The raw call stays in the opened row. */
export function stepWords(step: ToolStep): string {
	const stream = argument(step, "stream");
	switch (step.name) {
		case "search": {
			const q = argument(step, "q");
			return q ? `Searching for "${q}"` : "Searching your records";
		}
		case "query_records":
			return stream ? `Listing ${stream} records` : "Listing records";
		case "aggregate":
			return stream ? `Counting ${stream} records` : "Counting records";
		case "schema":
			return stream
				? `Checking what ${stream} holds`
				: "Checking what your records hold";
		case "fetch":
			return "Opening a record";
		case "read_record_field":
			return "Reading part of a record";
		default:
			return `Using ${step.name}`;
	}
}

/** The error's own reason, one sentence: its `message` field, else its `code` or `type`, else the plain text itself. The rest of a message is advice for the model. */
function failureReason(step: ToolStep): string | null {
	const raw = step.text?.trim();
	if (!raw) {
		return null;
	}
	let said: string | null = raw;
	try {
		const body: unknown = JSON.parse(raw);
		if (body && typeof body === "object") {
			const fields = body as Record<string, unknown>;
			said = text(fields.message) ?? text(fields.code) ?? text(fields.type);
		}
	} catch {
		// Not JSON: the text is already the reason.
	}
	if (!said) {
		return null;
	}
	const first = said.match(/^[\s\S]*?[.!?](?=\s|$)/)?.[0] ?? said;
	return first.length > REASON_CHARS ? `${first.slice(0, REASON_CHARS)}…` : first;
}

/** What came back, in plain words, once the call is done; null while it runs. */
export function resultWords(step: ToolStep): string | null {
	if (step.status === "running") {
		return null;
	}
	if (step.isError) {
		const reason = failureReason(step);
		return reason ? `Failed: ${reason}` : "Failed";
	}
	const found = extractRecordRefs(step.structured).length;
	if (found > 0) {
		return `${found} ${found === 1 ? "record" : "records"} found`;
	}
	return step.text && step.text.length > 0 ? "Done" : "Nothing came back";
}
