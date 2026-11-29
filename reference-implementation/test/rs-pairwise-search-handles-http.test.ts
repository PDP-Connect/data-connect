// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
	assertNoInternalIds,
	CLIENT_A,
	CLIENT_B,
	CONNECTOR_ID,
	INTERNAL_A,
	INTERNAL_B,
	makeFixture,
} from "./helpers/pairwise-rs-read-fixture.ts";

interface Row {
	id: string;
	instance_id?: string;
	connection_id?: string;
	connector_instance_id?: string;
	links?: { self?: string };
	data: { name: string };
}

const rowsOf = (body: Record<string, unknown>): Row[] => body.data as Row[];

test("a client's schema and warnings name connections by handle and never by stored id", async (t) => {
	const fx = await makeFixture(t);
	const schema = await fx.client("/v1/schema");
	assert.equal(schema.status, 200, schema.text);
	assertNoInternalIds(schema.text);

	const search = await fx.client("/v1/search?q=application");
	assert.equal(search.status, 200, search.text);
	assertNoInternalIds(search.text);
	assert.match(search.text, new RegExp(CLIENT_A), "the skipped-source warning quotes the handle");
});

test("a client's list rows carry the handle alone, and each row's self link opens that row", async (t) => {
	const fx = await makeFixture(t);
	const list = await fx.client("/v1/streams/top_artists/records?limit=10");
	assert.equal(list.status, 200, list.text);
	assertNoInternalIds(list.text);
	const rows = rowsOf(list.body);
	assert.deepEqual(
		rows.map((row) => row.instance_id).sort(),
		[CLIENT_A, CLIENT_A, CLIENT_B],
	);
	for (const row of rows) {
		assert.equal(Object.hasOwn(row, "connection_id"), false);
		assert.equal(Object.hasOwn(row, "connector_instance_id"), false);
		const self = row.links?.self;
		if (self === undefined) continue;
		const opened = await fx.client(self);
		assert.equal(opened.status, 200, `${self}: ${opened.text}`);
		assert.equal(opened.body.instance_id, row.instance_id);
		assert.deepEqual(opened.body.data, row.data);
	}
});

test("an owner's list rows keep their stored identity", async (t) => {
	const fx = await makeFixture(t);
	const list = await fx.owner(
		`/v1/streams/top_artists/records?limit=10&connector_id=${CONNECTOR_ID}`,
	);
	assert.equal(list.status, 200, list.text);
	assert.deepEqual(
		rowsOf(list.body).map((row) => [row.connection_id, row.instance_id]).sort(),
		[
			[INTERNAL_A, INTERNAL_A],
			[INTERNAL_A, INTERNAL_A],
			[INTERNAL_B, INTERNAL_B],
		],
	);
});

test("list routes narrow by instance_id and refuse an unknown or conflicting handle", async (t) => {
	const fx = await makeFixture(t);
	const narrowed = await fx.client(
		`/v1/streams/top_artists/records?limit=10&instance_id=${CLIENT_B}`,
	);
	assert.equal(narrowed.status, 200, narrowed.text);
	assert.deepEqual(
		rowsOf(narrowed.body).map((row) => [row.id, row.instance_id]),
		[["shared", CLIENT_B]],
	);
	assertNoInternalIds(narrowed.text);

	const unknown = await fx.client("/v1/streams/top_artists/records?instance_id=inst_v1_nobody");
	assert.equal(unknown.status, 404, unknown.text);
	const conflict = await fx.client(
		`/v1/streams/top_artists/records?instance_id=${CLIENT_A}&connection_id=${INTERNAL_B}`,
	);
	assert.equal(conflict.status, 400, conflict.text);
	assertNoInternalIds(unknown.text + conflict.text);
});
