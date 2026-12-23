// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What an app reads from `changes_since` after the owner deleted a record whose content is now erased. A feed without
 * a request filter, or with a filter on a field that is kept, says what it said before. A feed whose filter names an
 * erased field cannot say whether it held the record, so its token has expired (Core, "Visibility" and "Cursor expiry").
 */

import assert from "node:assert/strict";
import test from "node:test";
import { loadSchemaFromSource } from "../scripts/migrate-storage/schema.ts";
import { EXPIRED_HISTORY_MESSAGE } from "../server/record-erasure.ts";
import { deleteRecord } from "../server/records.ts";
import {
	BACKENDS,
	type Body,
	type Harness,
	STREAM,
	skipUnavailable,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const IN_WINDOW = "2026-03-01T00:00:00Z";
const BEFORE_WINDOW = "2026-01-01T00:00:00Z";
const WINDOW_START = "2026-02-01T00:00:00Z";
const RARE = "&filter[status]=rare";

function reader(harness: Harness, token: string, query = "") {
	const read = async (since: string) =>
		harness.request(
			`${harness.rsUrl}/v1/streams/${STREAM}/records?changes_since=${encodeURIComponent(since)}${query}`,
			token,
		);
	return {
		read,
		/** A 200 answer: its records as `id`, or `id:removed` for a tombstone, and the token to continue with. */
		async changes(since: string): Promise<{ next: string; seen: string[] }> {
			const { body, status } = await read(since);
			assert.equal(status, 200, JSON.stringify(body));
			assert.equal(body.has_more, false);
			return {
				next: body.next_changes_since,
				seen: body.data.map(entry).sort(),
			};
		},
	};
}

function entry(record: Body["data"][number]): string {
	// A client is not told why a record left: a delete and a filter exit are the same bare tombstone.
	return record.deleted ? `${record.id}:removed` : record.id;
}

function record(
	status: string,
	time = IN_WINDOW,
	body = "text",
): Record<string, unknown> {
	return { body, sortkey: "a", status, time };
}

// The tool reads the table definitions as text and copies only the columns it finds there.
test("moving a database from SQLite to PostgreSQL carries the erased mark", () => {
	for (const name of ["records", "record_changes"]) {
		const table = loadSchemaFromSource().find((entry) => entry.name === name);
		assert.ok(
			table?.columns.some(
				(column) => column.name === "owner_erased_kept_fields",
			),
			name,
		);
	}
});

for (const backend of BACKENDS) {
	test(`a feed without a request filter reports an erased record as before (${backend})`, {
		skip: skipUnavailable(backend),
	}, async () => {
		await withOwnerDeleteHarness(
			backend,
			async (harness) => {
				const plain = reader(harness, (await harness.issueGrant()).token);
				const dated = reader(
					harness,
					(await harness.issueGrant({ since: WINDOW_START })).token,
				);
				await harness.write("edited", record("rare", IN_WINDOW, "first"));
				await harness.write("moved", record("rare"));
				await harness.write("outside", record("rare", BEFORE_WINDOW));
				const early = {
					dated: await dated.changes("beginning"),
					plain: await plain.changes("beginning"),
				};
				assert.deepEqual(early.plain.seen, ["edited", "moved", "outside"]);
				assert.deepEqual(early.dated.seen, ["edited", "moved"]);

				await harness.write("edited", record("rare", IN_WINDOW, "second"));
				const between = await plain.changes(early.plain.next);
				await harness.write("edited", record("rare", IN_WINDOW, "third"));
				await harness.write("moved", record("rare", BEFORE_WINDOW));
				const afterMove = await dated.changes(early.dated.next);
				assert.deepEqual(afterMove.seen, ["edited", "moved:removed"]);

				for (const id of ["edited", "moved", "outside"]) {
					await deleteRecord(harness.target, STREAM, id);
				}

				const all = ["edited:removed", "moved:removed", "outside:removed"];
				assert.deepEqual((await plain.changes(early.plain.next)).seen, all);
				const fromBetween = await plain.changes(between.next);
				assert.deepEqual(fromBetween.seen, all);
				// The date limit still decides: the token from before the move held "moved", the one from after it did not.
				assert.deepEqual((await dated.changes(early.dated.next)).seen, [
					"edited:removed",
					"moved:removed",
				]);
				assert.deepEqual((await dated.changes(afterMove.next)).seen, [
					"edited:removed",
				]);
				assert.deepEqual((await dated.changes("beginning")).seen, []);
				assert.deepEqual((await plain.changes(fromBetween.next)).seen, []);
			},
			{ grants: true },
		);
	});

	test(`a filtered feed restarts once only when it names an erased field (${backend})`, {
		skip: skipUnavailable(backend),
	}, async () => {
		await withOwnerDeleteHarness(
			backend,
			async (harness) => {
				const { token } = await harness.issueGrant();
				const filtered = reader(harness, token, RARE);
				const byDate = reader(
					harness,
					token,
					`&filter[time][gte]=${WINDOW_START}`,
				);
				const datedGrant = (await harness.issueGrant({ since: WINDOW_START }))
					.token;
				const datedFiltered = reader(harness, datedGrant, RARE);
				await harness.write("gone", record("rare"));
				await harness.write("kept", record("rare"));
				await harness.write("old", record("rare", BEFORE_WINDOW));
				const early = {
					byDate: await byDate.changes("beginning"),
					dated: await datedFiltered.changes("beginning"),
					filtered: await filtered.changes("beginning"),
				};
				assert.deepEqual(early.filtered.seen, ["gone", "kept", "old"]);

				// A record outside a grant's date limit was never in that feed, whatever its filter named.
				await deleteRecord(harness.target, STREAM, "old");
				const afterOld = await datedFiltered.changes(early.dated.next);
				assert.deepEqual(afterOld.seen, []);

				await deleteRecord(harness.target, STREAM, "gone");
				for (const feed of [
					filtered.read(early.filtered.next),
					datedFiltered.read(early.dated.next),
				]) {
					const expired = await feed;
					assert.equal(expired.status, 410, JSON.stringify(expired.body));
					assert.equal(expired.body.error.code, "cursor_expired");
					assert.equal(expired.body.error.message, EXPIRED_HISTORY_MESSAGE);
				}
				// The date is kept, so a filter on it still answers.
				assert.deepEqual((await byDate.changes(early.byDate.next)).seen, [
					"gone:removed",
				]);

				const restarted = await filtered.changes("beginning");
				assert.deepEqual(restarted.seen, ["kept"]);
				assert.deepEqual((await filtered.changes(restarted.next)).seen, []);
				await harness.write("kept", record("bulk"));
				assert.deepEqual((await filtered.changes(restarted.next)).seen, [
					"kept:removed",
				]);
			},
			{ grants: true },
		);
	});

	test(`the date fields the record owner's live grants limit by are kept (${backend})`, {
		skip: skipUnavailable(backend),
	}, async () => {
		await withOwnerDeleteHarness(
			backend,
			async (harness) => {
				await harness.issueGrant({ since: WINDOW_START });
				await harness.issueGrant({ since: WINDOW_START });
				const grants = await harness.sql<{
					grant_id: string;
					grant_json: unknown;
				}>(
					"SELECT grant_id, grant_json FROM grants ORDER BY issued_at, grant_id",
				);
				assert.equal(grants.length, 2);
				// One grant limits by another date field; the other is another person's.
				for (const [index, field] of ["sortkey", "status"].entries()) {
					const stored = grants[index]?.grant_json;
					const grant =
						typeof stored === "string"
							? JSON.parse(stored)
							: (stored as Record<string, never>);
					grant.streams[0].time_constraint.field = field;
					await harness.sql(
						"UPDATE grants SET grant_json = ? WHERE grant_id = ?",
						[JSON.stringify(grant), grants[index]?.grant_id],
					);
				}
				await harness.sql(
					"UPDATE grants SET subject_id = 'someone_else' WHERE grant_id = ?",
					[grants[1]?.grant_id],
				);
				await harness.write("gone", record("rare"));
				await deleteRecord(harness.target, STREAM, "gone");
				const [row] = await harness.sql<{ kept: string }>(
					"SELECT owner_erased_kept_fields AS kept FROM records WHERE connector_instance_id = ? AND record_key = 'gone'",
					[harness.instanceId],
				);
				assert.equal(row?.kept, JSON.stringify(["sortkey", "time"]));
			},
			{ grants: true },
		);
	});

	test(`a delete while a feed is being paged serves nothing of the erased record (${backend})`, {
		skip: skipUnavailable(backend),
	}, async () => {
		await withOwnerDeleteHarness(
			backend,
			async (harness) => {
				const { token } = await harness.issueGrant();
				for (const query of ["", RARE]) {
					const first = `p${query.length}a`;
					const second = `p${query.length}b`;
					await harness.write(first, record("rare"));
					await harness.write(second, record("rare"));
					const session = `&order=asc${query}`;
					const start = await reader(harness, token, session).changes(
						"beginning",
					);
					await harness.write(first, record("rare", IN_WINDOW, "edit"));
					await harness.write(second, record("rare", IN_WINDOW, "edit"));
					const url = `${harness.rsUrl}/v1/streams/${STREAM}/records?changes_since=${encodeURIComponent(start.next)}${session}&limit=1`;
					const page = await harness.request(url, token);
					assert.equal(page.status, 200, JSON.stringify(page.body));
					assert.deepEqual(page.body.data.map(entry), [first]);
					await deleteRecord(harness.target, STREAM, second);
					const rest = await harness.request(
						`${url}&cursor=${encodeURIComponent(page.body.next_cursor)}`,
						token,
					);
					if (query) {
						assert.equal(rest.status, 410, JSON.stringify(rest.body));
						continue;
					}
					assert.equal(rest.status, 200, JSON.stringify(rest.body));
					assert.deepEqual(rest.body.data, []);
					const next = await reader(harness, token, session).changes(
						rest.body.next_changes_since,
					);
					assert.deepEqual(next.seen, [`${second}:removed`]);
				}
			},
			{ grants: true },
		);
	});
}
