// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
	assertNoInternalIds,
	CLIENT_A,
	CLIENT_B,
	CLIENT_TOKEN,
	CONNECTOR_ID,
	INTERNAL_A,
	INTERNAL_INACTIVE,
	makeFixture,
	OWNER_A,
	OWNER_B,
	OWNER_TOKEN,
} from "./helpers/pairwise-rs-read-fixture.ts";

test("authenticated client and owner record detail use pairwise instance handles", async (t) => {
	const fx = await makeFixture(t);
	const requests = [
		[
			"client canonical handle",
			() =>
				fx.client(
					`/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}`,
				),
			CLIENT_A,
			"application A",
		],
		[
			"client deprecated alias",
			() =>
				fx.client(
					`/v1/streams/top_artists/records/shared?connection_id=${CLIENT_A}`,
				),
			CLIENT_A,
			"application A",
		],
		[
			"owner canonical handle",
			() =>
				fx.owner(
					`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`,
				),
			OWNER_A,
			"application A",
		],
		[
			"owner deprecated alias",
			() =>
				fx.owner(
					`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&connection_id=${OWNER_A}`,
				),
			OWNER_A,
			"application A",
		],
	] as const;
	const replies = await Promise.all(
		requests.map(async ([label, request]) => [label, await request()] as const),
	);
	for (let i = 0; i < replies.length; i++) {
		const [label, reply] = replies[i]!;
		const [, , expectedHandle, expectedName] = requests[i]!;
		assert.equal(reply.status, 200, `${label}: ${reply.text}`);
		assert.equal(
			reply.body.instance_id,
			expectedHandle,
			`${label} must emit a public handle`,
		);
		assert.equal(
			(reply.body.data as Record<string, unknown>)?.name,
			expectedName,
			`${label} selected wrong application data`,
		);
		assertNoInternalIds(reply.text);
		assert.equal(
			Object.hasOwn(reply.body, "connection_id"),
			false,
			`${label} must not emit an internal selector`,
		);
	}
});

test("detail selectors reject conflicting, malformed, or missing selection before lookup, and answer a stored selector in scope with public ids", async (t) => {
	const fx = await makeFixture(t);
	const cases = [
		[
			"same aliases",
			`/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}&connection_id=${CLIENT_A}`,
			200,
			CLIENT_A,
		],
		[
			"different aliases",
			`/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}&connection_id=${CLIENT_B}`,
			400,
			null,
		],
		[
			"duplicate selector",
			`/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}&instance_id=${CLIENT_A}`,
			400,
			null,
		],
		[
			"empty selector",
			"/v1/streams/top_artists/records/shared?instance_id=",
			400,
			null,
		],
		[
			"stored selector inside the caller's grant",
			`/v1/streams/top_artists/records/shared?instance_id=${INTERNAL_A}`,
			200,
			CLIENT_A,
		],
		[
			"missing selector before unique lookup",
			"/v1/streams/top_artists/records/unique-a",
			400,
			null,
		],
	] as const;
	const replies = await Promise.all(
		cases.map(async ([label, path, status, handle]) => ({
			label,
			path,
			status,
			handle,
			reply: await fx.client(path),
		})),
	);
	const failures: string[] = [];
	for (const { label, status, handle, reply } of replies) {
		if (reply.status !== status)
			failures.push(`${label}: expected ${status}, got ${reply.status}`);
		if (handle && reply.body.instance_id !== handle)
			failures.push(`${label}: wrong public instance_id`);
		try {
			assertNoInternalIds(reply.text);
		} catch {
			failures.push(`${label}: response disclosed an internal selector`);
		}
	}
	assert.deepEqual(failures, []);
});

test("record detail projects the pairwise handle to expanded child envelopes", async (t) => {
	const fx = await makeFixture(t);
	const reply = await fx.owner(
		`/v1/streams/parents/records/parent-a?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}&expand=children`,
	);
	assert.equal(reply.status, 200, reply.text);
	assert.equal(reply.body.instance_id, OWNER_A);
	assert.equal(
		(reply.body.data as Record<string, unknown>)?.name,
		"parent application data",
	);
	const expanded = reply.body.expanded as Record<
		string,
		Record<string, unknown>
	>;
	const children = expanded.children!.data as Array<Record<string, unknown>>;
	assert.equal(children[0]?.instance_id, OWNER_A);
	assert.equal(
		(children[0]?.data as Record<string, unknown>)?.name,
		"child application data",
	);
	assertNoInternalIds(reply.text);
});

