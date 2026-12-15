// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
	CLIENT_A,
	CLIENT_B,
	INTERNAL_A,
	INTERNAL_B,
	INTERNAL_C,
	INTERNAL_FOREIGN,
	makeFixture,
	type Reply,
} from "./helpers/pairwise-rs-read-fixture.ts";
import { findStoredIdLeaks } from "./helpers/stored-id-leak-scan.ts";

const STORED_IDS = [INTERNAL_A, INTERNAL_B, INTERNAL_C, INTERNAL_FOREIGN];

function assertNoLeak(label: string, reply: Reply): void {
	assert.deepEqual(findStoredIdLeaks(reply, STORED_IDS), [], `${label}: ${reply.text}`);
}

function rowsOf(reply: Reply): Record<string, unknown>[] {
	assert.equal(reply.status, 200, reply.text);
	return reply.body.data as Record<string, unknown>[];
}

// An app is given its own handle for an instance on every row, the same one the single record names, and never a stored id.
test("list rows name the instance by the app's handle and carry no stored id", async (t) => {
	const fx = await makeFixture(t);
	const list = await fx.client("/v1/streams/top_artists/records");
	assertNoLeak("list", list);
	const rows = rowsOf(list);
	assert.equal(rows.length, 3);
	for (const row of rows) {
		assert.ok([CLIENT_A, CLIENT_B].includes(row.instance_id as string), `row instance_id ${row.instance_id}`);
		assert.equal(Object.hasOwn(row, "connection_id"), false);
		assert.equal(Object.hasOwn(row, "connector_instance_id"), false);
	}
	const detail = await fx.client(`/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}`);
	const listed = rows.find((row) => row.id === "shared" && row.instance_id === CLIENT_A);
	assert.equal((detail.body as { instance_id?: unknown }).instance_id, listed?.instance_id, "list and detail name the instance alike");
});

// A selector an app echoes back from a row resolves on the list route: the handle, and a saved link's stored id.
test("a handle taken from a row selects that instance on the list route; a saved stored id still works; others are one answer", async (t) => {
	const fx = await makeFixture(t);
	for (const selector of [`instance_id=${CLIENT_A}`, `connection_id=${CLIENT_A}`, `connection_id=${INTERNAL_A}`]) {
		const reply = await fx.client(`/v1/streams/top_artists/records?${selector}`);
		assertNoLeak(selector, reply);
		const rows = rowsOf(reply);
		assert.deepEqual(rows.map((row) => row.instance_id), [CLIENT_A, CLIENT_A], selector);
		const links = reply.body.links as Record<string, unknown>;
		assert.match(String(links.self), new RegExp(`instance_id=${CLIENT_A}`), "the link echoes the handle");
	}
	const outside = await fx.client(`/v1/streams/top_artists/records?connection_id=${INTERNAL_C}`);
	const unknown = await fx.client("/v1/streams/top_artists/records?connection_id=cin_never_existed");
	assert.equal(outside.status, 403);
	assert.equal(outside.status, unknown.status);
	const bare = (error: unknown) => {
		const copy = { ...(error as Record<string, unknown>) };
		delete copy.request_id;
		return copy;
	};
	assert.deepEqual(bare(outside.body.error), bare(unknown.body.error));
	assertNoLeak("outside", outside);
	assertNoLeak("unknown", unknown);
	const clash = await fx.client(`/v1/streams/top_artists/records?instance_id=${CLIENT_A}&connection_id=${CLIENT_B}`);
	assert.equal(clash.status, 400, clash.text);
	assertNoLeak("clash", clash);
});

// Cursors keep their format, so a cursor issued before the change resumes the same page; a cursor from another
// selection or another token is refused, and never answers a wrong page.
test("a page cursor resumes through the handle and a cursor issued earlier still resumes", async (t) => {
	const fx = await makeFixture(t);
	const first = await fx.client(`/v1/streams/top_artists/records?limit=1&instance_id=${CLIENT_A}`);
	assertNoLeak("first page", first);
	const cursor = String(first.body.next_cursor);
	assert.ok(first.body.has_more === true && cursor.length > 8, first.text);
	// Resumed by the old selector form (the stored id a saved link names) and by the handle: the same second page.
	const byHandle = await fx.client(`/v1/streams/top_artists/records?limit=1&instance_id=${CLIENT_A}&cursor=${cursor}`);
	const byStored = await fx.client(`/v1/streams/top_artists/records?limit=1&connection_id=${INTERNAL_A}&cursor=${cursor}`);
	assertNoLeak("resume by handle", byHandle);
	assertNoLeak("resume by stored id", byStored);
	assert.equal(byHandle.status, 200, byHandle.text);
	assert.deepEqual(rowsOf(byStored), rowsOf(byHandle));
	assert.notDeepEqual(rowsOf(byHandle), rowsOf(first), "the second page is not the first");
	const garbage = await fx.client(`/v1/streams/top_artists/records?limit=1&instance_id=${CLIENT_A}&cursor=pdc_not-a-cursor-issued-here`);
	assert.ok(garbage.status >= 400 && garbage.status < 500, garbage.text);
	assertNoLeak("bad cursor", garbage);
});

test("a change feed names instances by handle and its next link carries no stored id", async (t) => {
	const fx = await makeFixture(t);
	const feed = await fx.client("/v1/streams/top_artists/records?changes_since=beginning");
	assertNoLeak("changes", feed);
	assert.deepEqual(
		rowsOf(feed).map((row) => row.instance_id).sort(),
		[CLIENT_A, CLIENT_A, CLIENT_B],
	);
	assert.match(String(feed.body.next_changes_since), /^pdc_/);
});

// The console and the command-line tool read as the owner, by stored id. Owner reads are a separate map and stay as they were.
test("owner list reads are unchanged: rows keep the stored members and the stored-id selector works", async (t) => {
	const fx = await makeFixture(t);
	const owner = "connector_id=pairwise-detail-fixture";
	const reply = await fx.owner(`/v1/streams/top_artists/records?${owner}&connection_id=${INTERNAL_A}`);
	const rows = rowsOf(reply);
	assert.equal(rows.length, 2);
	for (const row of rows) {
		assert.equal(row.connection_id, INTERNAL_A);
		assert.equal(row.connector_instance_id, INTERNAL_A);
		assert.equal(row.instance_id, INTERNAL_A);
	}
	assert.match(String((reply.body.links as Record<string, unknown>).self), new RegExp(`connection_id=${INTERNAL_A}`));
});

test("the stream list names each instance by handle, takes the handle as a selector, and shows no stored id", async (t) => {
	const fx = await makeFixture(t);
	const all = await fx.client("/v1/streams");
	assertNoLeak("streams", all);
	const rows = rowsOf(all);
	assert.ok(rows.length > 0);
	for (const row of rows) {
		assert.ok([CLIENT_A, CLIENT_B].includes(row.instance_id as string), JSON.stringify(row));
		assert.equal(Object.hasOwn(row, "connection_id"), false);
		assert.equal(Object.hasOwn(row, "connector_instance_id"), false);
	}
	for (const selector of [`instance_id=${CLIENT_A}`, `connection_id=${INTERNAL_A}`]) {
		const one = await fx.client(`/v1/streams?${selector}`);
		assertNoLeak(selector, one);
		assert.deepEqual([...new Set(rowsOf(one).map((row) => row.instance_id))], [CLIENT_A], selector);
	}
});
