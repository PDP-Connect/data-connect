// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
	CLIENT_A,
	CLIENT_TOKEN,
	CONNECTOR_ID,
	INTERNAL_A,
	INTERNAL_B,
	ingestRecord,
	makeFixture,
	OWNER_A,
	SOURCE_ID,
	type Fixture,
	type Reply,
} from "./helpers/pairwise-rs-read-fixture.ts";
import { findStoredIdLeaks } from "./helpers/stored-id-leak-scan.ts";

// Core, "Cross-stream references": a read serves a `resource_ref` with the target's instance only when the caller may
// read that target, and otherwise as exactly `source_id`, `stream` and `redacted: true`.

const LIST = "/v1/streams/mentions/records";
const to = (stream: string, record_id: string | string[], source_id = SOURCE_ID) => ({ record_id, source_id, stream });
const resolved = (stream: string, id: string | string[], instance_id: string) => ({ ...to(stream, id), instance_id });
const redacted = (stream: string, source_id = SOURCE_ID) => ({ redacted: true, source_id, stream });

async function mention(id: string, target: unknown): Promise<void> {
	await ingestRecord(
		{ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A },
		{ data: { id, target }, emitted_at: "2026-03-01T00:00:00Z", key: id, stream: "mentions" },
	);
}

function targets(reply: Reply): Record<string, unknown> {
	assert.equal(reply.status, 200, reply.text);
	const rows = (reply.body.object === "list" ? reply.body.data : [reply.body]) as { data: { target: unknown }; id: string }[];
	return Object.fromEntries(rows.map((row) => [row.id, row.data.target]));
}

type StreamGrant = { fields: string[]; required_fields?: string[]; instance_ids: string[]; name: string; resources?: string[]; time_range?: object };

/** Change the app's grant for one stream, or take the stream out of it. */
function regrant(fx: Fixture, name: string, change: Partial<StreamGrant> | null): void {
	const info = fx.introspection.get(CLIENT_TOKEN) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
	const [detail] = info.authorization_details as { streams: StreamGrant[] }[];
	assert.ok(detail);
	detail.streams = detail.streams.flatMap((stream) =>
		stream.name !== name ? [stream] : change ? [{ ...stream, ...change }] : [],
	);
	const kept = new Set(detail.streams.flatMap((stream) => stream.instance_ids.map((id) => `${stream.name} ${id}`)));
	info.pdpp_instance_bindings = (info.pdpp_instance_bindings as { rs_instance: string; stream: string }[]).filter(
		(binding) => kept.has(`${binding.stream} ${binding.rs_instance}`),
	);
}

test("an app gets a pointer it may follow, in the list and in the record", async (t) => {
	const fx = await makeFixture(t, { withReferenceStream: true });
	await mention("found", to("parents", "parent-a"));
	await mention("gone", to("parents", "never-stored"));
	await mention("elsewhere", to("parents", "parent-a", "https://sources.example/another"));
	await mention("unknown-stream", to("no-such-stream", "x"));
	await mention("other-instance", to("top_artists", "shared"));
	const expected = {
		elsewhere: redacted("parents", "https://sources.example/another"),
		found: resolved("parents", "parent-a", CLIENT_A),
		gone: redacted("parents"),
		"other-instance": resolved("top_artists", "shared", CLIENT_A),
		"unknown-stream": redacted("no-such-stream"),
	};
	const list = await fx.client(LIST);
	assert.deepEqual(targets(list), expected);
	assert.deepEqual(findStoredIdLeaks(list, [INTERNAL_A, INTERNAL_B]), [], list.text);
	for (const [id, target] of Object.entries(expected)) {
		assert.deepEqual(targets(await fx.client(`${LIST}/${id}?instance_id=${CLIENT_A}`)), { [id]: target });
	}
	const followed = await fx.client(`/v1/streams/parents/records/parent-a?instance_id=${CLIENT_A}`);
	assert.equal(followed.status, 200, followed.text);
});

