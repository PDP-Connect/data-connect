// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Only removing the connection forgets an owner's delete. Every other clearing keeps it: the owner's reset of a stream,
 * and the one that runs by itself at start-up when a connector replaces a demo manifest.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { detectMismatches } from "../scripts/repair/record-current-projection-repair.ts";
import { systemScope } from "../server/person-scope.ts";
import { getPostgresPool } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import {
	rebuildRetainedSize,
	reconcileDirtyRetainedSize,
} from "../server/retained-size-read-model.ts";
import { detectCurrentProjectionDrift } from "./helpers/current-projection-invariant.ts";
import {
	BACKENDS,
	type Harness,
	ownerClient as owner,
	persistedManifest,
	placesHolding,
	STREAM,
	skipUnavailable,
	startUp,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const TIME = "2026-03-01T00:00:00Z";
const SIZE_COLUMNS = [
	"current_record_json_bytes",
	"record_history_json_bytes",
	"blob_bytes",
	"record_rejection_payload_bytes",
	"record_count",
	"record_history_count",
	"blob_count",
	"record_rejection_count",
];

function record(body: string): Record<string, unknown> {
	return { body, sortkey: "a", time: TIME };
}

function line(id: string, body: string): string {
	return JSON.stringify({ data: { id, ...record(body) }, key: id });
}

async function resetStream(harness: Harness): Promise<void> {
	const token = await harness.ownerToken();
	const response = await fetch(
		`${harness.rsUrl}/v1/streams/${STREAM}/records?${scopeQuery(harness)}`,
		{ headers: { Authorization: `Bearer ${token}` }, method: "DELETE" },
	);
	assert.ok(response.ok, await response.text());
}

/** Every way records are cleared while the connection stays. */
const CLEARINGS: Array<[string, (harness: Harness) => Promise<void>]> = [
	["the owner's reset of the stream", resetStream],
	[
		"an update that replaces a demo manifest",
		async (harness) => {
			const persisted = await persistedManifest(harness);
			await startUp({ ...persisted, version: "99.0.0" }, persisted);
		},
	],
];

function scopeQuery(harness: Harness, instance = harness.instanceId): string {
	return `connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${instance}`;
}

async function read(
	harness: Harness,
	token: string,
	query = "",
	instance?: string,
): Promise<{ ids: string[]; next: string; status: number }> {
	const { body, status } = await harness.request(
		`${harness.rsUrl}/v1/streams/${STREAM}/records?${scopeQuery(harness, instance)}${query}`,
		token,
	);
	return {
		ids: (body.data ?? []).map((entry) => entry.id).sort(),
		next: body.next_changes_since,
		status,
	};
}

/** Totals of the stored size figures of the connection. A stream with no row counts as zero. */
async function totals(harness: Harness): Promise<Record<string, number>> {
	const sums: Record<string, number> = {};
	for (const table of ["retained_size_stream", "retained_size_connection"]) {
		const rows = await harness.sql(
			`SELECT * FROM ${table} WHERE connector_instance_id = ?`,
			[harness.instanceId],
		);
		for (const column of SIZE_COLUMNS) {
			sums[`${table}.${column}`] = rows.reduce(
				(sum, row) => sum + Number(row[column] ?? 0),
				0,
			);
		}
	}
	return sums;
}

async function assertSizesMatchRemeasurement(harness: Harness): Promise<void> {
	await harness.drain();
	await reconcileDirtyRetainedSize(systemScope("test: refresh dirty rows"));
	const kept = await totals(harness);
	await rebuildRetainedSize();
	assert.deepEqual(kept, await totals(harness));
}

for (const backend of BACKENDS) {
	for (const [clearing, clear] of CLEARINGS) {
		test(`an owner's delete survives ${clearing} (${backend})`, {
			skip: skipUnavailable(backend),
			timeout: 180_000,
		}, async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				const token = await harness.ownerToken();
				await app.sync([line("r1", "rq1zvdeletedmarker"), line("r2", "two")]);
				await app.upload("r1", "rq1zvfilemarker");
				await harness.drain();
				assert.equal(await app.delete("r1"), 204);
				await harness.drain();
				const before = await read(harness, token, "&changes_since=beginning");

				await clear(harness);

				// The source sends everything again: the deleted record, its file, a refused copy of it, and others.
				assert.deepEqual(
					await app.sync([
						line("r1", "rq1zvdeletedmarker"),
						line("r2", "two"),
						line("r3", "three"),
					]),
					{ accepted: 3, rejected: 0 },
				);
				await app.upload("r1", "rq1zvfilemarker");
				await app.sync([
					JSON.stringify({
						data: { id: "r1", ...record("rq1zvrefusedmarker") },
						key: 7,
					}),
				]);
				await harness.drain();

				assert.deepEqual((await read(harness, token)).ids, ["r2", "r3"]);
				const fresh = await read(harness, token, "&changes_since=beginning");
				assert.deepEqual(fresh.ids, ["r2", "r3"]);
				// A token from before the clearing starts over; one from after it continues without the record.
				assert.equal(
					(await read(harness, token, `&changes_since=${before.next}`)).status,
					410,
				);
				await app.sync([line("r4", "four")]);
				const later = await read(
					harness,
					token,
					`&changes_since=${fresh.next}`,
				);
				assert.deepEqual(later.ids, ["r4"]);
				for (const marker of [
					"rq1zvdeletedmarker",
					"rq1zvfilemarker",
					"rq1zvrefusedmarker",
				]) {
					assert.deepEqual(await placesHolding(harness, marker), [], marker);
				}
				assert.equal(await app.delete("r1"), 404);
				await assertSizesMatchRemeasurement(harness);
				if (harness.backend === "postgres") {
					assert.deepEqual(
						await detectMismatches({
							connectorInstanceId: harness.instanceId,
							limit: null,
							pool: getPostgresPool(),
							recordKey: null,
							stream: STREAM,
						}),
						[],
					);
				} else {
					assert.deepEqual(detectCurrentProjectionDrift(), []);
				}
			});
		});
	}

	test(`sizes are right after clearing a stream that held only a deleted record (${backend})`, {
		skip: skipUnavailable(backend),
		timeout: 120_000,
	}, async () => {
		await withOwnerDeleteHarness(backend, async (harness) => {
			const app = await owner(harness);
			await app.sync([line("r1", "one")]);
			assert.equal(await app.delete("r1"), 204);
			await harness.drain();
			await rebuildRetainedSize();

			await resetStream(harness);

			await assertSizesMatchRemeasurement(harness);
			await app.sync([line("r1", "one")]);
			assert.deepEqual(
				(await read(harness, await harness.ownerToken())).ids,
				[],
			);
		});
	});

	test(`removing the connection forgets the delete (${backend})`, {
		skip: skipUnavailable(backend),
		timeout: 120_000,
	}, async () => {
		await withOwnerDeleteHarness(backend, async (harness) => {
			const app = await owner(harness);
			const token = await harness.ownerToken();
			await app.sync([line("r1", "one")]);
			assert.equal(await app.delete("r1"), 204);
			const removed = await fetch(
				`${harness.rsUrl}/v1/owner/connections/${harness.instanceId}`,
				{ headers: { Authorization: `Bearer ${token}` }, method: "DELETE" },
			);
			assert.equal(removed.status, 200, await removed.text());

			const again = `${harness.instanceId}_again`;
			const now = new Date().toISOString();
			await createRequestConnectorInstanceStore().upsert({
				connectorId: harness.connectorId,
				connectorInstanceId: again,
				createdAt: now,
				displayName: "Connected again",
				ownerSubjectId: "owner_local",
				sourceBinding: { fixture: again },
				sourceBindingKey: again,
				sourceKind: "manual",
				status: "active",
				updatedAt: now,
			});
			await ingestRecord(
				{
					connector_id: harness.connectorId,
					connector_instance_id: again,
				},
				{ data: { id: "r1", ...record("one") }, key: "r1", stream: STREAM },
			);
			assert.deepEqual((await read(harness, token, "", again)).ids, ["r1"]);
		});
	});
}
