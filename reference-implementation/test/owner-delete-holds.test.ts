// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An owner's delete of one record stays: nothing a later sync does brings the content back. A delete that comes from
 * the source behaves as it always has. The delete is all or nothing and leaves the search indexes as a re-index would.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
	applyCompaction,
	planCompaction,
} from "../scripts/compact-record-history.ts";
import { detectMismatches } from "../scripts/repair/record-current-projection-repair.ts";
import { getPostgresPool } from "../server/postgres-storage.ts";
import {
	__setDeleteFaultHookForTest,
	__setIndexPublishPhaseHookForTest,
	deleteRecord,
} from "../server/records.ts";
import { rebuildRetainedSize } from "../server/retained-size-read-model.ts";
import { reconcileSearchIndexDirtyScope } from "../server/search-index-reconcile.ts";
import { listDirtySearchIndexScopes } from "../server/stores/search-index-dirty-store.ts";
import {
	BACKENDS,
	type Harness,
	ownerClient as owner,
	placesHolding,
	STREAM,
	sizeFigures as sizes,
	skipUnavailable,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";
import { refusedLineKeys } from "../server/record-erasure.ts";

const TIME = "2026-03-01T00:00:00Z";

function record(body: string): Record<string, unknown> {
	return { body, sortkey: "a", time: TIME };
}

function line(id: string, body: string, extra: Record<string, unknown> = {}) {
	return JSON.stringify({ data: { id, ...record(body) }, key: id, ...extra });
}

const ROWS = {
	bindings:
		"SELECT blob_id, record_key FROM blob_bindings WHERE connector_instance_id = ? ORDER BY 1, 2",
	changes:
		"SELECT record_key, version, deleted FROM record_changes WHERE connector_instance_id = ? ORDER BY 1, 2",
	records:
		"SELECT record_key, version, deleted FROM records WHERE connector_instance_id = ? ORDER BY 1",
	refused:
		"SELECT stream, payload_bytes FROM record_rejections WHERE connector_instance_id = ? ORDER BY 1, 2",
};

async function rows(harness: Harness): Promise<Record<string, unknown[]>> {
	const held: Record<string, unknown[]> = {};
	for (const [name, sql] of Object.entries(ROWS)) {
		held[name] = (await harness.sql(sql, [harness.instanceId])).map((row) =>
			Object.fromEntries(
				Object.entries(row).map(([column, value]) => [column, String(value)]),
			),
		);
	}
	return held;
}

/** Rows of the search indexes, on either backend, that are filed under one record. */
async function indexedRows(harness: Harness, id: string): Promise<string[]> {
	const columns =
		harness.backend === "postgres"
			? await harness.sql<{ table_name: string }>(
					`SELECT table_name FROM information_schema.columns
            WHERE column_name = 'record_key' AND table_name ~ '^(lexical|semantic)_search'
              AND table_schema = ANY(current_schemas(false))`,
				)
			: await harness.sql<{ table_name: string }>(
					`SELECT m.name AS table_name FROM sqlite_master m JOIN pragma_table_info(m.name) c ON c.name = 'record_key'
            WHERE m.type = 'table' AND (m.name LIKE 'lexical!_search%' ESCAPE '!' OR m.name LIKE 'semantic!_search%' ESCAPE '!')`,
				);
	const found: string[] = [];
	for (const { table_name: table } of columns) {
		const [row] = await harness.sql<{ n: number | string }>(
			`SELECT COUNT(*) AS n FROM ${table} WHERE connector_instance_id = ? AND record_key = ?`,
			[harness.instanceId, id],
		);
		if (Number(row?.n) > 0) found.push(table);
	}
	return found.sort();
}

async function marked(harness: Harness, id: string): Promise<boolean> {
	const [row] = await harness.sql<{ mark: string | null }>(
		"SELECT owner_erased_kept_fields AS mark FROM records WHERE connector_instance_id = ? AND record_key = ?",
		[harness.instanceId, id],
	);
	return typeof row?.mark === "string";
}

test("a refused line's large whole number is read digit for digit", () => {
	assert.deepEqual(
		refusedLineKeys('{"data":{"id":12345678901234567}}', ["id"]),
		["12345678901234567"],
	);
});

for (const backend of BACKENDS) {
	const options = { skip: skipUnavailable(backend) };

	test(
		`an owner-deleted record does not come back (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				await app.sync([line("r1", "zk1qxvfirstmarker")]);
				assert.equal(await app.delete("r1"), 204);
				await harness.drain();
				const deleted = await rows(harness);
				const again = await app.delete("r1");
				assert.ok(again < 300 || again === 404, String(again));
				assert.deepEqual(
					await rows(harness),
					deleted,
					"a second delete changes nothing",
				);

				// The source still has the record and sends it again: the sync finishes and nothing is stored.
				assert.deepEqual(await app.sync([line("r1", "zk1qxvagainmarker")]), {
					accepted: 1,
					rejected: 0,
				});
				await app.upload("r1", "zk1qxvfilemarker");
				// A copy the server would refuse for its identity is ignored too, so the sync stays clean.
				assert.deepEqual(
					await app.sync([
						JSON.stringify({
							data: { body: "zk1qxvrefusedmarker", id: "other", time: TIME },
							key: "r1",
						}),
					]),
					{ accepted: 1, rejected: 0 },
				);
				// A line that is not valid UTF-8 is refused before anything looks at its key; its bytes are not kept.
				const broken = Buffer.from(line("r1", "zk1qxvbrokenmarker ~"));
				broken[broken.indexOf("~")] = 0xff;
				assert.deepEqual(await app.sync([broken]), {
					accepted: 0,
					rejected: 1,
				});
				const direct = (await harness.write(
					"r1",
					record("zk1qxvdirectmarker"),
				)) as { changed: boolean };
				assert.equal(direct.changed, false);
				// A delete from the source for the same key changes nothing either.
				await app.sync([line("r1", "", { op: "delete" })]);
				await harness.drain();

				assert.deepEqual(await rows(harness), deleted);
				assert.deepEqual(await placesHolding(harness, "zk1qxv"), []);
				assert.deepEqual(await indexedRows(harness, "r1"), []);
				assert.ok(
					await marked(harness, "r1"),
					"the record id stays readable beside the mark",
				);
			});
		},
	);

	test(
		`a delete from the source is unchanged: content stays and the record can return (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				await app.sync([line("r2", "sd2sourcemarker")]);
				await app.upload("r2", "sd2filemarker");
				await app.sync([line("r2", "", { op: "delete" })]);
				await harness.drain();
				assert.notDeepEqual(
					await placesHolding(harness, "sd2sourcemarker"),
					[],
				);
				assert.notDeepEqual(await placesHolding(harness, "sd2filemarker"), []);
				assert.equal(await marked(harness, "r2"), false);
				assert.deepEqual(await app.sync([line("r2", "sd2returnmarker")]), {
					accepted: 1,
					rejected: 0,
				});
				const [row] = await harness.sql<{ deleted: unknown }>(
					"SELECT deleted FROM records WHERE connector_instance_id = ? AND record_key = 'r2'",
					[harness.instanceId],
				);
				assert.ok(!row?.deleted);
			});
		},
	);

	test(
		`a refused line is a copy of the record in its data, whatever key it names (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				const refused = (id: string, body: string, key?: unknown) =>
					JSON.stringify({
						data: { id, ...record(body) },
						...(key === undefined ? {} : { key }),
					});
				const lines = (stage: string) => [
					refused("r4", `kl4qxv${stage}nokey`),
					refused("r4", `kl4qxv${stage}badkey`, 17),
					refused("r4", `kl4qxv${stage}otherkey`, "r5"),
					refused("r9", `ot6qxv${stage}marker`),
				];
				await app.sync([line("r4", "kl4qxvrow")]);
				assert.equal((await app.sync(lines("before"))).rejected, 4);
				assert.equal(await app.delete("r4"), 204);
				await harness.drain();
				assert.deepEqual(
					await placesHolding(harness, "kl4qxv"),
					[],
					"erased with the record",
				);
				assert.notDeepEqual(
					await placesHolding(harness, "ot6qxvbeforemarker"),
					[],
					"another record's line stays",
				);

				await app.sync(lines("after"));
				assert.deepEqual(
					await placesHolding(harness, "kl4qxv"),
					[],
					"not stored again",
				);
				assert.notDeepEqual(
					await placesHolding(harness, "ot6qxvaftermarker"),
					[],
				);
			});
		},
	);

	test(
		`an owner delete of a record the source already deleted erases it (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				const token = await harness.ownerToken();
				const feed = async (since: string) => {
					const { body, status } = await harness.request(
						`${harness.rsUrl}/v1/streams/${STREAM}/records?changes_since=${encodeURIComponent(since)}&connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${harness.instanceId}`,
						token,
					);
					assert.equal(status, 200, JSON.stringify(body));
					return {
						next: body.next_changes_since,
						seen: body.data.map(
							(entry) => `${entry.id}:${entry.deleted ? "removed" : "kept"}`,
						),
					};
				};
				await app.sync([line("r7", "sg7qxvoldmarker"), line("r8", "stays")]);
				await app.upload("r7", "sg7qxvfilemarker");
				await app.sync([line("r7", "sg7qxvrowmarker")]);
				await app.sync([
					JSON.stringify({
						data: { id: "wrong", body: "sg7qxvrefusedmarker" },
						key: "r7",
					}),
				]);
				const start = await feed("beginning");
				await app.sync([line("r7", "", { op: "delete" })]);
				await harness.drain();
				await rebuildRetainedSize();
				const versions = (await rows(harness)).changes;
				assert.notDeepEqual(await placesHolding(harness, "sg7qxv"), []);

				assert.equal(await app.delete("r7"), 204);
				await harness.drain();
				assert.deepEqual(await placesHolding(harness, "sg7qxv"), []);
				assert.ok(await marked(harness, "r7"));
				assert.deepEqual(
					(await rows(harness)).changes,
					versions,
					"no new version",
				);
				const incremental = await sizes(harness);
				await rebuildRetainedSize();
				assert.deepEqual(incremental, await sizes(harness));
				const told = await feed(start.next);
				assert.deepEqual(told.seen, ["r7:removed"]);
				assert.deepEqual((await feed(told.next)).seen, []);

				assert.equal(await app.delete("r7"), 404, "already erased");
				assert.equal(await app.delete("never"), 404, "unknown");
				await app.sync([line("r7", "sg7qxvagainmarker")]);
				assert.deepEqual(await placesHolding(harness, "sg7qxv"), []);
			});
		},
	);

	test(
		`a failure inside the delete leaves everything as it was (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				await app.sync([line("r3", "ft3qxvoldmarker")]);
				await app.upload("r3", "ft3qxvfilemarker");
				await app.sync([line("r3", "ft3qxvrowmarker")]);
				await harness.drain();
				await rebuildRetainedSize();
				const before = {
					rows: await rows(harness),
					sizes: await sizes(harness),
				};
				const places = await placesHolding(harness, "ft3qxv");
				try {
					__setDeleteFaultHookForTest((point: string) => {
						if (point === "after-content-erase") throw new Error("injected");
					});
					await assert.rejects(
						() => deleteRecord(harness.target, STREAM, "r3"),
						/injected/,
					);
				} finally {
					__setDeleteFaultHookForTest(null);
				}
				assert.deepEqual(
					{ rows: await rows(harness), sizes: await sizes(harness) },
					before,
				);
				assert.deepEqual(await placesHolding(harness, "ft3qxv"), places);
				assert.equal(await app.delete("r3"), 204);
				await harness.drain();
				assert.deepEqual(await placesHolding(harness, "ft3qxv"), []);
			});
		},
	);

	test(
		`an index step that failed once is repaired (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				await app.sync([line("r5", "ix5qxvindexedmarker")]);
				await harness.drain();
				assert.notDeepEqual(await indexedRows(harness, "r5"), []);
				// Clear the mark the sync left, so only the delete's own mark can be seen below.
				for (const scope of await listDirtySearchIndexScopes(10, {
					connectorId: harness.connectorId,
				})) {
					await reconcileSearchIndexDirtyScope(scope);
				}
				assert.deepEqual(
					await listDirtySearchIndexScopes(10, {
						connectorId: harness.connectorId,
					}),
					[],
				);
				// What is marked for repair when the index step starts is what an app that stopped there would repair later.
				let dirty: Awaited<ReturnType<typeof listDirtySearchIndexScopes>> = [];
				let failures = 0;
				try {
					__setIndexPublishPhaseHookForTest(async () => {
						if (failures === 0) {
							failures += 1;
							dirty = await listDirtySearchIndexScopes(10, {
								connectorId: harness.connectorId,
							});
							throw new Error("injected index failure");
						}
					});
					await app.delete("r5");
					await harness.drain();
				} finally {
					__setIndexPublishPhaseHookForTest(null);
				}
				assert.equal(failures, 1);
				assert.equal(
					dirty.length,
					1,
					"the delete committed its own repair mark",
				);
				assert.notDeepEqual(
					await indexedRows(harness, "r5"),
					[],
					"the failed step left the record indexed",
				);
				for (const scope of await listDirtySearchIndexScopes(10, {
					connectorId: harness.connectorId,
				})) {
					assert.equal(
						(await reconcileSearchIndexDirtyScope(scope)).outcome,
						"converged",
					);
				}
				assert.deepEqual(await indexedRows(harness, "r5"), []);
				assert.deepEqual(await placesHolding(harness, "ix5qxv"), []);
			});
		},
	);

	test(
		`a delete during a sync of the same record leaves nothing behind (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				for (let round = 0; round < 8; round += 1) {
					const id = `race${round}`;
					await app.sync([line(id, "rc6qxvbeforemarker")]);
					const steps = [
						() => app.delete(id),
						() => app.sync([line(id, "rc6qxvduringmarker")]),
						() => app.upload(id, "rc6qxvfilemarker"),
					];
					// Alternate which request the server sees first.
					const results = await Promise.all(
						(round % 2 ? steps : steps.reverse()).map((step) => step()),
					);
					assert.ok(results.includes(204), JSON.stringify(results));
					await app.sync([line(id, "rc6qxvaftermarker")]);
				}
				await harness.drain();
				assert.deepEqual(await placesHolding(harness, "rc6qxv"), []);
			});
		},
	);
}

// The history maintenance commands run on PostgreSQL only.
test("history maintenance commands leave an erased record's versions alone (postgres)", {
	skip: skipUnavailable("postgres"),
}, async () => {
	await withOwnerDeleteHarness("postgres", async (harness) => {
		const app = await owner(harness);
		for (const amount of [1, 2, 3, 4]) {
			await harness.write("r6", { ...record("mt6marker"), amount });
		}
		const scope = {
			connectorInstanceId: harness.instanceId,
			limit: null,
			limitKeys: null,
			pool: getPostgresPool(),
			recordKey: null,
			stream: STREAM,
		};
		const policy = {
			connectorIds: [harness.connectorId],
			connectorSource: "test",
			excludeKeys: ["amount"],
			stream: STREAM,
		};
		const planned = await planCompaction({ ...scope, policy });
		assert.ok(planned.removableVersions > 0);
		assert.equal(await app.delete("r6"), 204);
		const erased = await rows(harness);
		// A plan made before the delete must not remove, or copy aside, any version of the record now.
		assert.equal(
			(
				await applyCompaction({
					plan: planned,
					pool: scope.pool,
					runId: `held${process.pid}`,
				})
			).deleted,
			0,
		);
		assert.equal(
			(await planCompaction({ ...scope, policy })).removableVersions,
			0,
		);
		assert.deepEqual(await detectMismatches(scope), []);
		assert.deepEqual(await rows(harness), erased);
		assert.deepEqual(await placesHolding(harness, "mt6marker"), []);
	});
});
