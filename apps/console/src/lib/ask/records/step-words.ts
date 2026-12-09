// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "@pdpp/display/plain-words";
import type { ToolStep } from "../harness/exchange.ts";
import { failureSentence } from "../harness/failure-words.ts";
import { extractRecordRefs } from "./record-refs.ts";

const text = (value: unknown): string | null =>
	typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const argument = (step: ToolStep, name: string): string | null =>
	step.arguments && typeof step.arguments === "object"
		? text((step.arguments as Record<string, unknown>)[name])
		: null;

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
			return "Reading your records";
	}
}

/** What came back, in plain words, once the call is done; null while it runs. */
export function resultWords(step: ToolStep): string | null {
	if (step.status === "running") {
		return null;
	}
	if (step.status === "not-run") {
		return "Not run: the question ended before this step.";
	}
	if (step.isError) {
		return failureSentence(step.failureCode ?? "unknown");
	}
	const found = extractRecordRefs(step.structured).length;
	if (found > 0) {
		return `${countWords(found, { one: "record", other: "records" }, "en-US")} found`;
	}
	return step.text && step.text.length > 0 ? "Done" : "Nothing came back";
}
