// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** What the database still holds after the owner deletes one record. */

import assert from "node:assert/strict";
import test from "node:test";
import {
	BACKENDS,
	type Harness,
	placesHolding,
	STREAM,
	skipUnavailable,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const TIME = "2026-03-01T00:00:00Z";

// Each marker starts differently, so a search index that stores terms by common prefix still stores it whole.
const MARKERS = {
	cursor: "tf5cursormarker",
	file: "ec3filemarker",
	older: "wb2oldmarker",
	refused: "rd4refusedmarker",
	row: "qa1rowmarker",
};

function scope(harness: Harness, extra = ""): string {
	return `connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${harness.instanceId}${extra}`;
}

async function uploadFile(
	harness: Harness,
	token: string,
	recordKey: string,
	content: string,
) {
	const response = await fetch(
		`${harness.rsUrl}/v1/blobs?${scope(harness, `&stream=${STREAM}&record_key=${recordKey}`)}`,
		{
			body: content,
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "text/plain",
			},
			method: "POST",
		},
	);
	assert.ok(response.ok, await response.clone().text());
	return (await response.json()) as { blob_id: string };
}

async function sync(harness: Harness, token: string, lines: unknown[]) {
	const response = await fetch(
		`${harness.rsUrl}/v1/ingest/${STREAM}?${scope(harness)}`,
		{
			body: lines.map((line) => JSON.stringify(line)).join("\n"),
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/x-ndjson",
			},
			method: "POST",
		},
	);
	const body = (await response.json()) as {
		records_accepted?: number;
		records_rejected?: number;
	};
	return { body, status: response.status };
}

for (const backend of BACKENDS) {
	test(`an owner delete leaves no content in any table (${backend})`, {
		skip: skipUnavailable(backend),
	}, async () => {
		await withOwnerDeleteHarness(backend, async (harness) => {
			const token = await harness.ownerToken();
			await sync(harness, token, [
				{
					data: { body: MARKERS.older, id: "r1", sortkey: "a", time: TIME },
					key: "r1",
				},
			]);
			await uploadFile(harness, token, "r1", MARKERS.file);
			await sync(harness, token, [
				{
					data: {
						body: `${MARKERS.row} findme`,
						id: "r1",
						sortkey: MARKERS.cursor,
						time: TIME,
					},
					key: "r1",
				},
				{
					data: { body: "keep findme", id: "r2", sortkey: "zz", time: TIME },
					key: "r2",
				},
			]);
			const refused = await sync(harness, token, [
				{ data: { body: MARKERS.refused, id: "other", time: TIME }, key: "r1" },
			]);
			assert.equal(
				refused.body.records_rejected,
				1,
				JSON.stringify(refused.body),
			);
			await harness.drain();
			// Reads that copy what they return: search snapshots and page cursors.
			for (const path of [
				`/v1/streams/${STREAM}/records?limit=1&order=asc&${scope(harness)}`,
				`/v1/streams/${STREAM}/records?limit=1&order=desc&${scope(harness)}`,
				"/v1/search?q=findme&limit=1",
				"/v1/search/semantic?q=findme&limit=1",
				"/v1/search/hybrid?q=findme&limit=1",
			]) {
				const read = await fetch(`${harness.rsUrl}${path}`, {
					headers: { Authorization: `Bearer ${token}` },
				});
				assert.equal(read.status, 200, `${path}: ${await read.text()}`);
			}
			for (const marker of Object.values(MARKERS)) {
				assert.notDeepEqual(
					await placesHolding(harness, marker),
					[],
					`${marker} was never stored`,
				);
			}

			const response = await fetch(
				`${harness.rsUrl}/v1/streams/${STREAM}/records/r1?${scope(harness)}`,
				{
					headers: { Authorization: `Bearer ${token}` },
					method: "DELETE",
				},
			);
			assert.equal(response.status, 204, await response.text());
			await harness.drain();

			const left: Record<string, string[]> = {};
			for (const [name, marker] of Object.entries(MARKERS)) {
				const places = await placesHolding(harness, marker);
				if (places.length > 0) left[name] = places;
			}
			assert.deepEqual(left, {});
		});
	});
}
