// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { getDb } from "../server/db.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { CLIENT_A, CLIENT_B, CLIENT_TOKEN, INTERNAL_A, INTERNAL_B, makeFixture } from "./helpers/pairwise-rs-read-fixture.ts";

// An app holds a grant over two connections of one source, A and B, and the owner deletes B. Core: a client request that
// needs a handle whose binding names no stored instance fails with 403 `grant_invalid`.
const ROUTES = [
	["records-list", "/v1/streams/top_artists/records?limit=10"],
	["aggregate", "/v1/streams/top_artists/aggregate?metric=count"],
	["stream-detail", "/v1/streams/top_artists?"],
	["streams-list", "/v1/streams?"],
	["schema", "/v1/schema?stream=top_artists"],
	["search", "/v1/search?q=application"],
] as const;

test("an app whose grant names a deleted connection is refused, and still reads the connection that is left by naming it", async (t) => {
	const fx = await makeFixture(t);
	const remove = async (table: "connector_instances" | "records", id: string) =>
		process.env.CORE1_DETAIL_PG === "1"
			? await postgresQuery(`DELETE FROM ${table} WHERE connector_instance_id = $1`, [id])
			: getDb().prepare(`DELETE FROM ${table} WHERE connector_instance_id = ?`).run(id);
	for (const [label, path] of ROUTES) {
		const before = await fx.client(path);
		assert.equal(before.status, 200, `${label} before: ${before.text}`);
	}
	await remove("connector_instances", INTERNAL_B);
	const archived = await fx.client("/v1/streams/top_artists/records?limit=10");
	assert.equal(archived.status, 200, `a lost row that left its records is not a deleted connection: ${archived.text}`);
	await remove("records", INTERNAL_B);
	for (const [label, path] of ROUTES) {
		for (const selector of ["", `&instance_id=${CLIENT_B}`]) {
			const gone = await fx.client(`${path}${selector}`);
			assert.equal(gone.status, 403, `${label}${selector}: ${gone.text}`);
			assert.equal((gone.body.error as { code?: string }).code, "grant_invalid", `${label}${selector}`);
			assert.ok(!gone.text.includes(INTERNAL_A) && !gone.text.includes(INTERNAL_B), `${label}${selector} names no stored id`);
		}
		const left = await fx.client(`${path}&instance_id=${CLIENT_A}`);
		assert.equal(left.status, 200, `${label} of the connection that is left: ${left.text}`);
	}

	// The stored connection and the deleted one are granted on different streams: selecting the stored one needs no other.
	const token = fx.introspection.get(CLIENT_TOKEN) as {
		authorization_details: { streams: { instance_ids: string[]; name: string }[] }[];
		pdpp_instance_bindings: { instance_id: string; stream: string }[];
	};
	for (const stream of token.authorization_details[0]?.streams ?? []) {
		stream.instance_ids = [stream.name === "top_artists" ? INTERNAL_A : INTERNAL_B];
	}
	token.pdpp_instance_bindings = token.pdpp_instance_bindings.filter(
		(row) => row.instance_id === (row.stream === "top_artists" ? CLIENT_A : CLIENT_B),
	);
	const selected = await fx.client(`/v1/schema?instance_id=${CLIENT_A}`);
	assert.equal(selected.status, 200, `schema of the stored connection: ${selected.text}`);
	const whole = await fx.client("/v1/schema");
	assert.equal(whole.status, 403, `schema of the whole grant: ${whole.text}`);
});
