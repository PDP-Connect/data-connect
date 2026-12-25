// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

import {
	assertNoInternalIds,
	CLIENT_A,
	CLIENT_B,
	CLIENT_TOKEN,
	CONNECTOR_ID,
	INTERNAL_A,
	INTERNAL_INACTIVE,
	ingestRecord,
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

test("an app's record does not change when a field outside its grant does; the owner still gets the stored size", async (t) => {
	const fx = await makeFixture(t);
	const asApp = `/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}`;
	const asOwner = `/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`;
	const [app, owner] = [await fx.client(asApp), await fx.owner(asOwner)];
	assert.equal(app.status, 200, app.text);
	assert.equal(typeof owner.body.record_json_bytes, "number", owner.text);
	await ingestRecord(
		{ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A },
		{
			data: { id: "shared", name: "application A", observed_at: "2026-03-01T00:00:00.123456Z", rank: 7 },
			emitted_at: "2026-03-05T00:00:00Z",
			key: "shared",
			stream: "top_artists",
		},
	);
	assert.deepEqual((await fx.client(asApp)).body, app.body);
	assert.notEqual((await fx.owner(asOwner)).body.record_json_bytes, owner.body.record_json_bytes);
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

test("the name of the Bearer scheme is read in any case, and no other scheme is", async (t) => {
	const fx = await makeFixture(t);
	const path = `/v1/streams/top_artists/records/unique-a?instance_id=${CLIENT_A}`;
	const expected = await fx.client(path);
	assert.equal(expected.status, 200, expected.text);
	for (const scheme of ["bearer ", "BEARER ", "bEaReR  "]) {
		const reply = await fx.request(path, `${scheme}${CLIENT_TOKEN}`);
		assert.equal(reply.status, 200, `${scheme}: ${reply.text}`);
		assert.deepEqual(reply.body, expected.body);
	}
	for (const header of [`Basic ${CLIENT_TOKEN}`, `bearer${CLIENT_TOKEN}`, `x bearer ${CLIENT_TOKEN}`, CLIENT_TOKEN, "bearer"]) {
		const reply = await fx.request(path, header);
		assert.equal(reply.status, 401, header);
		assert.match(reply.headers, /www-authenticate","Bearer/i);
	}
});

test("a record is read by its key exactly as the list gives it, whatever its length and characters", async (t) => {
	const fx = await makeFixture(t);
	const keys = ["k".repeat(121), "k".repeat(4000), "un été à Paris", "100%20 percent", "a/b?c#d", '["user_1","2026-04-01"]'];
	for (const key of keys) {
		await ingestRecord(
			{ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A },
			{
				data: { id: key, name: `name of ${key}`, observed_at: "2026-03-01T00:00:00Z", rank: 1 },
				emitted_at: "2026-03-01T00:00:00Z",
				key,
				stream: "top_artists",
			},
		);
	}
	const list = await fx.client(`/v1/streams/top_artists/records?instance_id=${CLIENT_A}&limit=50`);
	assert.equal(list.status, 200, list.text);
	const listed = new Map((list.body.data as { data: object; id: string }[]).map((row) => [row.id, row.data]));
	for (const key of keys) {
		assert.ok(listed.has(key), `listed: ${key.slice(0, 40)}`);
		const path = `/v1/streams/top_artists/records/${encodeURIComponent(key)}`;
		const one = await fx.client(`${path}?instance_id=${CLIENT_A}`);
		assert.equal(one.status, 200, `${key.slice(0, 40)}: ${one.text.slice(0, 200)}`);
		assert.equal(one.body.id, key);
		assert.deepEqual(one.body.data, listed.get(key));
		const own = await fx.owner(`${path}?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`);
		assert.equal(own.status, 200, own.text.slice(0, 200));
	}
});

/** Send one request as separate packets: each piece leaves after the server has read the one before it. */
async function sendInPieces(rsUrl: string, pieces: readonly string[]): Promise<string> {
	const socket = connect({ host: "localhost", noDelay: true, port: Number(new URL(rsUrl).port) });
	let reply = "";
	socket.setEncoding("latin1").on("data", (text: string) => (reply += text));
	await once(socket, "connect");
	for (const piece of pieces) {
		await new Promise((sent) => socket.write(piece, sent));
		await setTimeout(25);
	}
	if (!socket.closed) await once(socket, "close");
	return reply;
}

test("a request for a data operation that no route gets has the operation's error form and version", async (t) => {
	const fx = await makeFixture(t);
	const send = (path: string, init: RequestInit = {}) =>
		fetch(`${fx.rsUrl}${path}`, { ...init, headers: { Authorization: `Bearer ${CLIENT_TOKEN}`, ...init.headers } });
	const records = "/v1/streams/top_artists/records";
	for (const [status, code, path, method] of [
		[431, "invalid_request", `${records}/${"k".repeat(20_000)}`, "GET"],
		[400, "invalid_request", `${records}/%zz`, "GET"],
		[404, "not_found", records, "PUT"],
		[404, "not_found", "/v1/blobs/blob_1", "PATCH"],
	] as const) {
		const reply = await send(path, { method });
		const label = `${method} ${path.slice(0, 60)}`;
		assert.equal(reply.status, status, label);
		assert.equal(reply.headers.get("pdpp-version"), "0.1", label);
		const { error } = (await reply.json()) as { error: Record<string, unknown> };
		assert.equal(error.code, code, label);
		assert.equal(typeof error.type, "string", label);
		assert.equal(error.request_id, reply.headers.get("request-id"), label);
		assert.ok(error.request_id, label);
		// A version this server does not have is not selected, so no version is stated.
		const other = await send(path, { headers: { "PDPP-Version": "9.9" }, method });
		assert.equal(other.status, status, label);
		assert.equal(other.headers.get("pdpp-version"), null, label);
	}
	// Over a network a long address arrives in several pieces, and the server sees only the last one.
	const key = "k".repeat(10_000);
	for (const [version, stated] of [["", true], ["PDPP-Version: 0.1\r\n", true], ["PDPP-Version: 9.9\r\n", false]] as const) {
		const reply = await sendInPieces(fx.rsUrl, [`GET ${records}/${key}`, `${key} HTTP/1.1\r\nHost: x\r\n${version}\r\n`]);
		assert.match(reply, /^HTTP\/1\.1 431 /);
		assert.equal(/\r\npdpp-version: 0\.1\r\n/i.test(reply), stated, `${version || "no version"}: ${reply}`);
		const { error } = JSON.parse(reply.slice(reply.indexOf("\r\n\r\n"))) as { error: Record<string, unknown> };
		assert.deepEqual([error.code, error.type], ["invalid_request", "invalid_request_error"]);
	}
	const elsewhere = await send("/v1/no-such-address");
	assert.equal(elsewhere.status, 404);
	assert.equal(elsewhere.headers.get("pdpp-version"), null);
	assert.deepEqual(await elsewhere.json(), {
		error: "Not Found",
		message: "Route GET:/v1/no-such-address not found",
		statusCode: 404,
	});
});
