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
import { assertNoStoredIds, clientReadScope, projectClientLinks, projectClientRow } from "../server/pairwise-rs-list.ts";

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

// What distinguishes one request from another (ids, clock, trace) is not part of the answer.
const PER_REQUEST_HEADER = /request|trace|date|etag|length/i;

const withoutRequestId = (reply: Reply) => {
	const error = { ...(reply.body.error as Record<string, unknown>) };
	delete error.request_id;
	const headers = (JSON.parse(reply.headers) as [string, string][]).filter(([name]) => !PER_REQUEST_HEADER.test(name));
	return { error, headers, status: reply.status };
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

test("an owner may name the file's instance by the handle the owner's rows carry", async (t) => {
	const fx = await oneInstanceFixture(t);
	const rows = (await fx.owner(`/v1/streams/attachments/records?${OWNER}`)).body.data as { instance_id: string }[];
	const handle = rows[0]?.instance_id as string;
	assert.notEqual(handle, INTERNAL_A, "the row carries the owner's handle");
	const file = await fx.owner(`/v1/blobs/${BLOB_ID}?instance_id=${handle}&${OWNER}`);
	assert.equal(file.status, 200, file.text);
	assert.equal(file.text, BYTES.toString());
	for (const path of ["/v1/streams", "/v1/streams/attachments", "/v1/streams/attachments/records"]) {
		const reply = await fx.owner(`${path}?connection_id=${handle}&${OWNER}`);
		assert.equal(reply.status, 200, `${path}: ${reply.text}`);
	}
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

test("an app names the instance by its handle under instance_id; a stored id is not a selector for a file", async (t) => {
	const fx = await oneInstanceFixture(t);
	for (const selector of [`instance_id=${CLIENT_A}`, `instance_id=${CLIENT_A}&connection_id=${CLIENT_A}`]) {
		const file = await fx.client(`/v1/blobs/${BLOB_ID}?${selector}`);
		assert.equal(file.status, 200, `${selector}: ${file.text}`);
	}
	// A file link has only ever carried the app's handle, so a stored id (even the app's own) answers as an unknown instance.
	const unknown = await fx.client(`/v1/blobs/${BLOB_ID}?instance_id=inst_v1_never_issued`);
	for (const selector of [`instance_id=${INTERNAL_A}`]) {
		const file = await fx.client(`/v1/blobs/${BLOB_ID}?${selector}`);
		assert.equal(file.status, 404, `${selector}: ${file.text}`);
		assert.equal((file.body.error as { code: string }).code, "blob_not_found", selector);
		assert.deepEqual(findStoredIdLeaks(file, STORED_IDS), [], `${selector}: ${file.text}`);
		assert.deepEqual(withoutRequestId(file), withoutRequestId(unknown), `${selector}: the same answer, headers included`);
	}
});

// A token whose source declares no instance has no bindings and a grant that names none. The server's token check
// refuses such a grant before any route runs, so this is checked on the list projection itself, with the rows the
// server writes: a record whose file link carries a stored id, and an expanded child that does too.
test("a token with no instance handles gets the bare file link, and no stored id, on a row and on an expanded child", () => {
	const scope = clientReadScope({
		client_id: "c",
		grant: { source: { id: "https://sources.example/x", kind: "connector" }, streams: [{ name: "attachments" }] },
		pdpp_instance_bindings: [],
		subject_id: "s",
	} as unknown as Parameters<typeof clientReadScope>[0]);
	const link = `/v1/blobs/${encodeURIComponent(BLOB_ID)}?instance_id=${INTERNAL_A}`;
	const row = {
		connection_id: INTERNAL_A,
		data: { blob_ref: { blob_id: BLOB_ID, fetch_url: link }, id: "att-a" },
		expanded: {
			children: { data: [{ connection_id: INTERNAL_A, data: { blob_ref: { blob_id: BLOB_ID, fetch_url: link } }, object: "record" }], object: "list" },
			one: { data: { blob_ref: { blob_id: BLOB_ID, fetch_url: link } }, object: "record" },
		},
		object: "record",
	};
	const projected = projectClientRow(row, scope.mapFor("attachments") as never);
	const text = JSON.stringify(projected);
	assert.equal(text.includes(INTERNAL_A), false, text);
	assert.equal(text.includes("instance_id="), false, text);
	assert.equal(text.split(`/v1/blobs/${encodeURIComponent(BLOB_ID)}`).length - 1, 3, "every file link is still there, bare");
	assert.doesNotThrow(() => assertNoStoredIds({ data: [projected] }, [INTERNAL_A]));
});

test("the reply scan reads the file link the server wrote inside a record's data", () => {
	const body = { data: [{ data: { blob_ref: { blob_id: BLOB_ID, fetch_url: `/v1/blobs/x?instance_id=${INTERNAL_A}` } }, object: "record" }] };
	assert.throws(() => assertNoStoredIds(body, [INTERNAL_A]));
	// The person's own content is still not scanned.
	assert.doesNotThrow(() => assertNoStoredIds({ data: [{ data: { note: INTERNAL_A }, object: "record" }] }, [INTERNAL_A]));
});

test("a search hit whose link names an instance outside the app's set loses the link; a link naming its own is kept", () => {
	const scope = clientReadScope({
		client_id: "c",
		grant: { source: { id: "https://sources.example/x", kind: "connector" }, streams: [{ instance_ids: [INTERNAL_A], name: "attachments" }] },
		subject_id: "s",
		pdpp_instance_bindings: [{ instance_id: CLIENT_A, rs_instance: INTERNAL_A, source_id: "https://sources.example/x", stream: "attachments" }],
	} as unknown as Parameters<typeof clientReadScope>[0]);
	const links = projectClientLinks(
		{
			foreign_handle: "/v1/blobs/b?instance_id=inst_v1_someone_elses",
			foreign_stored: "/v1/streams/s/records?connection_id=cin_not_mine",
			own_handle: `/v1/blobs/b?instance_id=${CLIENT_A}`,
			own_stored: `/v1/streams/s/records?connection_id=${INTERNAL_A}`,
		},
		scope.all,
		scope.storedIds,
	);
	assert.deepEqual(links, {
		own_handle: `/v1/blobs/b?instance_id=${CLIENT_A}`,
		own_stored: `/v1/streams/s/records?instance_id=${CLIENT_A}`,
	});
});

test("an owner's file request names its instance too: without one it is refused, whatever else it carries", async (t) => {
	const fx = await oneInstanceFixture(t);
	for (const selector of ["", `connection_id=${INTERNAL_A}&`, `connector_instance_id=${INTERNAL_A}&`]) {
		const bare = await fx.owner(`/v1/blobs/${BLOB_ID}?${selector}${OWNER}`);
		assert.equal(bare.status, 400, `${selector}: ${bare.text}`);
		const error = bare.body.error as { code: string; message: string; param: string };
		assert.deepEqual([error.code, error.param], ["invalid_request", "instance_id"], selector);
		assert.match(error.message, /fetch_url/);
	}
	const unknownInstance = await fx.owner(`/v1/blobs/${BLOB_ID}?${OWNER}&instance_id=cin_never_existed`);
	assert.equal(unknownInstance.status, 404, unknownInstance.text);
	assert.equal((unknownInstance.body.error as { code: string }).code, "blob_not_found");
});

// Core: "The resource server MUST reject a blob request without it with 400 `invalid_request`." An app that saved a
// link from before the link named the instance reads the record again and gets one that does.
test("an app's old saved file link, with no instance, is refused with 400 and says how to recover; the link from a fresh read works", async (t) => {
	const fx = await oneInstanceFixture(t);
	const saved = await fx.client(`/v1/blobs/${BLOB_ID}`);
	assert.equal(saved.status, 400, saved.text);
	const error = saved.body.error as { code: string; message: string; param: string };
	assert.equal(error.code, "invalid_request");
	assert.equal(error.param, "instance_id");
	assert.match(error.message, /read the record again/i);
	assert.match(error.message, /fetch_url/);
	assert.deepEqual(findStoredIdLeaks(saved, STORED_IDS), [], saved.text);
	const fresh = await fx.client(fetchUrlOf(await fx.client("/v1/streams/attachments/records")));
	assert.equal(fresh.status, 200, fresh.text);
	assert.equal(fresh.text, BYTES.toString());
});

test("the missing-instance refusal comes before any lookup: an unknown blob without an instance is 400, not 404", async (t) => {
	const fx = await oneInstanceFixture(t);
	const unknown = await fx.client(`/v1/blobs/blob_sha256_${"0".repeat(64)}`);
	assert.equal(unknown.status, 400, unknown.text);
	assert.equal((unknown.body.error as { code: string }).code, "invalid_request");
});

test("another selector key does not stand in for instance_id: connection_id or connector_instance_id alone is 400", async (t) => {
	const fx = await oneInstanceFixture(t);
	for (const selector of [`connection_id=${CLIENT_A}`, `connection_id=${INTERNAL_A}`, `connector_instance_id=${INTERNAL_A}`]) {
		const file = await fx.client(`/v1/blobs/${BLOB_ID}?${selector}`);
		assert.equal(file.status, 400, `${selector}: ${file.text}`);
		const error = file.body.error as { code: string; param: string };
		assert.equal(error.code, "invalid_request", selector);
		assert.equal(error.param, "instance_id", selector);
		assert.deepEqual(findStoredIdLeaks(file, STORED_IDS), [], `${selector}: ${file.text}`);
	}
});
