// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// 7a8258edef ("show every record of one kind as its own row"): this page already
// chooses one source and one kind, so records that share a date heading must NOT
// fold into one run row. Render the real page with module mocks (the same
// harness as `data-sources/[connector]/[stream]/page.params.behavior.test.ts`)
// and give it records that WOULD have been folded: untitled records of one
// stream on one day, the shape `explore-kind-chosen.test.tsx` uses. A
// source-text grep could pass through a harmless refactor (a class rename, a
// rewrite) while the grouping silently returned; this pins the rendered rows.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
	namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers({ "accept-language": "de-DE" }) },
});
mock.module(
	new URL(
		"../../../components/recordroom-shell-with-palette.tsx",
		import.meta.url,
	).href,
	{
		namedExports: {
			RecordroomShellWithPalette: ({
				children,
			}: {
				children: React.ReactNode;
			}) => React.createElement("div", null, children),
		},
	},
);
mock.module(new URL("../../connection-route.ts", import.meta.url).href, {
	namedExports: {
		connectorInstanceIdForConnection: () => null,
		resolveConnectionForRecordsRoute: async () => ({
			collection_report: [],
			connection_id: "cin_1",
			connector_display_name: "ChatGPT work profile",
			connector_id: "chatgpt",
			last_run: null,
			stream_records: [],
		}),
	},
});

// Records with no human title text: each would read "Messages from <date>", so
// the old date-heading grouping (groupDateFallbackRuns) folded all of them into
// a single run row ("3 messages from ChatGPT work profile").
function untitledRecord(recordId: string, displayAt: string) {
	return {
		connection_id: "cin_1",
		data: { score: 892 },
		emitted_at: displayAt,
		id: recordId,
		instance_id: "cin_1",
		object: "record",
		stream: "messages",
	};
}

const RECORDS = [
	untitledRecord("msg_a", "2026-07-01T10:00:00.000Z"),
	untitledRecord("msg_b", "2026-07-01T09:00:00.000Z"),
	untitledRecord("msg_c", "2026-07-01T08:00:00.000Z"),
];
const PURCHASE = {
	...untitledRecord("purchase", "2026-07-01T10:00:00.000Z"),
	data: { description: "Furniture", amount: 4381200, quantity: 15000 },
	stream: "purchases",
};

mock.module(new URL("../../../lib/rs-client.ts", import.meta.url).href, {
	namedExports: {
		computeDefaultColumns: () => [],
		deriveAllColumns: (rows: typeof PURCHASE[]) => Object.keys(rows[0]?.data ?? {}),
		// Replica of rs-client's timestamp formatting for the evidence row.
		formatTimestamp: (iso: string | null | undefined) =>
			iso ? iso.replace("T", " ").replace(/\.\d+/, "Z") : "",
		getStreamMetadata: async (_connector: string, stream: string) => stream === "purchases" ? {
			field_capabilities: {
				description: { role: "primary-title" },
				amount: { role: "amount", type: "currency_milliunits" },
				quantity: { schema: { type: "integer" } },
			},
		} : null,
		queryRecords: async (_connector: string, stream: string) => ({
			data: stream === "purchases" ? [PURCHASE] : RECORDS,
			has_more: false,
			next_cursor: undefined,
			object: "list",
			warnings: [],
		}),
		readConnectorManifests: async () => ({
			manifests: [],
			unreadableConnectorIds: [],
		}),
		resolveSelectedColumns: (_selected: string, columns: string[]) => ({ columns, mode: "default" }),
		stringifyCell: String,
		truncate: String,
	},
});

test("the stream preview and both table layouts format fields in the request language", async () => {
	const { default: Page } = await import("../../../data-sources/[connector]/[stream]/page.tsx");
	const element = await Page({
		params: Promise.resolve({ connector: "cin_1", stream: "purchases" }),
		searchParams: Promise.resolve({ view: "table" }),
	});
	const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { replace: () => undefined } as never }, element));
	assert.equal(html.match(/>4\.381,20</g)?.length ?? 0, 3, "money appears in the preview and both table layouts");
	assert.equal(html.match(/>15\.000</g)?.length ?? 0, 2, "typed whole numbers are grouped in both table layouts");
});
mock.module(new URL("../../../lib/show-on-today.ts", import.meta.url).href, {
	namedExports: {
		readTodayKindChoices: async () => ({ hidden: [], state: "ready" }),
	},
});

test("every untitled record of one stream on one day renders as its own row", async () => {
	const { default: Page } = await import(
		"../../../data-sources/[connector]/[stream]/page.tsx"
	);
	const element = await Page({
		params: Promise.resolve({ connector: "cin_1", stream: "messages" }),
		searchParams: Promise.resolve({}),
	});
	const html = renderToStaticMarkup(element);

	// The folded run row is gone: the old grouping rendered one
	// <details class="rr-g-run"> with the records nested behind "Show them".
	assert.doesNotMatch(
		html,
		/rr-g-run/,
		"untitled same-day records must not fold into a run row",
	);
	assert.doesNotMatch(
		html,
		/3 messages from/,
		"the folded run row's group label is gone",
	);

	// Each record is its own top-level list row...
	assert.equal(
		html.match(/<li class="py-2"/g)?.length,
		RECORDS.length,
		"each record renders its own row",
	);
	// ...and each record's own link target renders exactly once.
	for (const record of RECORDS) {
		const hrefs = html.match(
			new RegExp(`href="/data-sources/cin_1/messages/${record.id}"`, "g"),
		);
		assert.equal(
			hrefs?.length ?? 0,
			1,
			`record ${record.id} links to its own page exactly once`,
		);
	}
});
