// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { exec, referenceQueries } from "../lib/db.ts";
import { isPostgresStorageBackend } from "../server/postgres-storage.ts";
import { postgresPersistContentAddressedBlob } from "../server/postgres-records.ts";
import {
	CLIENT_A,
	CLIENT_B,
	CONNECTOR_ID,
	INTERNAL_A,
	INTERNAL_B,
	INTERNAL_C,
	INTERNAL_FOREIGN,
	ingestRecord,
	makeFixture,
	type Fixture,
	type Reply,
} from "./helpers/pairwise-rs-read-fixture.ts";
import { findStoredIdLeaks } from "./helpers/stored-id-leak-scan.ts";

// Core, "Get a blob": a blob id is unique only within one instance, so the `fetch_url` the server injects carries
// `instance_id`, and the blob route takes it. A client token's value is the app's own handle; an owner's is the
// stored id. An instance the caller may not read is answered as a blob nobody may read: 404 `blob_not_found`.

const STORED_IDS = [INTERNAL_A, INTERNAL_B, INTERNAL_C, INTERNAL_FOREIGN];
const OWNER = `connector_id=${CONNECTOR_ID}`;
const BYTES = Buffer.from("hello-blob-bytes");
const BLOB_ID = `blob_sha256_${createHash("sha256").update(BYTES).digest("hex")}`;

async function seedBlob(instance: string, key: string): Promise<void> {
	if (isPostgresStorageBackend()) {
		await postgresPersistContentAddressedBlob({
			connectorId: CONNECTOR_ID,
			connectorInstanceId: instance,
			data: BYTES,
			mimeType: "text/plain",
			recordKey: key,
			stream: "attachments",
		});
	} else {
		const sha = createHash("sha256").update(BYTES).digest("hex");
		exec(referenceQueries.blobsInsertBlob, [BLOB_ID, CONNECTOR_ID, instance, "attachments", key, "text/plain", BYTES.length, sha, BYTES]);
		exec(referenceQueries.blobsInsertBinding, [BLOB_ID, CONNECTOR_ID, instance, "attachments", key]);
	}
	await ingestRecord(
		{ connector_id: CONNECTOR_ID, connector_instance_id: instance },
		{
			data: { blob_ref: { blob_id: BLOB_ID, mime_type: "text/plain", size_bytes: BYTES.length }, id: key },
			emitted_at: "2026-03-01T00:00:00Z",
			key,
			stream: "attachments",
		},
	);
}

/** Instance A holds the blob, under one record. */
async function oneInstanceFixture(t: Parameters<typeof makeFixture>[0]): Promise<Fixture> {
	const fx = await makeFixture(t, { withBlobStream: true });
	await seedBlob(INTERNAL_A, "att-a");
	return fx;
}

function fetchUrlOf(reply: Reply): string {
	assert.equal(reply.status, 200, reply.text);
	const rows = (reply.body.object === "list" ? reply.body.data : [reply.body]) as { data: { blob_ref: { fetch_url: string } } }[];
	assert.equal(rows.length, 1);
	return (rows[0] as (typeof rows)[number]).data.blob_ref.fetch_url;
}

const withoutRequestId = (reply: Reply) => {
	const error = { ...(reply.body.error as Record<string, unknown>) };
	delete error.request_id;
	return { error, status: reply.status };
};

test("an app's record names the file's instance by the app's handle, and the link works", async (t) => {
	const fx = await oneInstanceFixture(t);
	const list = await fx.client("/v1/streams/attachments/records");
	const url = fetchUrlOf(list);
	assert.equal(url, `/v1/blobs/${encodeURIComponent(BLOB_ID)}?instance_id=${CLIENT_A}`);
	assert.deepEqual(findStoredIdLeaks(list, STORED_IDS), [], list.text);
	const detail = await fx.client(`/v1/streams/attachments/records/att-a?instance_id=${CLIENT_A}`);
	assert.equal(fetchUrlOf(detail), url, "list and detail give the same link");
	assert.deepEqual(findStoredIdLeaks(detail, STORED_IDS), [], detail.text);
	const file = await fx.client(url);
	assert.equal(file.status, 200, file.text);
	assert.equal(file.text, BYTES.toString());
});

