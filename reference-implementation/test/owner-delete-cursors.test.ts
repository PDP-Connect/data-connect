// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A delete drops a saved page cursor only when the cursor holds a position on the deleted record itself: the same
 * connection, stream and key. Other apps and lists keep paging.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import {
	BACKENDS,
	type Harness,
	OTHER_STREAM,
	ownerClient,
	STREAM,
	skipUnavailable,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const TIME = "2026-03-01T00:00:00Z";

async function secondConnection(harness: Harness): Promise<string> {
	const instance = `${harness.instanceId}_two`;
	const now = new Date().toISOString();
	await createRequestConnectorInstanceStore().upsert({
		connectorId: harness.connectorId,
		connectorInstanceId: instance,
		createdAt: now,
		displayName: "Second source",
		ownerSubjectId: "owner_local",
		sourceBinding: { fixture: instance },
		sourceBindingKey: instance,
		sourceKind: "manual",
		status: "active",
		updatedAt: now,
	});
	return instance;
}

function write(
	harness: Harness,
	instance: string,
	stream: string,
	id: string,
	sortkey: string,
) {
	return ingestRecord(
		{ connector_id: harness.connectorId, connector_instance_id: instance },
		{ data: { body: "text", id, sortkey, time: TIME }, key: id, stream },
	);
}

/** One page of the owner's list, oldest first, one record a page. No `instance` reads every connection. */
function page(
	harness: Harness,
	token: string,
	stream: string,
	instance: string | null,
	cursor?: string,
) {
	const query = new URLSearchParams({
		connector_id: harness.connectorId,
		limit: "1",
		order: "asc",
	});
	if (instance) query.set("connector_instance_id", instance);
	if (cursor) query.set("cursor", cursor);
	return harness.request(
		`${harness.rsUrl}/v1/streams/${stream}/records?${query}`,
		token,
	);
}

async function firstCursor(
	harness: Harness,
	token: string,
	stream: string,
	instance: string | null,
) {
	const { body, status } = await page(harness, token, stream, instance);
	assert.equal(status, 200, JSON.stringify(body));
	assert.ok(body.next_cursor, JSON.stringify(body));
	return body.next_cursor;
}

for (const backend of BACKENDS) {
	const options = { skip: skipUnavailable(backend) };

	test(
		`a delete drops only the cursors of its own connection and stream (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await ownerClient(harness);
				const token = await harness.ownerToken();
				const other = await secondConnection(harness);
				const scopes = [
					[STREAM, harness.instanceId],
					[STREAM, other],
					[OTHER_STREAM, harness.instanceId],
				] as const;
				for (const [stream, instance] of scopes) {
					await write(harness, instance, stream, "r1", "a");
					await write(harness, instance, stream, "r2", "b");
				}
				const cursors: string[] = [];
				for (const [stream, instance] of scopes)
					cursors.push(await firstCursor(harness, token, stream, instance));

				assert.equal(await app.delete("r1"), 204);
				const next = [];
				for (const [index, [stream, instance]] of scopes.entries()) {
					const { body, status } = await page(
						harness,
						token,
						stream,
						instance,
						cursors[index],
					);
					next.push([
						status,
						body.error?.code ?? body.data.map((record) => record.id).join(),
					]);
				}
				assert.deepEqual(next, [
					[400, "invalid_cursor"],
					[200, "r2"],
					[200, "r2"],
				]);

				// A cursor saved before the registry named its connection and stream is still dropped on the key alone.
				await write(harness, other, STREAM, "k1", "0");
				await write(harness, harness.instanceId, STREAM, "k1", "0");
				const unnamed = await firstCursor(harness, token, STREAM, other);
				await harness.sql(
					"UPDATE rs_opaque_cursors SET connector_instance_ids = NULL, stream = NULL",
				);
				assert.equal(await app.delete("k1"), 204);
				assert.equal(
					(await page(harness, token, STREAM, other, unnamed)).status,
					400,
				);
			});
		},
	);

	test(
		`a list over several connections loses its cursor only if it holds the record (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await ownerClient(harness);
				const token = await harness.ownerToken();
				const other = await secondConnection(harness);
				// Oldest first across both: B r1, B r2, A r1, B r3. Both connections have a record with key r1.
				await write(harness, harness.instanceId, STREAM, "r1", "c");
				await write(harness, other, STREAM, "r1", "a");
				await write(harness, other, STREAM, "r2", "b");
				await write(harness, other, STREAM, "r3", "e");

				const onlyOthers = await firstCursor(harness, token, STREAM, null);
				const second = (await page(harness, token, STREAM, null, onlyOthers))
					.body.next_cursor;
				const third = (await page(harness, token, STREAM, null, second)).body;
				assert.deepEqual(
					third.data.map((record) => record.id),
					["r1"],
				);
				const holdsDeleted = third.next_cursor;

				assert.equal(await app.delete("r1"), 204);
				const kept = await page(harness, token, STREAM, null, onlyOthers);
				assert.equal(kept.status, 200, JSON.stringify(kept.body));
				assert.deepEqual(
					kept.body.data.map((record) => record.id),
					["r2"],
				);
				const dropped = await page(harness, token, STREAM, null, holdsDeleted);
				assert.equal(dropped.status, 400, JSON.stringify(dropped.body));
				assert.equal(dropped.body.error.code, "invalid_cursor");
			});
		},
	);
}