// The projection refuses a top-level `expanded` that is not a relation map, so a stored read must never carry one
// that is null. Both stores write `expanded` as `{}` and fill it only when a relation was requested; nothing writes
// null at that level (the only null is one relation's own has_one-with-no-match value, inside the map).
test("a stored record read has no top-level expanded unless one was requested, and then it is a map", async (t) => {
	const fx = await makeFixture(t);
	const plain = await fx.owner(
		`/v1/streams/parents/records/parent-a?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`,
	);
	assert.equal(plain.status, 200, plain.text);
	assert.equal("expanded" in plain.body, false, "no expand requested, no expanded member");
	const asked = await fx.owner(
		`/v1/streams/parents/records/parent-a?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}&expand=children`,
	);
	assert.equal(asked.status, 200, asked.text);
	const expanded = asked.body.expanded;
	assert.ok(expanded && typeof expanded === "object" && !Array.isArray(expanded), "expanded is a relation map");
});

test("client detail keeps the current expansion restriction", async (t) => {
	const fx = await makeFixture(t);
	const reply = await fx.client(
		`/v1/streams/parents/records/parent-a?instance_id=${CLIENT_A}&expand=children`,
	);
	assert.equal(reply.status, 400, reply.text);
	assert.equal(
		(reply.body.error as Record<string, unknown>)?.code,
		"invalid_request",
	);
	assert.equal(
		(reply.body.error as Record<string, unknown>)?.param,
		"expand",
	);
	assertNoInternalIds(reply.text);
});

test("owner detail requires a selector before looking up a uniquely present record", async (t) => {
	const fx = await makeFixture(t);
	const reply = await fx.owner(
		`/v1/streams/top_artists/records/unique-a?connector_id=${CONNECTOR_ID}`,
	);
	assert.equal(reply.status, 400, reply.text);
	assert.equal(
		(reply.body.error as Record<string, unknown>)?.code,
		"invalid_request",
	);
	assertNoInternalIds(reply.text);
});

test("detail validates every authenticated client binding before selector narrowing", async (t) => {
	const fx = await makeFixture(t);
	const bindings = fx.introspection.get(CLIENT_TOKEN)!
		.pdpp_instance_bindings as Array<Record<string, unknown>>;
	bindings[1]!.rs_instance = "cin_unowned_unselected";
	const reply = await fx.client(
		`/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}`,
	);
	assert.equal(reply.status, 403, reply.text);
	assertNoInternalIds(reply.text);
});

test("owner detail validates every binding's shape and uniqueness before selector narrowing", async (t) => {
	const fx = await makeFixture(t);
	const bindings = fx.introspection.get(OWNER_TOKEN)!
		.pdpp_instance_bindings as Array<Record<string, unknown>>;
	bindings[1]!.instance_id = OWNER_A;
	const reply = await fx.owner(
		`/v1/streams/top_artists/records/unique-a?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`,
	);
	assert.equal(reply.status, 403, reply.text);
	assertNoInternalIds(reply.text);
});

test("an owner connection disconnected since the token was issued does not block a read of another, and is itself still read", async (t) => {
	const fx = await makeFixture(t);
	const bindings = fx.introspection.get(OWNER_TOKEN)!
		.pdpp_instance_bindings as Array<Record<string, unknown>>;
	// The second connection is now disconnected, and holds no record: the token still carries its binding.
	bindings[1]!.rs_instance = INTERNAL_INACTIVE;
	const live = await fx.owner(
		`/v1/streams/top_artists/records/unique-a?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`,
	);
	assert.equal(live.status, 200, live.text);
	assert.equal(live.body.instance_id, OWNER_A);
	const disconnected = await fx.owner(
		`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_B}`,
	);
	assert.equal(disconnected.status, 404, disconnected.text);
	assertNoInternalIds(disconnected.text);
});