test("an app gets a redacted pointer whenever its grant does not reach the target", async (t) => {
	for (const [label, change] of [
		["the stream", null],
		["the record", { resources: ["some-other-parent"] }],
		["the target's key", { fields: ["name"], required_fields: ["name"] }],
		["the target's instance", { instance_ids: [INTERNAL_B] }],
	] as const) {
		await t.test(label, async (t) => {
			const fx = await makeFixture(t, { withReferenceStream: true });
			await mention("m", to("parents", "parent-a"));
			regrant(fx, "parents", change as Partial<StreamGrant> | null);
			for (const reply of [await fx.client(LIST), await fx.client(`${LIST}/m?instance_id=${CLIENT_A}`)]) {
				assert.deepEqual(targets(reply), { m: redacted("parents") }, label);
				assert.ok(!reply.text.includes("parent-a"), "the hidden target's id is not in the reply");
			}
		});
	}
});

test("the owner gets a pointer to any of their own records of that connection", async (t) => {
	const fx = await makeFixture(t, { withReferenceStream: true });
	await mention("found", to("parents", "parent-a"));
	await mention("gone", to("parents", "never-stored"));
	const expected = { found: resolved("parents", "parent-a", OWNER_A), gone: redacted("parents") };
	assert.deepEqual(targets(await fx.owner(`${LIST}?connector_id=${CONNECTOR_ID}`)), expected);
	const detail = await fx.owner(`${LIST}/found?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`);
	assert.deepEqual(targets(detail), { found: expected.found });
});

test("an app gets a pointer in a wrong form as a redacted one, and the owner gets it as stored", async (t) => {
	const fx = await makeFixture(t, { withReferenceStream: true });
	const good = to("parents", "parent-a");
	const wrong = {
		"extra-member": { ...good, note: "private note" },
		"number-id": { ...good, record_id: 4217 },
		"list-with-number": { ...good, record_id: ["parent-a", 4217] },
		"empty-list": { ...good, record_id: [] },
		"empty-id": { ...good, record_id: "" },
		"stored-instance": { ...good, instance_id: INTERNAL_A },
		"object-source": { ...good, source_id: { name: "private source" } },
	};
	for (const [id, target] of Object.entries(wrong)) await mention(id, target);
	await mention("in-a-list", [{ label: "kept", links: [{ ...good, note: "private note" }] }]);
	// Two of the three members do not make a pointer.
	await mention("ordinary", { source_id: "a", stream: "b" });

	const expected = {
		...Object.fromEntries(Object.keys(wrong).map((id) => [id, redacted("parents")])),
		"in-a-list": [{ label: "kept", links: [redacted("parents")] }],
		"object-source": redacted("parents", ""),
		ordinary: { source_id: "a", stream: "b" },
	};
	const list = await fx.client(LIST);
	assert.deepEqual(targets(list), expected);
	for (const reply of [list, await fx.client(`${LIST}/extra-member?instance_id=${CLIENT_A}`)]) {
		for (const secret of ["private", "parent-a", "4217", INTERNAL_A]) {
			assert.ok(!reply.text.includes(secret), secret);
		}
	}
	const own = targets(await fx.owner(`${LIST}?connector_id=${CONNECTOR_ID}`));
	for (const id of ["extra-member", "number-id", "list-with-number", "empty-list", "empty-id", "object-source"] as const) {
		assert.deepEqual(own[id], wrong[id]);
	}
});

// Core, "Compound key encoding": `resource_ref.record_id` keeps the native `string | string[]` type.
test("a pointer to a record with a key of several parts holds the parts as a list", async (t) => {
	const fx = await makeFixture(t, { withReferenceStream: true });
	const pair = ["a b", "c/d"];
	await ingestRecord(
		{ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A },
		{ data: { left: "a b", right: "c/d" }, emitted_at: "2026-03-01T00:00:00Z", key: pair, stream: "pairs" },
	);
	await mention("found", to("pairs", pair));
	await mention("other-order", to("pairs", ["c/d", "a b"]));
	await mention("not-a-pair", to("parents", ["parent-a"]));
	const expected = (instance: string) => ({
		found: resolved("pairs", pair, instance),
		"not-a-pair": redacted("parents"),
		"other-order": redacted("pairs"),
	});
	assert.deepEqual(targets(await fx.client(LIST)), expected(CLIENT_A));
	assert.deepEqual(targets(await fx.owner(`${LIST}?connector_id=${CONNECTOR_ID}`)), expected(OWNER_A));
	regrant(fx, "pairs", { resources: [JSON.stringify(["c/d", "a b"])] });
	assert.deepEqual(targets(await fx.client(LIST)), { ...expected(CLIENT_A), found: redacted("pairs") });
});
