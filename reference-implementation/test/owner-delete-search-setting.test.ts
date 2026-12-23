// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * SQLite's full-text index rewrites each removed term in place (`secure-delete`), which keeps a deleted record's words
 * off disk but takes seconds when a whole stream goes. It is on for single records and off only while a whole stream is
 * removed, inside that removal's transaction.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { deleteAllRecords } from "../server/records.ts";
import {
	type Harness,
	ownerClient,
	STREAM,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const TIME = "2026-03-01T00:00:00Z";

function line(id: string, body: string) {
	return JSON.stringify({
		data: { body, id, sortkey: "a", time: TIME },
		key: id,
	});
}

async function setting(harness: Harness): Promise<number> {
	const [row] = await harness.sql<{ v: number }>(
		"SELECT v FROM lexical_search_index_config WHERE k = 'secure-delete'",
	);
	return Number(row?.v);
}

/** Whether the index's own segments still spell `term`. */
async function segmentsHold(harness: Harness, term: string): Promise<boolean> {
	const blocks = await harness.sql<{ block: Buffer | null }>(
		"SELECT block FROM lexical_search_index_data",
	);
	return blocks.some((row) => row.block?.includes(term));
}

test("removing a whole stream does not rewrite the full-text index term by term (sqlite)", async () => {
	await withOwnerDeleteHarness("sqlite", async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1", "zq2qxvbulkterm"), line("r2", "other words")]);
		await harness.drain();
		assert.equal(await setting(harness), 1);

		await deleteAllRecords(harness.target, STREAM);
		assert.equal(await setting(harness), 1, "left on again");
		assert.equal(
			await segmentsHold(harness, "zq2qxvbulkterm"),
			true,
			"it was off during the removal",
		);

		// One record's delete still takes its words out of the segments.
		await app.sync([line("r3", "zq5qxvsingleterm")]);
		await harness.drain();
		assert.equal(await segmentsHold(harness, "zq5qxvsingleterm"), true);
		assert.equal(await app.delete("r3"), 204);
		await harness.drain();
		assert.equal(await segmentsHold(harness, "zq5qxvsingleterm"), false);
	});
});

test("a stream removal that fails in the full-text index leaves it as it was (sqlite)", async () => {
	await withOwnerDeleteHarness("sqlite", async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1", "zq8qxvkeptterm")]);
		await harness.drain();
		await harness.sql(
			"CREATE TRIGGER fail_meta_delete BEFORE DELETE ON lexical_search_meta BEGIN SELECT RAISE(ABORT, 'injected'); END",
		);
		await assert.rejects(
			() => deleteAllRecords(harness.target, STREAM),
			/injected/,
		);
		await harness.sql("DROP TRIGGER fail_meta_delete");

		assert.equal(await setting(harness), 1);
		const [indexed] = await harness.sql<{ n: number }>(
			"SELECT COUNT(*) AS n FROM lexical_search_index WHERE record_key = 'r1'",
		);
		assert.ok(
			Number(indexed?.n) > 0,
			"the index rows were rolled back with the setting",
		);
	});
});
