// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { makeFixture, type Reply } from "./helpers/pairwise-rs-read-fixture.ts";

// Core "Query model" (spec-core.md): a resource server validates request syntax, resolves the active grant, and
// authorizes the stream, in that order. A request that is malformed on its face is 400 `invalid_request` whether or
// not the token's grant lists the stream; only a well-formed request on an ungranted stream is 403.

const MALFORMED = [
	["fields and view together", "fields=title&view=summary"],
	["a view from a client", "view=summary"],
	["an empty fields value", "fields="],
	["fields given as an object", "fields[bad]=title"],
	["a count grade outside the vocabulary", "count=lots"],
	["a window grade outside the vocabulary", "window=wide"],
	["an order that is neither asc nor desc", "order=sideways"],
	["a limit that is not a number", "limit=abc"],
	["a limit of zero", "limit=0"],
	["a bad limit next to a field outside the grant", "limit=abc&fields=no_such_field"],
] as const;

function errorOf(reply: Reply): { code: string; message: string; param?: string } {
	return reply.body.error as { code: string; message: string; param?: string };
}

const sameAnswer = (reply: Reply) => {
	const error = { ...(reply.body.error as Record<string, unknown>) };
	Reflect.deleteProperty(error, "request_id");
	return { error, status: reply.status };
};

test("a malformed record-list request is 400 on a stream outside the grant, as on one inside it", async (t) => {
	const fx = await makeFixture(t, { withUngrantedStream: true });
	for (const [label, query] of MALFORMED) {
		const granted = await fx.client(`/v1/streams/top_artists/records?${query}`);
		const outside = await fx.client(`/v1/streams/folders/records?${query}`);
		const missing = await fx.client(`/v1/streams/no_such_stream/records?${query}`);
		assert.equal(granted.status, 400, `${label}, granted: ${granted.text}`);
		assert.equal(outside.status, 400, `${label}, outside the grant: ${outside.text}`);
		assert.equal(errorOf(outside).code, "invalid_request", label);
		assert.equal(Object.hasOwn(outside.body, "data"), false, label);
		// The syntax answer says nothing about whether the stream exists or is granted.
		assert.deepEqual(sameAnswer(outside), sameAnswer(missing), `${label}: ungranted and nonexistent are one answer`);
	}
});

test("a well-formed request on a stream outside the grant is still 403 grant_stream_not_allowed", async (t) => {
	const fx = await makeFixture(t, { withUngrantedStream: true });
	// A limit above the maximum is well formed: it is lowered, never refused.
	for (const query of ["fields=id", "limit=5", "limit=500"]) {
		const outside = await fx.client(`/v1/streams/folders/records?${query}`);
		assert.equal(outside.status, 403, outside.text);
		assert.equal(errorOf(outside).code, "grant_stream_not_allowed");
	}
});

test("a bad limit is named before a field outside the grant", async (t) => {
	const fx = await makeFixture(t, { withUngrantedStream: true });
	const bad = await fx.client("/v1/streams/top_artists/records?limit=abc&fields=no_such_field");
	assert.equal(errorOf(bad).param, "limit", bad.text);
	const good = await fx.client("/v1/streams/top_artists/records?limit=5&fields=no_such_field");
	assert.equal(errorOf(good).param, "fields", good.text);
});

test("the owner's record list rejects the same malformed requests with 400", async (t) => {
	const fx = await makeFixture(t, { withUngrantedStream: true });
	const reply = await fx.owner("/v1/streams/top_artists/records?connector_id=pairwise-detail-fixture&fields=rank&view=summary");
	assert.equal(reply.status, 400, reply.text);
	assert.equal(errorOf(reply).code, "invalid_request");
});

test("a malformed single-record read is 400 on a stream outside the grant too", async (t) => {
	const fx = await makeFixture(t, { withUngrantedStream: true });
	for (const [label, query] of [["fields as an object", "fields[bad]=title"], ["an empty fields value", "fields="]] as const) {
		const outside = await fx.client(`/v1/streams/folders/records/f1?${query}`);
		const missing = await fx.client(`/v1/streams/no_such_stream/records/f1?${query}`);
		assert.equal(outside.status, 400, `${label}: ${outside.text}`);
		assert.deepEqual(sameAnswer(outside), sameAnswer(missing), label);
	}
});
