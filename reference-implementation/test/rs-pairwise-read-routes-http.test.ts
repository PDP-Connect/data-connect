// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
	CLIENT_A,
	CONNECTOR_ID,
	INTERNAL_A,
	INTERNAL_B,
	INTERNAL_C,
	INTERNAL_FOREIGN,
	makeFixture,
	OWNER_A,
} from "./helpers/pairwise-rs-read-fixture.ts";

const STORED_IDS = [INTERNAL_A, INTERNAL_B, INTERNAL_C, INTERNAL_FOREIGN];

// Every route an app reads one record through, by the public handle and by the stored id a saved link carries,
// plus a stored id outside its scope: none shows a stored id in a body, header, link, error or cursor.
test("record detail and field window disclose no stored id to an app or the owner, for a handle, a saved link or an unknown id", async (t) => {
	const fx = await makeFixture(t);
	const owner = `connector_id=${CONNECTOR_ID}&`;
	const routes = [
		["detail", (selector: string) => `/v1/streams/top_artists/records/shared?${selector}`],
		["field window", (selector: string) => `/v1/streams/top_artists/records/shared/field-window?field=name&${selector}`],
	] as const;
	const failures: string[] = [];
	for (const [route, path] of routes) {
		for (const [who, send, handle, prefix] of [
			["client", fx.client, CLIENT_A, ""],
			["owner", fx.owner, OWNER_A, owner],
		] as const) {
			for (const [label, selector, status] of [
				["handle", `instance_id=${handle}`, 200],
				["saved link", `connection_id=${INTERNAL_A}`, 200],
				["id outside the scope", `connection_id=${INTERNAL_C}`, 404],
				["unknown id", "connection_id=cin_never_existed", 404],
				["malformed", `instance_id=${handle}&connection_id=${INTERNAL_A}`, 400],
			] as const) {
				const reply = await send(path(`${prefix}${selector}`));
				const where = `${route} ${who} ${label}`;
				if (reply.status !== status) failures.push(`${where}: expected ${status}, got ${reply.status}: ${reply.text}`);
				for (const id of STORED_IDS) {
					if (reply.text.includes(id)) failures.push(`${where}: body or error names ${id}`);
					if (reply.headers.includes(id)) failures.push(`${where}: a header names ${id}`);
				}
			}
		}
	}
	assert.deepEqual(failures, []);
});

test("an id outside the scope is answered exactly as an id that never existed, on every route", async (t) => {
	const fx = await makeFixture(t);
	for (const path of [
		(id: string) => `/v1/streams/top_artists/records/shared?connection_id=${id}`,
		(id: string) => `/v1/streams/top_artists/records/shared/field-window?field=name&connection_id=${id}`,
	]) {
		const outside = await fx.client(path(INTERNAL_C));
		const unknown = await fx.client(path("cin_never_existed"));
		assert.equal(outside.status, unknown.status);
		const withoutRequestId = (error: unknown) => {
			const copy = { ...(error as Record<string, unknown>) };
			delete copy.request_id;
			return copy;
		};
		assert.deepEqual(withoutRequestId(outside.body.error), withoutRequestId(unknown.body.error));
	}
});

test("a text window says when the searched text is not there, and which rule a wrong range breaks", async (t) => {
	const fx = await makeFixture(t);
	const read = (params: string) =>
		fx.client(`/v1/streams/top_artists/records/shared/field-window?field=name&instance_id=${CLIENT_A}&${params}`);
	const errorOf = (body: { error?: unknown }) => body.error as { code: string; message: string };
	const missing = await read("q=not-in-this-text");
	assert.equal(missing.status, 404);
	assert.equal(errorOf(missing.body).code, "query_not_found");
	assert.equal(missing.text.includes("not-in-this-text"), false);
	for (const [params, message] of [
		["limit_chars=0", "limit_chars must be a positive integer"],
		["offset_chars=-1", "offset_chars must be a non-negative integer"],
		["offset_chars=x", "offset_chars must be an integer"],
		["q=a&offset_chars=1", "q is exclusive with offset_chars"],
		["before_chars=5", "before_chars and after_chars require q"],
		["q=a&before_chars=9000", "before_chars must be <= 8192"],
	] as const) {
		const reply = await read(params);
		assert.equal(reply.status, 400, params);
		assert.equal(errorOf(reply.body).code, "invalid_window");
		assert.equal(errorOf(reply.body).message, message);
	}
});

test("an app's saved link may repeat its connector but cannot silently name a different one", async (t) => {
	const fx = await makeFixture(t, { withBlobStream: true });
	const matching = await fx.client(`/v1/streams/top_artists/records?connector_id=${CONNECTOR_ID}`);
	assert.equal(matching.status, 200, matching.text);
	for (const path of [
		"/v1/streams",
		"/v1/connectors",
		"/v1/schema",
		"/v1/streams/top_artists",
		"/v1/streams/top_artists/records",
		`/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}`,
		`/v1/streams/top_artists/records/shared/field-window?field=name&instance_id=${CLIENT_A}`,
		"/v1/streams/top_artists/aggregate?metric=count",
		`/v1/blobs/missing?instance_id=${CLIENT_A}`,
	]) {
		const reply = await fx.client(`${path}${path.includes("?") ? "&" : "?"}connector_id=other-source`);
		assert.equal(reply.status, 400, path);
		const error = reply.body.error as { code: string; param: string };
		assert.equal(error.code, "invalid_request", path);
		assert.equal(error.param, "connector_id", path);
		assert.ok(!Object.hasOwn(reply.body, "data"), path);
	}
});
