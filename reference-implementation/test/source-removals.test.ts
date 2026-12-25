// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When a source removes most of a list, the owner is told and can bring the records back. The numbers in the test
 * names are those of the design (row #177). Everything runs on SQLite, and on PostgreSQL when a test server is there.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import {
	deleteAllRecords,
	deleteAllRecordsForConnector,
	deleteRecord,
	ingestRecord,
	ingestRecords,
} from "../server/records.ts";
import {
	__setBringBackPhaseHookForTest,
	bringBackRemovals,
	type ListedRemoval,
	noticeSpans,
	pruneOldSourceRemovals,
	type RemovalNotice,
	syncStartAt,
} from "../server/source-removals.ts";
import {
	BACKENDS,
	type Harness,
	OTHER_STREAM,
	skipUnavailable,
	STREAM,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const DAY_MS = 86_400_000;
const LONG_AGO = new Date(Date.now() - 60 * DAY_MS).toISOString();
const SOURCE_TIME = "2026-01-02T03:04:05.000Z";
const REMOVAL_TIME = "2026-05-06T07:08:09.000Z";

const ids = (prefix: string, count: number): string[] =>
	Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(4, "0")}`);

const content = (id: string, body = `body of ${id}`) => ({ body, id, sortkey: id, time: SOURCE_TIME });

/** The source sends these records. `copiedAt` is when this server first copied them. */
async function send(harness: Harness, keys: readonly string[], copiedAt?: string): Promise<void> {
	const outcomes = await ingestRecords(
		harness.target,
		keys.map((id) => ({ data: content(id), emitted_at: SOURCE_TIME, key: id, stream: STREAM })),
	);
	assert.ok(outcomes.every((outcome) => outcome.accepted));
	if (copiedAt) {
		for (const id of keys) {
			await harness.sql(
				"UPDATE records SET first_copied_at = ? WHERE connector_instance_id = ? AND stream = ? AND record_key = ?",
				[copiedAt, harness.instanceId, STREAM, id],
			);
		}
	}
}

/** The source says that these records are gone. */
async function remove(harness: Harness, keys: readonly string[]): Promise<void> {
	const outcomes = await ingestRecords(
		harness.target,
		keys.map((id) => ({ data: { id }, emitted_at: REMOVAL_TIME, key: id, op: "delete" as const, stream: STREAM })),
	);
	assert.ok(outcomes.every((outcome) => outcome.accepted));
}

/** Let time pass: everything that was removed or answered until now happened `days` earlier. */
async function pass(harness: Harness, days: number): Promise<void> {
	const back = (instant: string) => new Date(Date.parse(instant) - days * DAY_MS).toISOString();
	for (const { removed_at: at } of await harness.sql<{ removed_at: string }>(
		"SELECT DISTINCT removed_at FROM source_removals WHERE connector_instance_id = ? ORDER BY removed_at",
		[harness.instanceId],
	)) {
		await harness.sql("UPDATE source_removals SET removed_at = ? WHERE connector_instance_id = ? AND removed_at = ?", [
			back(at),
			harness.instanceId,
			at,
		]);
	}
	for (const { answered_at: at, stream } of await harness.sql<{ answered_at: string; stream: string }>(
		"SELECT stream, answered_at FROM removal_answers WHERE connector_instance_id = ?",
		[harness.instanceId],
	)) {
		await harness.sql("UPDATE removal_answers SET answered_at = ? WHERE connector_instance_id = ? AND stream = ?", [
			back(at),
			harness.instanceId,
			stream,
		]);
	}
}

interface Answer {
	readonly brought_back: number;
	readonly notices: RemovalNotice[];
	readonly removals: ListedRemoval[];
}

async function request(harness: Harness, path = "", payload?: unknown): Promise<Answer> {
	const url = `${harness.asUrl}/_ref/connections/${harness.instanceId}/removals${path}`;
	const { body, status } = await harness.request(url, undefined, payload);
	assert.equal(status, 200, JSON.stringify(body));
	return body as unknown as Answer;
}

const bringBack = (harness: Harness, { from, list, to }: { from: string; list: string; to: string }) =>
	request(harness, "/bring-back", { from, list, to }).then((answer) => answer.brought_back);

/** "That's right" to all that the page shows now, or to what it showed up to `to`. */
const confirm = async (harness: Harness, to?: string) => {
	const shown = (await request(harness)).removals.map((removal) => removal.to).sort();
	return request(harness, "/confirm", { list: STREAM, to: to ?? shown.at(-1) });
};

/** The listed removals as ranges, for one press each. */
async function bringBackListed(harness: Harness): Promise<number> {
	let count = 0;
	for (const removal of (await request(harness)).removals) {
		count += await bringBack(harness, removal);
	}
	return count;
}

interface StoredRecord {
	readonly data: Record<string, unknown>;
	readonly deleted: boolean;
	readonly emittedAt: string;
	readonly version: number;
}

async function stored(harness: Harness, id: string): Promise<StoredRecord> {
	const [row] = await harness.sql<{
		deleted: boolean | number;
		emitted_at: string;
		record_json: Record<string, unknown> | string;
		version: number | string;
	}>(
		"SELECT record_json, deleted, emitted_at, version FROM records WHERE connector_instance_id = ? AND stream = ? AND record_key = ?",
		[harness.instanceId, STREAM, id],
	);
	assert.ok(row, id);
	return {
		data: typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json,
		deleted: Boolean(row.deleted),
		emittedAt: row.emitted_at,
		version: Number(row.version),
	};
}

async function liveCount(harness: Harness): Promise<number> {
	const [row] = await harness.sql<{ n: number | string }>(
		"SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = ? AND stream = ? AND deleted = FALSE",
		[harness.instanceId, STREAM],
	);
	return Number(row?.n);
}

async function removalRows(harness: Harness): Promise<Array<{ at: string; key: string }>> {
	const rows = await harness.sql<{ record_key: string; removed_at: string }>(
		"SELECT record_key, removed_at FROM source_removals WHERE connector_instance_id = ? ORDER BY record_key",
		[harness.instanceId],
	);
	return rows.map((row) => ({ at: row.removed_at, key: row.record_key }));
}

/** Runs `then` once, between reading the first batch of a "Bring them back" and saving it. */
function betweenReadAndSave(then: () => Promise<unknown>): void {
	let done = false;
	__setBringBackPhaseHookForTest(async (phase) => {
		if (phase === "after-read" && !done) {
			done = true;
			await then();
		}
	});
}

/** The spans of 7 days with more than 5 removals, found one start at a time; a span inside another is left out. */
function spansByHand(moments: readonly { at: string; count: number }[]) {
	const spans: Array<{ end: number; removed: number; start: number }> = [];
	let covered = 0;
	for (const [start, first] of moments.entries()) {
		const limit = Date.parse(first.at) + 7 * DAY_MS;
		const beyond = moments.findIndex((moment) => Date.parse(moment.at) >= limit);
		const end = beyond === -1 ? moments.length : beyond;
		const removed = moments.slice(start, end).reduce((sum, moment) => sum + moment.count, 0);
		if (end > covered && removed > 5) {
			spans.push({ end, removed, start });
		}
		covered = Math.max(covered, end);
	}
	return spans.sort((a, b) => b.removed - a.removed || a.start - b.start);
}

/** Made-up removals over 30 days, the same at every run. */
function madeUpMoments(count: number, seed: number) {
	let state = seed;
	const next = () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		return state / 2_147_483_648;
	};
	const first = Date.parse("2026-03-01T00:00:00.000Z");
	const times = new Set(Array.from({ length: count }, () => first + Math.floor(next() * 30 * DAY_MS)));
	return [...times].sort((a, b) => a - b).map((time) => ({ at: new Date(time).toISOString(), count: 1 + Math.floor(next() * 3) }));
}

test("the spans of 7 days are those that a search by hand finds", () => {
	for (let seed = 1; seed <= 200; seed += 1) {
		const moments = madeUpMoments(seed % 60, seed);
		assert.deepEqual(noticeSpans(moments), spansByHand(moments), `seed ${seed}`);
	}
});

test("a source that removes 50,000 records one by one gives spans without a copy of them", () => {
	const moments = madeUpMoments(50_000, 7);
	const spans = noticeSpans(moments);
	assert.ok(spans.length > 1000, "steady removals give many spans");
	assert.ok(spans.every((span) => Object.keys(span).length === 3 && moments.length >= span.end));
});

test("the sync that was going on is the latest one that had begun and had not ended", () => {
	const syncs = [
		{ completedAt: null, startedAt: "2026-03-05T12:00:00.000Z" },
		{ completedAt: "2026-03-05T10:30:00.000Z", startedAt: "2026-03-05T10:00:00.000Z" },
		{ completedAt: "2026-03-05T11:30:00.000Z", startedAt: "2026-03-05T09:00:00.000Z" },
	];
	assert.equal(syncStartAt(syncs, "2026-03-05T12:00:00.000Z"), "2026-03-05T12:00:00.000Z");
	assert.equal(syncStartAt(syncs, "2026-03-05T10:15:00.000Z"), "2026-03-05T10:00:00.000Z");
	assert.equal(syncStartAt(syncs, "2026-03-05T11:00:00.000Z"), "2026-03-05T09:00:00.000Z");
	assert.equal(syncStartAt(syncs, "2026-03-05T11:45:00.000Z"), null);
	assert.equal(syncStartAt(syncs, "2026-03-07T12:00:00.000Z"), null, "one that began more than a day before does not count");
	assert.equal(syncStartAt([], "2026-03-05T11:00:00.000Z"), null);
});

const OWNER = personScopeFromCheckedSubject("owner_local", "owner_session");

for (const backend of BACKENDS) {
	const journey = (name: string, run: (harness: Harness) => Promise<void>) =>
		test(`${name} (${backend})`, { skip: skipUnavailable(backend) }, () =>
			withOwnerDeleteHarness(backend, async (harness) => {
				try {
					await run(harness);
				} finally {
					__setBringBackPhaseHookForTest(null);
				}
			}),
		);

	journey("1a. 6 of 11 gives a notice", async (harness) => {
		const all = ids("a", 11);
		await send(harness, all, LONG_AGO);
		await remove(harness, all.slice(0, 6));
		const { notices, removals } = await request(harness);
		assert.equal(notices.length, 1);
		assert.equal(notices[0]?.list, STREAM);
		assert.equal(notices[0]?.removed, 6);
		assert.equal(notices[0]?.total, 11);
		assert.equal(removals.reduce((sum, removal) => sum + removal.removed, 0), 6);
	});

	journey("1b. 6 of 12 gives no notice and can be brought back", async (harness) => {
		const all = ids("a", 12);
		await send(harness, all, LONG_AGO);
		await remove(harness, all.slice(0, 6));
		assert.deepEqual((await request(harness)).notices, []);
		assert.equal(await bringBackListed(harness), 6);
		assert.equal(await liveCount(harness), 12);
	});

	journey("1c. 5 of 5 gives no notice and can be brought back", async (harness) => {
		const all = ids("a", 5);
		await send(harness, all, LONG_AGO);
		await remove(harness, all);
		assert.deepEqual((await request(harness)).notices, []);
		assert.equal(await bringBackListed(harness), 5);
		assert.equal(await liveCount(harness), 5);
	});

	journey("2. 500 old records removed and 1,000 new ones added in one sync give a notice", async (harness) => {
		await send(harness, ids("old", 500), LONG_AGO);
		await harness.sql(
			"INSERT INTO run_history (run_id, connector_instance_id, connector_id, source_json, status, started_at) VALUES (?, ?, ?, ?, ?, ?)",
			["run_removals", harness.instanceId, harness.connectorId, "{}", "running", new Date().toISOString()],
		);
		// The new ones come first, which is the order that could hide the loss.
		await send(harness, ids("new", 1000));
		await remove(harness, ids("old", 500));
		const [notice] = (await request(harness)).notices;
		assert.equal(notice?.removed, 500);
		assert.equal(notice?.total, 500);
	});

	journey("3. what is brought back is as it was, and apps and search follow", async (harness) => {
		const all = ids("a", 7);
		const token = await harness.ownerToken();
		const feed = async (since: string) => {
			const { body, status } = await harness.request(
				`${harness.rsUrl}/v1/streams/${STREAM}/records?changes_since=${encodeURIComponent(since)}&connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${harness.instanceId}`,
				token,
			);
			assert.equal(status, 200, JSON.stringify(body));
			return {
				next: body.next_changes_since,
				seen: body.data.map((entry) => `${entry.id}:${entry.deleted ? "removed" : "kept"}`).sort(),
			};
		};
		const indexed = async (id: string) => {
			await harness.drain();
			const [row] = await harness.sql<{ n: number | string }>(
				"SELECT COUNT(*) AS n FROM lexical_search_index WHERE connector_instance_id = ? AND stream = ? AND record_key = ?",
				[harness.instanceId, STREAM, id],
			);
			return Number(row?.n) > 0;
		};
		await send(harness, all, LONG_AGO);
		const before = await stored(harness, "a0000");
		const start = await feed("beginning");
		assert.ok(await indexed("a0000"));

		await remove(harness, all);
		assert.equal(await indexed("a0000"), false);
		const told = await feed(start.next);
		assert.deepEqual(told.seen, all.map((id) => `${id}:removed`));

		const [notice] = (await request(harness)).notices;
		assert.ok(notice);
		assert.equal(await bringBack(harness, notice), 7);
		const after = await stored(harness, "a0000");
		assert.deepEqual(after.data, before.data);
		assert.equal(after.emittedAt, before.emittedAt);
		assert.equal(after.emittedAt, SOURCE_TIME);
		assert.equal(after.deleted, false);
		assert.ok(after.version > before.version);
		assert.ok(await indexed("a0000"));
		assert.deepEqual((await feed(told.next)).seen, all.map((id) => `${id}:kept`));

		assert.equal(await bringBack(harness, notice), 0, "a second press changes nothing");
		assert.deepEqual(await stored(harness, "a0000"), after);
	});

	journey("4. the next good sync sends all again and the notice is gone", async (harness) => {
		const all = ids("a", 10);
		await send(harness, all, LONG_AGO);
		await remove(harness, all);
		assert.equal((await request(harness)).notices.length, 1);
		await send(harness, all);
		const { notices, removals } = await request(harness);
		assert.deepEqual(notices, []);
		assert.deepEqual(removals, []);
	});

	journey("5. a record the owner deleted before, during or after is never brought back", async (harness) => {
		const [before, during, after] = ids("a", 8) as [string, string, string];
		await send(harness, ids("a", 8), LONG_AGO);
		await remove(harness, ids("a", 8));
		const [notice] = (await request(harness)).notices;
		assert.ok(notice);
		await deleteRecord(harness.target, STREAM, before);
		betweenReadAndSave(() => deleteRecord(harness.target, STREAM, during));
		assert.equal(await bringBack(harness, notice), 6);
		await deleteRecord(harness.target, STREAM, after);
		assert.equal(await bringBack(harness, notice), 0);
		for (const id of [before, during, after]) {
			const row = await stored(harness, id);
			assert.equal(row.deleted, true, id);
			assert.equal(Object.hasOwn(row.data, "body"), false, id);
		}
		assert.equal(await liveCount(harness), 5);
	});

	journey("6. a record sent again between reading and saving keeps the newer content", async (harness) => {
		const [live, removedAgain] = ids("a", 8) as [string, string];
		const newer = (id: string) => ({
			data: content(id, "newer"),
			emitted_at: "2026-02-02T00:00:00.000Z",
			key: id,
			stream: STREAM,
		});
		await send(harness, ids("a", 8), LONG_AGO);
		await remove(harness, ids("a", 8));
		const [notice] = (await request(harness)).notices;
		assert.ok(notice);
		betweenReadAndSave(async () => {
			await ingestRecord(harness.target, newer(live));
			await ingestRecord(harness.target, newer(removedAgain));
			await remove(harness, [removedAgain]);
		});
		assert.equal(await bringBack(harness, notice), 6);
		const kept = await stored(harness, live);
		assert.equal(kept.data.body, "newer");
		assert.equal(kept.deleted, false);
		const newerRemoval = await stored(harness, removedAgain);
		assert.equal(newerRemoval.data.body, "newer");
		assert.equal(newerRemoval.deleted, true, "removed at a later version than the one that was read");
	});

	journey("7. after a crash in the middle the rest is offered and the next press finishes", async (harness) => {
		const all = ids("a", 103);
		await send(harness, all, LONG_AGO);
		await remove(harness, all);
		const [notice] = (await request(harness)).notices;
		assert.ok(notice);
		__setBringBackPhaseHookForTest((phase) => {
			if (phase === "after-batch") {
				throw new Error("crash");
			}
		});
		await assert.rejects(
			bringBackRemovals(
				OWNER,
				harness.target,
				{ from: notice.from, stream: STREAM, to: notice.to },
				new Date().toISOString(),
			),
			/crash/u,
		);
		__setBringBackPhaseHookForTest(null);
		assert.equal(await liveCount(harness), 100);
		const left = await request(harness);
		assert.deepEqual(left.notices, [], "too few are left for a notice");
		assert.equal(left.removals.reduce((sum, removal) => sum + removal.removed, 0), 3);
		assert.equal(await bringBackListed(harness), 3);
		assert.equal(await liveCount(harness), 103);
	});

	journey("8. after \"That's right\" only the later removals are brought back", async (harness) => {
		const first = ids("a", 40);
		const later = ids("b", 200);
		await send(harness, [...first, ...later], LONG_AGO);
		await remove(harness, first);
		await confirm(harness);
		assert.deepEqual((await request(harness)).notices, []);
		await pass(harness, 1);
		await remove(harness, later);
		const { notices, removals } = await request(harness);
		assert.equal(notices[0]?.removed, 200);
		// A page that still shows an older range cannot reach past the answer either.
		const oldest = removals.find((removal) => removal.answered);
		assert.ok(oldest);
		assert.equal(await bringBack(harness, { ...(notices[0] as RemovalNotice), from: oldest.from }), 200);
		assert.equal((await stored(harness, "a0000")).deleted, true);
		assert.equal(await bringBack(harness, oldest), 40, "the older ones are offered separately");
	});

	journey("8b. \"That's right\" answers only what the page showed", async (harness) => {
		const shown = ids("a", 40);
		const meanwhile = ids("b", 200);
		await send(harness, [...shown, ...meanwhile], LONG_AGO);
		await remove(harness, shown);
		const [seen] = (await request(harness)).removals;
		assert.ok(seen);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await remove(harness, meanwhile);
		await confirm(harness, seen.to);
		assert.equal((await request(harness)).notices[0]?.removed, 200, "what the page did not show still gives a notice");
		await confirm(harness);
		assert.deepEqual((await request(harness)).notices, []);
		await confirm(harness, seen.to);
		assert.deepEqual((await request(harness)).notices, [], "an older page does not take a later answer back");
	});

	journey("9. an erase leaves no key behind", async (harness) => {
		const all = ids("a", 4);
		const removedAgain = async () => {
			await send(harness, all);
			await remove(harness, all);
			assert.equal((await removalRows(harness)).length, 4);
		};
		await removedAgain();
		await deleteRecord(harness.target, STREAM, "a0000");
		assert.deepEqual(
			(await removalRows(harness)).map((row) => row.key),
			all.slice(1),
		);
		all.shift(); // The owner's delete holds this key.
		all.push("a0004");

		await removedAgain();
		await ingestRecord(harness.target, { data: content("other"), key: "other", stream: OTHER_STREAM });
		await ingestRecord(harness.target, { data: { id: "other" }, key: "other", op: "delete", stream: OTHER_STREAM });
		await deleteAllRecords(harness.target, STREAM);
		assert.deepEqual(
			(await removalRows(harness)).map((row) => row.key),
			["other"],
			"another list keeps its rows",
		);
		await deleteAllRecords(harness.target, OTHER_STREAM);

		await removedAgain();
		await deleteAllRecordsForConnector(harness.connectorId);
		assert.deepEqual(await removalRows(harness), []);

		await removedAgain();
		await confirm(harness);
		const response = await fetch(`${harness.rsUrl}/v1/owner/connections/${harness.instanceId}`, {
			headers: { Authorization: `Bearer ${await harness.ownerToken()}` },
			method: "DELETE",
		});
		assert.ok(response.ok, await response.text());
		assert.deepEqual(await removalRows(harness), []);
		assert.deepEqual(
			await harness.sql("SELECT stream FROM removal_answers WHERE connector_instance_id = ?", [harness.instanceId]),
			[],
		);
	});

	journey("10. old records come back when the list has a new key field", async (harness) => {
		const all = ids("a", 6);
		await send(harness, all, LONG_AGO);
		await remove(harness, all);
		const manifest = structuredClone(await getConnectorManifest(harness.connectorId)) as unknown as {
			streams: Array<{
				name: string;
				primary_key: string[];
				schema: { properties: Record<string, unknown>; required: string[] };
			}>;
			source_declaration?: unknown;
			version: string;
		};
		delete manifest.source_declaration; // The server writes it itself.
		manifest.version = "99.0.0";
		for (const stream of manifest.streams) {
			stream.primary_key = ["id", "region"];
			stream.schema.properties.region = { type: "string" };
			stream.schema.required = ["id", "region"];
		}
		await registerConnector(manifest as unknown as Record<string, unknown>);
		await assert.rejects(
			ingestRecord(harness.target, { data: content("a9999"), key: "a9999", stream: STREAM }),
			"control: the source cannot send such a record any more",
		);
		const [notice] = (await request(harness)).notices;
		assert.ok(notice);
		assert.equal(await bringBack(harness, notice), 6);
		assert.equal(await liveCount(harness), 6);
	});

	journey("11. records that came back do not hide a new loss, and the notice stays", async (harness) => {
		const cameBack = ids("a", 14);
		const lost = ids("b", 6);
		await send(harness, [...cameBack, ...lost], LONG_AGO);
		await remove(harness, cameBack);
		await send(harness, cameBack);
		assert.deepEqual((await request(harness)).notices, []);
		await remove(harness, lost);
		assert.equal((await request(harness)).notices[0]?.removed, 6);
		await pass(harness, 9);
		assert.equal((await request(harness)).notices[0]?.removed, 6, "still there on day 9");
		await pass(harness, 22);
		assert.deepEqual(await request(harness).then(({ notices, removals }) => ({ notices, removals })), {
			notices: [],
			removals: [],
		});
		await pruneOldSourceRemovals(new Date().toISOString());
		assert.deepEqual(await removalRows(harness), [], "rows older than 30 days are deleted");
	});

	journey("12. a repeated removal does not renew the notice, and an owner's delete writes no row", async (harness) => {
		const all = ids("a", 8);
		await send(harness, all, LONG_AGO);
		await remove(harness, all.slice(0, 7));
		await pass(harness, 3);
		const before = await removalRows(harness);
		assert.equal(before.length, 7);
		await remove(harness, all.slice(0, 7));
		assert.deepEqual(await removalRows(harness), before);
		await deleteRecord(harness.target, STREAM, "a0007");
		assert.deepEqual(await removalRows(harness), before);
	});

	journey("13. the sentence about doubles is there when it must be, and not otherwise", async (harness) => {
		await send(harness, ids("old", 10), LONG_AGO);
		await remove(harness, ids("old", 10));
		const removedAt = (await removalRows(harness))[0]?.at as string;
		const dayBefore = new Date(Date.parse(removedAt) - DAY_MS).toISOString();
		const sentences = async () => {
			const { notices, removals } = await request(harness);
			return [notices[0]?.sentences.new_ids, removals[0]?.sentences.new_ids];
		};
		assert.deepEqual(await sentences(), [null, null], "no new ones");
		await send(harness, ids("new", 4), removedAt);
		assert.deepEqual(await sentences(), [null, null], "4 new ones for 10 are fewer than half");
		await send(harness, ["early"], dayBefore);
		assert.deepEqual(await sentences(), [null, null], "a new one from the day before does not count");
		await send(harness, ["fifth"], removedAt);
		const [inNotice, inList] = await sentences();
		assert.match(String(inNotice), /you will see them twice/u);
		assert.equal(inList, inNotice);
		assert.equal((await request(harness)).notices[0]?.new_records, 5);
	});
}
