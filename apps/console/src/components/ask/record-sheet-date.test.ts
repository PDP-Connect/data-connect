// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

// A viewer west of UTC: the zone is set before anything formats a date.
process.env.TZ = "America/New_York";

test("a record just after midnight UTC reads as the viewer's own day, once, in the sheet", async () => {
	const { buildRecordView } = await import("../../lib/ask/records/read-record.ts");
	const { recordRowText } = await import("./record-row-text.ts");
	const view = buildRecordView(
		{
			text: JSON.stringify({
				source_created_at: "2026-10-01T01:52:25.210Z",
				subreddit: "privacy",
			}),
		},
		6000,
		{ consent_time_field: null, cursor_field: "source_created_at" },
	);
	const { line } = recordRowText({
			connectionId: "cin_a",
			connectorId: "reddit",
			href: "/explore",
			preview: { kind: "generic", title: "A post" },
			recordId: "p1",
			source: "Reddit",
			stream: "posts",
		}, view.displayAt, { language: "en-US", now: Date.UTC(2027, 0, 5) });
	// 01:52 UTC on 1 October is 21:52 on 30 September in New York.
	assert.match(line, /Sep\u00a030,\u00a02026/);
	assert.doesNotMatch(line, /Oct\u00a01,\u00a02026/);
	// The same instant is not listed again among the fields, in another zone.
	assert.equal(view.data.source_created_at, undefined);
});
