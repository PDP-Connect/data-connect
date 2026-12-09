// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { createAskHarness } from "../harness/harness.ts";
import { realServerTransport } from "../harness/testing/real-server.ts";
import { createScriptedModel } from "../harness/testing/scripted-model.ts";
import {
	buildRecordView,
	declaredTimeField,
	fetchHandle,
	readRecord,
} from "./read-record.ts";
import type { RecordRef } from "./record-refs.ts";

const ref: RecordRef = {
	connectionId: "cin_a",
	connectorId: "amazon",
	href: "/explore?peek=x",
	preview: { kind: "generic", title: "Melitta filters" },
	recordId: "o1",
	source: "Amazon",
	stream: "orders",
};

test("the handle is the self-contained form fetch takes", () => {
	assert.equal(fetchHandle(ref), "cin_a/orders:o1");
	assert.equal(fetchHandle({ ...ref, connectionId: null }), "orders:o1");
});

test("fields come from the document's JSON text, then its plain metadata, without handles, ids or bookkeeping", () => {
	const view = buildRecordView(
		{
			metadata: {
				connection_id: "cin_a",
				currency: "USD",
				emitted_at: "2026-11-29T21:31:28.455Z",
				nested: { a: 1 },
				object: "record",
			},
			text: JSON.stringify({
				item: "Filters",
				order_date: "Nov\u00a012",
				order_id: "o-1",
				qty: 2,
				tags: ["a", "b"],
				gone: null,
			}),
		},
		6000,
	);
	assert.deepEqual(view, {
		data: {
			currency: "USD",
			item: "Filters",
			nested: '{"a":1}',
			order_date: "Nov\u00a012",
			qty: "2",
			tags: "a, b",
		},
		dateChecked: true,
		displayAt: null,
		note: null,
	});
});

test("plain document text is one text field; a long one is cut with the note", () => {
	assert.deepEqual(buildRecordView({ text: "Hello there" }, 100).data, {
		text: "Hello there",
	});
	const view = buildRecordView(
		{ text: JSON.stringify({ a: "x".repeat(50), b: "y".repeat(50) }) },
		60,
	);
	assert.deepEqual(view.data, {
		a: "x".repeat(50),
		b: `${"y".repeat(10)}…`,
	});
	assert.match(view.note ?? "", /^Shortened: 60 of 100 characters shown\./);
});

test("against the real server: one fetch with the handle returns the record's fields", async () => {
	const seen: string[] = [];
	const rsFetch = (async (input: string | URL | Request) => {
		const url = new URL(input.toString());
		seen.push(`${url.pathname}${url.search}`);
		return new Response(
			JSON.stringify({
				connection_id: "cin_a",
				data: {
					item: "Melitta No. 4",
					price: "$8.49",
					summary: "Filters, 100 count",
				},
				id: "o1",
				stream: "orders",
			}),
			{ headers: { "content-type": "application/json" } },
		);
	}) as typeof fetch;
	const harness = createAskHarness({
		model: createScriptedModel([{ text: ["x"] }]).model,
		settings: () => ({ thinking: false }),
		transport: { fetch: realServerTransport(rsFetch), url: "/mcp" },
	});
	const read = await readRecord(harness, ref);
	assert.equal(read.status, "ok");
	assert.equal(
		seen.filter((p) => p.startsWith("/v1/streams/orders/records/o1")).length,
		1,
	);
	if (read.status === "ok") {
		assert.ok(Object.keys(read.view.data).length > 0);
		assert.ok(
			Object.values(read.view.data).some((v) => /Filters, 100 count/.test(v)),
			JSON.stringify(read.view.data),
		);
	}
});

test("a record's date is the stream's declared field, picked by the record page's own function, and shown once", () => {
	const view = buildRecordView(
		{
			metadata: { emitted_at: "2026-11-30T09:44:00.000Z" },
			text: JSON.stringify({
				source_created_at: "2026-10-01T01:52:25.210Z",
				subreddit: "privacy",
			}),
		},
		6000,
		{ consent_time_field: null, cursor_field: "source_created_at" },
	);
	assert.equal(view.displayAt, "2026-10-01T01:52:25.210Z");
	// Not repeated among the fields, where another rule could write it as the day before.
	assert.equal(view.data.source_created_at, undefined);
	assert.equal(view.data.subreddit, "privacy");
});

test("with no declared field there is no date, whatever the record carries", () => {
	const structured = {
		metadata: { emitted_at: "2026-11-30T09:44:00.000Z" },
		text: JSON.stringify({ created_at: "2026-10-01T01:52:25Z" }),
	};
	assert.equal(buildRecordView(structured, 6000).displayAt, null);
});

test("zero-shaped dates are not a date", () => {
	assert.equal(
		buildRecordView({ text: JSON.stringify({ played_at: "0001-01-01T00:00:00Z" }) }, 6000, { consent_time_field: null, cursor_field: "played_at" }).displayAt,
		null,
	);
});

function recordHarness(schemaWorks: boolean) {
	const rsFetch = (async (input: string | URL | Request) => {
		const url = new URL(input.toString());
		if (!url.pathname.startsWith("/v1/streams/orders/records/")) {
			return schemaWorks
				? new Response(
						JSON.stringify({ name: "orders", record_count: 1 }),
						{ headers: { "content-type": "application/json" } },
					)
				: new Response("down", { status: 500 });
		}
		return new Response(
			JSON.stringify({
				connection_id: "cin_a",
				data: { item: "Melitta No. 4" },
				id: "o1",
				stream: "orders",
			}),
			{ headers: { "content-type": "application/json" } },
		);
	}) as typeof fetch;
	return createAskHarness({
		model: createScriptedModel([{ text: ["x"] }]).model,
		settings: () => ({ thinking: false }),
		transport: { fetch: realServerTransport(rsFetch), url: "/mcp" },
	});
}

test("when the stream's schema cannot be read the view says the date was not checked; when it reads and declares no time field, it was checked", async () => {
	const failed = await readRecord(recordHarness(false), ref);
	assert.equal(failed.status, "ok");
	if (failed.status === "ok") {
		assert.equal(failed.view.dateChecked, false);
		assert.equal(failed.view.displayAt, null);
	}
	const undeclared = await readRecord(recordHarness(true), ref);
	assert.equal(undeclared.status, "ok");
	if (undeclared.status === "ok") {
		assert.equal(undeclared.view.dateChecked, true);
		assert.equal(undeclared.view.displayAt, null);
	}
});

test("Chat and the record page get the same date from the same stream declaration, including a declared emitted_at and a consent field with no value", async () => {
	const { pickSemanticTimestamp } = await import(
		"../../../app/(console)/lib/semantic-timestamp.ts"
	);
	const cases = [
		// The platform honours what a stream declares, as the record page does.
		{ declared: { cursor_field: "emitted_at" }, data: { emitted_at: "2026-11-30T09:44:00.000Z" } },
		// A declared consent field that is empty falls back to the cursor field.
		{
			declared: { consent_time_field: "posted_at", cursor_field: "edited_at" },
			data: { edited_at: "2026-10-01T01:52:25.210Z", posted_at: "" },
		},
	];
	for (const { declared, data } of cases) {
		const fields = declaredTimeField({ stream: { ...declared } });
		const view = buildRecordView({ text: JSON.stringify(data) }, 6000, fields);
		const sheet = pickSemanticTimestamp(declared, data);
		assert.ok(sheet);
		assert.equal(view.displayAt, sheet.value);
	}
});
