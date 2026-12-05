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

// The list route is not converted by this change: its records still carry the stored id. This pins that fact, so
// the PR cannot claim "no stored ids" for the list; the day the list is converted this assertion flips and goes.
test("record list is not converted by this change and still names the stored id", async (t) => {
	const fx = await makeFixture(t);
	const reply = await fx.client(`/v1/streams/top_artists/records?connection_id=${INTERNAL_A}`);
	assert.equal(reply.status, 200, reply.text);
	assert.ok(reply.text.includes(INTERNAL_A), "the list now hides stored ids: delete this test and extend the route matrix");
});
