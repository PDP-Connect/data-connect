// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An owner's delete of one record keeps what other records use, and leaves the size figures as a full re-measurement
 * would.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { rebuildRetainedSize } from "../server/retained-size-read-model.ts";
import {
	BACKENDS,
	ownerClient as owner,
	placesHolding,
	sizeFigures as sizes,
	skipUnavailable,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const TIME = "2026-03-01T00:00:00Z";

function line(id: string, body: string) {
	return JSON.stringify({
		data: { body, id, sortkey: "a", time: TIME },
		key: id,
	});
}

for (const backend of BACKENDS) {
	const options = { skip: skipUnavailable(backend) };

	test(
		`shared files stay and the size figures match a re-measurement (${backend})`,
		options,
		async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				const other = `${harness.instanceId}_two`;
				const now = new Date().toISOString();
				await createRequestConnectorInstanceStore().upsert({
					connectorId: harness.connectorId,
					connectorInstanceId: other,
					createdAt: now,
					displayName: "Second source",
					ownerSubjectId: "owner_local",
					sourceBinding: { fixture: other },
					sourceBindingKey: other,
					sourceKind: "manual",
					status: "active",
					updatedAt: now,
				});
				await app.sync([
					line("a", "one"),
					line("b", "two"),
					line("c", "three"),
				]);
				await app.sync([line("a", "one edited")]);
				await app.sync([
					JSON.stringify({
						data: { id: "wrong", body: "refused copy" },
						key: "a",
					}),
				]);
				const sharedByRecords = await app.upload(
					"a",
					"shared between two records",
				);
				await app.upload("b", "shared between two records");
				await app.upload("a", "only a has this file");
				const sharedBySources = await app.upload(
					"a",
					"shared between two sources",
				);
				await app.upload("z", "shared between two sources", other);
				await harness.drain();
				await rebuildRetainedSize();

				assert.equal(await app.delete("a"), 204);
				await harness.drain();

				const incremental = await sizes(harness);
				await rebuildRetainedSize();
				assert.deepEqual(incremental, await sizes(harness));
				assert.equal(incremental["retained_size_stream.blob_count"], 1);
				assert.equal(
					incremental["retained_size_stream.record_rejection_count"],
					0,
				);
				const stored = await harness.sql<{ blob_id: string }>(
					"SELECT blob_id FROM blobs ORDER BY blob_id",
				);
				assert.deepEqual(
					stored.map((row) => row.blob_id),
					[sharedByRecords, sharedBySources].sort(),
				);
				assert.deepEqual(
					await placesHolding(harness, "only a has this file"),
					[],
				);
			});
		},
	);
}
