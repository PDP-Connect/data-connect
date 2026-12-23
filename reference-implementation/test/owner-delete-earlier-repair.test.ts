// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The command that erases what deletes made before erasure left behind. */

import assert from "node:assert/strict";
import test from "node:test";
import {
	eraseEarlierOwnerDeletes,
	formatReport,
} from "../scripts/repair/erase-earlier-owner-deletes.ts";
import { rebuildRetainedSize } from "../server/retained-size-read-model.ts";
import {
	BACKENDS,
	type Harness,
	placesHolding,
	STREAM,
	skipUnavailable,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const TIME = "2026-03-01T00:00:00Z";
type Row = Record<string, unknown>;

async function post(
	harness: Harness,
	token: string,
	path: string,
	body: string,
	type: string,
): Promise<void> {
	const separator = path.includes("?") ? "&" : "?";
	const response = await fetch(
		`${harness.rsUrl}${path}${separator}connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${harness.instanceId}`,
		{
			body,
			headers: { Authorization: `Bearer ${token}`, "Content-Type": type },
			method: "POST",
		},
	);
	assert.ok(response.ok, await response.text());
}

function sync(
	harness: Harness,
	token: string,
	...lines: unknown[]
): Promise<void> {
	const body = lines.map((line) => JSON.stringify(line)).join("\n");
	return post(
		harness,
		token,
		`/v1/ingest/${STREAM}`,
		body,
		"application/x-ndjson",
	);
}

/** Everything stored for one record, with record JSON read as text so that it can be written back on either backend. */
async function stored(harness: Harness, key: string) {
	const here = "connector_instance_id = ? AND stream = ? AND record_key = ?";
	const scope = [harness.instanceId, STREAM, key];
	const json = "CAST(record_json AS TEXT) AS record_json";
	const bindings = await harness.sql<Row>(
		`SELECT * FROM blob_bindings WHERE ${here}`,
		scope,
	);
	const blobs: Row[] = [];
	for (const { blob_id: blobId } of bindings) {
		blobs.push(
			...(await harness.sql<Row>("SELECT * FROM blobs WHERE blob_id = ?", [
				blobId,
			])),
		);
	}
	return {
		bindings,
		blobs,
		changes: await harness.sql<Row>(
			`SELECT version, ${json} FROM record_changes WHERE ${here}`,
			scope,
		),
		quota: await harness.sql<Row>("SELECT * FROM record_rejection_quota"),
		record: (
			await harness.sql<Row>(`SELECT ${json} FROM records WHERE ${here}`, scope)
		)[0],
		refused: await harness.sql<Row>(
			"SELECT * FROM record_rejections WHERE connector_instance_id = ? AND stream = ?",
			[harness.instanceId, STREAM],
		),
	};
}

async function insert(
	harness: Harness,
	table: string,
	row: Row,
): Promise<void> {
	const columns = Object.keys(row);
	await harness.sql(
		`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		Object.values(row),
	);
}

/** Put content back beside a delete the owner really made: what a delete left before content was erased. */
async function asDeletedBeforeErasure(
	harness: Harness,
	key: string,
	before: Awaited<ReturnType<typeof stored>>,
) {
	const here = "connector_instance_id = ? AND stream = ? AND record_key = ?";
	const scope = [harness.instanceId, STREAM, key];
	await harness.sql(
		`UPDATE records SET record_json = ?, owner_erased_kept_fields = NULL WHERE ${here}`,
		[before.record?.record_json, ...scope],
	);
	await harness.sql(
		`UPDATE record_changes SET owner_erased_kept_fields = NULL WHERE ${here}`,
		scope,
	);
	for (const change of before.changes) {
		await harness.sql(
			`UPDATE record_changes SET record_json = ? WHERE ${here} AND version = ?`,
			[change.record_json, ...scope, change.version],
		);
	}
	for (const blob of before.blobs) await insert(harness, "blobs", blob);
	for (const binding of before.bindings)
		await insert(harness, "blob_bindings", binding);
	for (const refused of before.refused)
		await insert(harness, "record_rejections", refused);
	for (const quota of before.quota) {
		await harness.sql(
			"UPDATE record_rejection_quota SET pending_payload_bytes = ?, pending_receipt_count = ? WHERE owner_subject_id = ?",
			[
				quota.pending_payload_bytes,
				quota.pending_receipt_count,
				quota.owner_subject_id,
			],
		);
	}
}

for (const backend of BACKENDS) {
	test(`earlier owner deletes are counted, and erased only when asked (${backend})`, {
		skip: skipUnavailable(backend),
	}, async () => {
		await withOwnerDeleteHarness(backend, async (harness) => {
			const token = await harness.ownerToken();
			const data = (id: string, body: string) => ({
				data: { body, id, sortkey: "a", time: TIME },
				key: id,
			});
			await sync(harness, token, data("mine", "pe7qxvoldmarker"));
			await post(
				harness,
				token,
				`/v1/blobs?stream=${STREAM}&record_key=mine`,
				"pe7qxvfilemarker",
				"text/plain",
			);
			await sync(
				harness,
				token,
				data("mine", "pe7qxvrowmarker"),
				data("theirs", "kt8sourcemarker"),
			);
			await sync(harness, token, {
				data: { body: "pe7qxvrefusedmarker", id: "other", time: TIME },
				key: "mine",
			});
			await sync(harness, token, { ...data("theirs", ""), op: "delete" });
			await harness.drain();
			const before = await stored(harness, "mine");
			const response = await fetch(
				`${harness.rsUrl}/v1/streams/${STREAM}/records/mine?connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${harness.instanceId}`,
				{ headers: { Authorization: `Bearer ${token}` }, method: "DELETE" },
			);
			assert.equal(response.status, 204, await response.text());
			await harness.drain();
			await asDeletedBeforeErasure(harness, "mine", before);
			await rebuildRetainedSize();
			const places = await placesHolding(harness, "pe7qxv");
			// Tables the other repair scripts make: three hold earlier copies of records, the fourth only sync state.
			for (const table of [
				"compact_record_history_backup_t1",
				"gdber_backup_t1",
				"rcpr_backup_t1",
				"ccr_backup_t1",
			]) {
				await harness.sql(`CREATE TABLE ${table} (record_json TEXT)`);
			}

			const counted = await eraseEarlierOwnerDeletes({ apply: false });
			assert.equal(counted.erased, 0);
			const printed = formatReport(counted, false);
			assert.match(
				printed,
				/compact_record_history_backup_t1, gdber_backup_t1, rcpr_backup_t1/,
			);
			assert.doesNotMatch(printed, /ccr_backup_t1|VACUUM/);
			assert.deepEqual(
				{ ...counted.certain, bytes: counted.certain.bytes > 0 },
				{ bytes: true, files: 1, records: 1, versions: 3 },
			);
			assert.equal(counted.notCertain.records, 1);
			assert.deepEqual(
				await placesHolding(harness, "pe7qxv"),
				places,
				"counting changes nothing",
			);

			const applied = await eraseEarlierOwnerDeletes({ apply: true });
			assert.equal(applied.erased, 1);
			// Only SQLite keeps freed content in its own file until it is rebuilt.
			assert.equal(
				formatReport(applied, true).includes("VACUUM"),
				backend === "sqlite",
			);
			await harness.drain();
			assert.deepEqual(await placesHolding(harness, "pe7qxv"), []);
			assert.notDeepEqual(
				await placesHolding(harness, "kt8sourcemarker"),
				[],
				"a source's delete keeps its content",
			);

			const figures = () =>
				harness.sql(
					`SELECT current_record_json_bytes, record_history_json_bytes, blob_bytes, blob_count, record_count,
                  record_history_count, record_rejection_count, record_rejection_payload_bytes
             FROM retained_size_stream WHERE connector_instance_id = ?`,
					[harness.instanceId],
				);
			const incremental = await figures();
			await rebuildRetainedSize();
			assert.deepEqual(incremental, await figures());

			const again = await eraseEarlierOwnerDeletes({ apply: false });
			assert.equal(again.certain.records, 0);
			// An erased record stays away, exactly as one deleted today.
			await sync(harness, token, data("mine", "pe7qxvagainmarker"));
			assert.deepEqual(await placesHolding(harness, "pe7qxv"), []);
		});
	});
}
