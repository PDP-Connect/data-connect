// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { parseExplorerPeekParam } from "@pdpp/operator-ui/components/views/explorer-utils";
import { createAskHarness } from "../harness/harness.ts";
import { realServerTransport } from "../harness/testing/real-server.ts";
import { createScriptedModel } from "../harness/testing/scripted-model.ts";
import { extractRecordRefs } from "./record-refs.ts";

test("a search result becomes openable rows that keep connector, connection, stream and record id", async () => {
	const rs = (async () =>
		Response.json({
			hits: [
				{
					connection_id: "cin/a",
					connector_key: "amazon",
					display_name: "Amazon",
					id: "o:1",
					stream: "orders",
					title: "Melitta filters",
				},
			],
			object: "list",
		})) as unknown as typeof fetch;
	const { model } = createScriptedModel([
		{ calls: [{ arguments: { q: "filters" }, name: "search" }] },
		{ text: ["ok"] },
	]);
	const harness = createAskHarness({
		model,
		settings: () => ({ thinking: false }),
		transport: { fetch: realServerTransport(rs), url: "/mcp" },
	});
	let step: { structured?: unknown } | undefined;
	for await (const exchange of harness.ask("q")) {
		step = exchange.parts.find((p) => p.type === "tool");
	}
	const [ref] = extractRecordRefs(step?.structured);
	assert.ok(ref);
	assert.equal(ref.preview?.title, "Melitta filters");
	assert.equal(ref.source, "Amazon");
	const peek = new URL(ref.href, "https://x.test").searchParams.get("peek");
	assert.deepEqual(parseExplorerPeekParam(peek), {
		connectionId: "cin/a",
		connectorId: "amazon",
		recordId: "o:1",
		stream: "orders",
	});
});

test("rows carry the date when the record has one and skip things that are not records", () => {
	const refs = extractRecordRefs({
		data: {
			data: [
				{
					connection_id: "c",
					connector_key: "k",
					data: { title: "T" },
					created_at: "2026-11-12T10:00:00Z",
					record_key: "r1",
					stream: "s",
				},
			],
		},
		results: [{ id: "bare", title: "no connector or stream" }],
	});
	assert.equal(refs.length, 1);
	assert.equal(refs[0]?.displayAt, "2026-11-12T10:00:00Z");
	assert.equal(refs[0]?.preview?.title, "T");
});

test("the server's own '<source> / <stream> / <time>' name is not taken for a title", () => {
	const [ref] = extractRecordRefs({
		results: [
			{
				connection_id: "c",
				connector_key: "hearth",
				data: { item: "Coffee filters" },
				display_name: "Hearth",
				record_key: "o1",
				stream: "orders",
				title: "Hearth / orders / 2026-11-29T21:31:28.455Z",
			},
		],
	});
	assert.ok(ref);
	assert.equal(ref.preview?.title, undefined);
	assert.equal(ref.preview?.fields?.[0]?.value, "Coffee filters");
});

test("a hit with no title of its own shows its snippet, without the search highlight, as the title", () => {
	const [ref] = extractRecordRefs({
		structuredContent: {
			results: [
				{
					connector_key: "reddit",
					record_key: "p1",
					snippet: "I built a <mark>protocol</mark>\n in 30 days",
					stream: "posts",
					title: "reddit / posts / 2026-11-15T23:02:18.061Z",
				},
			],
		},
	});
	assert.equal(ref?.preview?.title, "I built a protocol in 30 days");
});