test("an owner's record names the instance by the stored id, and the link works", async (t) => {
	const fx = await oneInstanceFixture(t);
	const list = await fx.owner(`/v1/streams/attachments/records?${OWNER}`);
	const url = fetchUrlOf(list);
	assert.equal(url, `/v1/blobs/${encodeURIComponent(BLOB_ID)}?instance_id=${INTERNAL_A}`);
	const file = await fx.owner(`${url}&${OWNER}`);
	assert.equal(file.status, 200, file.text);
	assert.equal(file.text, BYTES.toString());
});

test("an instance the app does not read, another app's handle and a made-up one are one answer: the answer for an unknown blob", async (t) => {
	const fx = await oneInstanceFixture(t);
	const instanceOfBNotHolding = await fx.client(`/v1/blobs/${BLOB_ID}?instance_id=${CLIENT_B}`);
	const madeUp = await fx.client(`/v1/blobs/${BLOB_ID}?instance_id=inst_v1_never_issued`);
	const unknownBlob = await fx.client(`/v1/blobs/blob_sha256_${"0".repeat(64)}?instance_id=${CLIENT_A}`);
	for (const [label, reply] of [["held by a sibling instance only", instanceOfBNotHolding], ["made up", madeUp], ["unknown blob", unknownBlob]] as const) {
		assert.equal(reply.status, 404, `${label}: ${reply.text}`);
		assert.equal((reply.body.error as { code: string }).code, "blob_not_found", label);
		assert.deepEqual(findStoredIdLeaks(reply, STORED_IDS), [], `${label}: ${reply.text}`);
	}
	assert.deepEqual(withoutRequestId(instanceOfBNotHolding), withoutRequestId(unknownBlob));
	assert.deepEqual(withoutRequestId(madeUp), withoutRequestId(unknownBlob));
});

test("the same file in two instances is read from the instance the link names", async (t) => {
	const fx = await oneInstanceFixture(t);
	await seedBlob(INTERNAL_B, "att-b");
	const rows = (await fx.client("/v1/streams/attachments/records")).body.data as { data: { blob_ref: { fetch_url: string } }; instance_id: string }[];
	assert.deepEqual(rows.map((row) => row.instance_id).sort(), [CLIENT_A, CLIENT_B]);
	for (const row of rows) {
		assert.match(row.data.blob_ref.fetch_url, new RegExp(`instance_id=${row.instance_id}$`), "each row's link names its own instance");
		const file = await fx.client(row.data.blob_ref.fetch_url);
		assert.equal(file.status, 200, file.text);
		assert.equal(file.text, BYTES.toString());
	}
});

test("a saved stored id still selects the instance, and a handle works under connection_id too", async (t) => {
	const fx = await oneInstanceFixture(t);
	for (const selector of [`instance_id=${CLIENT_A}`, `connection_id=${CLIENT_A}`, `connection_id=${INTERNAL_A}`]) {
		const file = await fx.client(`/v1/blobs/${BLOB_ID}?${selector}`);
		assert.equal(file.status, 200, `${selector}: ${file.text}`);
	}
});

test("owner reads without an instance are unchanged: the bare link still serves the file", async (t) => {
	const fx = await oneInstanceFixture(t);
	const bare = await fx.owner(`/v1/blobs/${BLOB_ID}?${OWNER}`);
	assert.equal(bare.status, 200, bare.text);
	const unknownInstance = await fx.owner(`/v1/blobs/${BLOB_ID}?${OWNER}&instance_id=cin_never_existed`);
	assert.equal(unknownInstance.status, 404, unknownInstance.text);
	assert.equal((unknownInstance.body.error as { code: string }).code, "blob_not_found");
});
