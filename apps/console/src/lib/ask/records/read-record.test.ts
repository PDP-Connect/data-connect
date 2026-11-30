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
	displayAt: null,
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
				order_date: "Nov 12",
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
			order_date: "Nov 12",
			qty: "2",
			tags: "a, b",
		},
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

test("the display date is the first valid one: metadata display_at beats a payload date, and non-dates are skipped", () => {
	const view = buildRecordView(
		{
			metadata: { display_at: "2026-11-29T21:31:28.455Z" },
			text: JSON.stringify({ created_at: "2020-01-01T00:00:00Z", date: "n/a" }),
		},
		6000,
	);
	assert.equal(view.displayAt, "2026-11-29T21:31:28.455Z");
	const skipped = buildRecordView(
		{
			metadata: { emitted_at: "soon" },
			text: JSON.stringify({ date: "see notes", created_at: "2026-03-04" }),
		},
		6000,
	);
	assert.equal(skipped.displayAt, "2026-03-04");
	assert.equal(
		buildRecordView({ text: JSON.stringify({ date: "n/a" }) }, 6000).displayAt,
		null,
	);
});

test("metadata wins across fields: a valid metadata date beats a higher-priority valid payload date", () => {
	const view = buildRecordView(
		{
			metadata: { created_at: "2026-11-01T00:00:00Z" },
			text: JSON.stringify({ display_at: "2020-01-01T00:00:00Z" }),
		},
		6000,
	);
	assert.equal(view.displayAt, "2026-11-01T00:00:00Z");
});

test("a reddit-shaped record shows its source date, never the ingest time", () => {
	const structured = {
		metadata: { emitted_at: "2026-11-30T09:44:00.000Z" },
		text: JSON.stringify({ source_created_at: "2026-10-01T01:52:25.210Z", title: "Post" }),
	};
	assert.equal(
		buildRecordView(structured, 6000).displayAt,
		"2026-10-01T01:52:25.210Z",
	);
	assert.equal(
		buildRecordView({ metadata: { emitted_at: "2026-11-30T09:44:00.000Z" }, text: "{}" }, 6000)
			.displayAt,
		null,
	);
});

test("the stream's declared time field wins over the fallback list", () => {
	const structured = {
		text: JSON.stringify({
			created_at: "2020-01-01T00:00:00Z",
			listened_on: "2026-05-06T07:08:09Z",
		}),
	};
	assert.equal(
		buildRecordView(structured, 6000, "listened_on").displayAt,
		"2026-05-06T07:08:09Z",
	);
});

test("the declared time field comes from the stream's schema", () => {
	assert.equal(
		declaredTimeField({ streams: [{ cursor_field: "source_created_at", name: "posts" }] }),
		"source_created_at",
	);
	assert.equal(declaredTimeField({ streams: [{ name: "posts" }] }), null);
	assert.equal(declaredTimeField(null), null);
});

test("a declared ingest field is never the date, and a declared field in the record beats a metadata date", () => {
	assert.equal(
		buildRecordView(
			{
				metadata: { emitted_at: "2026-11-30T09:44:00.000Z" },
				text: JSON.stringify({ emitted_at: "2026-11-30T09:44:00.000Z" }),
			},
			6000,
			"emitted_at",
		).displayAt,
		null,
	);
	assert.equal(
		buildRecordView(
			{
				metadata: { date: "2026-11-01" },
				text: JSON.stringify({ listened_on: "2026-05-06T07:08:09Z" }),
			},
			6000,
			"listened_on",
		).displayAt,
		"2026-05-06T07:08:09Z",
	);
});
