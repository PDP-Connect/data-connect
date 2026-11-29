// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { createAskHarness } from "../harness/harness.ts";
import { realServerTransport } from "../harness/testing/real-server.ts";
import { createScriptedModel } from "../harness/testing/scripted-model.ts";
import { buildRecordView, fetchHandle, readRecord } from "./read-record.ts";
import type { RecordRef } from "./record-refs.ts";

const ref: RecordRef = {
	connectionId: "cin_a",
	connectorId: "amazon",
	date: null,
	href: "/explore?peek=x",
	recordId: "o1",
	source: "Amazon",
	stream: "orders",
	title: "Melitta filters",
};

test("the handle is the self-contained form fetch takes", () => {
	assert.equal(fetchHandle(ref), "cin_a/orders:o1");
	assert.equal(fetchHandle({ ...ref, connectionId: null }), "orders:o1");
});

test("fields come from the document's JSON text, then its plain metadata, without handles", () => {
	const view = buildRecordView(
		{
			metadata: { connection_id: "cin_a", currency: "USD", nested: { a: 1 } },
			text: JSON.stringify({
				item: "Filters",
				order_date: "Nov 12",
				qty: 2,
				gone: null,
			}),
		},
		6000,
	);
	assert.deepEqual(view, {
		fields: [
			{ label: "Item", value: "Filters" },
			{ label: "Order date", value: "Nov 12" },
			{ label: "Qty", value: "2" },
			{ label: "Currency", value: "USD" },
			{ label: "Nested", value: '{"a":1}' },
		],
		note: null,
	});
});

test("plain document text is one Text field; a long one is cut with the note", () => {
	assert.deepEqual(buildRecordView({ text: "Hello there" }, 100).fields, [
		{ label: "Text", value: "Hello there" },
	]);
	const view = buildRecordView(
		{ text: JSON.stringify({ a: "x".repeat(50), b: "y".repeat(50) }) },
		60,
	);
	assert.equal(view.fields.length, 2);
	assert.equal(view.fields[0]?.value, "x".repeat(50));
	assert.equal(view.fields[1]?.value, `${"y".repeat(10)}…`);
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
		assert.ok(read.view.fields.length > 0);
		assert.ok(
			read.view.fields.some((f) => /Filters, 100 count/.test(f.value)),
			JSON.stringify(read.view.fields),
		);
	}
});
