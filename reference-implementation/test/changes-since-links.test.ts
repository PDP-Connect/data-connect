// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { linkTargets, switchedKeys, targetHeads } from "../server/change-links.ts";
import { parseChangesStart } from "../server/records-change-session.ts";
import {
	CLIENT_A,
	CLIENT_TOKEN,
	CONNECTOR_ID,
	type Fixture,
	INTERNAL_A,
	INTERNAL_B,
	ingestRecord,
	makeFixture,
	SOURCE_ID,
} from "./helpers/pairwise-rs-read-fixture.ts";

// Core §4, "Cross-stream references", for `changes_since`: a record is returned again when a link in it is served in
// another form, although nobody changed the record. The read goes over both connections, or over one that it names.

const LIST = "/v1/streams/mentions/records";
const link = (record_id: string, stream = "parents") => ({ record_id, source_id: SOURCE_ID, stream });
const full = (record_id: string) => ({ ...link(record_id), instance_id: CLIENT_A });
const hidden = { redacted: true, source_id: SOURCE_ID, stream: "parents" };

async function put(stream: string, data: { id: string } & Record<string, unknown>, more = {}, instance = INTERNAL_A) {
	await ingestRecord(
		{ connector_id: CONNECTOR_ID, connector_instance_id: instance },
		{ data, emitted_at: "2026-03-01T00:00:00Z", key: data.id, stream, ...more },
	);
}
const remove = (stream: string, id: string) => put(stream, { id }, { op: "delete" });

interface Session {
	pages: number;
	records: Record<string, unknown>;
	token: string;
}

type Read = Fixture["client"];

/** One whole session, as id to served link (or `deleted`). `between` runs after the first page. */
async function sync(
	read: Read,
	since: string,
	{ between, limit = 50, query = "" }: { between?: () => Promise<void>; limit?: number; query?: string } = {},
): Promise<Session> {
	const records: Record<string, unknown> = {};
	let cursor = "";
	for (let pages = 1; ; pages += 1) {
		assert.ok(pages < 30, "the session does not end");
		const reply = await read(`${LIST}?limit=${limit}&order=asc${query}&changes_since=${since}${cursor && `&cursor=${cursor}`}`);
		assert.equal(reply.status, 200, reply.text);
		const body = reply.body as {
			data: { data?: { target: unknown }; deleted?: true; id: string }[];
			has_more: boolean;
			next_changes_since?: string;
			next_cursor?: string;
		};
		for (const { data, deleted, id } of body.data) {
			assert.ok(!Object.hasOwn(records, id), `${id} came twice`);
			records[id] = deleted ? "deleted" : data?.target;
		}
		if (!body.has_more) {
			return { pages, records, token: encodeURIComponent(body.next_changes_since ?? "") };
		}
		cursor = encodeURIComponent(body.next_cursor ?? "");
		if (pages === 1) {
			await between?.();
		}
	}
}

async function setUp(t: Parameters<typeof makeFixture>[0]): Promise<Fixture> {
	const fx = await makeFixture(t, { withReferenceStream: true, declaredReference: true });
	await put("parents", { id: "p1", name: "One" });
	await put("parents", { id: "p2", name: "Two" });
	await put("mentions", { id: "m1", target: link("p1") });
	await put("mentions", { id: "m2", target: link("p2") });
	await put("mentions", { id: "m3", target: link("later") });
	return fx;
}

for (const [scope, query] of [
	["two connections", ""],
	["one connection", `&instance_id=${CLIENT_A}`],
] as const) {
	test(`${scope}: a record comes again when its link is redacted or shown`, async (t) => {
		const fx = await setUp(t);
		const first = await sync(fx.client, "beginning", { query });
		assert.deepEqual(first.records, { m1: full("p1"), m2: full("p2"), m3: hidden });

		await put("parents", { id: "p2", name: "Two, renamed" });
		const quiet = await sync(fx.client, first.token, { query });
		assert.deepEqual(quiet.records, {}, "an ordinary change of the target");

		await remove("parents", "p1");
		const gone = await sync(fx.client, quiet.token, { query });
		assert.deepEqual(gone.records, { m1: hidden });
		assert.deepEqual((await sync(fx.client, gone.token, { query })).records, {}, "told once");

		await put("parents", { id: "p1", name: "One again" });
		await put("parents", { id: "later", name: "Later" });
		await put("mentions", { id: "m4", target: link("p2") });
		const back = await sync(fx.client, gone.token, { limit: 1, query });
		assert.deepEqual(back.records, { m1: full("p1"), m3: full("later"), m4: full("p2") });
		assert.ok(back.pages >= 3);
	});

	test(`${scope}: a target deleted during a session brings its record back in the next one`, async (t) => {
		const fx = await setUp(t);
		const between = () => remove("parents", "p2");
		const first = await sync(fx.client, "beginning", { between, limit: 1, query });
		assert.deepEqual(first.records, { m1: full("p1"), m2: hidden, m3: hidden });
		// Stored again before the next session: the link is as it was at both horizons, but the client holds it redacted.
		await put("parents", { id: "p2", name: "Two" });
		const next = await sync(fx.client, first.token, { query });
		assert.deepEqual(next.records, { m2: full("p2") });
	});
}

test("a record that changed too comes once, and one that is gone comes as deleted", async (t) => {
	const fx = await setUp(t);
	const { token } = await sync(fx.client, "beginning");
	await remove("parents", "p1");
	await remove("parents", "p2");
	await put("mentions", { id: "m1", target: link("p2") });
	await remove("mentions", "m2");
	assert.deepEqual((await sync(fx.client, token)).records, { m1: hidden, m2: "deleted" });
});

test("a link to a record with a key of several parts is followed", async (t) => {
	const fx = await makeFixture(t, { withReferenceStream: true, declaredReference: true });
	const pair = { ...link("", "pairs"), record_id: ["a", "b"] };
	await put("mentions", { id: "m1", target: pair });
	const first = await sync(fx.client, "beginning");
	assert.deepEqual(first.records, { m1: { ...hidden, stream: "pairs" } });
	await ingestRecord(
		{ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A },
		{ data: { left: "a", right: "b" }, emitted_at: "2026-03-01T00:00:00Z", key: pair.record_id, stream: "pairs" },
	);
	assert.deepEqual((await sync(fx.client, first.token)).records, { m1: { ...pair, instance_id: CLIENT_A } });
});

test("the owner's own sync follows links as well", async (t) => {
	const fx = await setUp(t);
	const query = `&connector_id=${encodeURIComponent(CONNECTOR_ID)}`;
	const first = await sync(fx.owner, "beginning", { query });
	assert.deepEqual(Object.keys(first.records), ["m1", "m2", "m3"]);
	await remove("parents", "p1");
	const { records } = await sync(fx.owner, first.token, { query });
	assert.deepEqual(records, { m1: hidden });
});

type StreamGrant = { fields: string[]; instance_ids: string[]; name: string; required_fields?: string[]; resources?: string[] };

function regrant(fx: Fixture, name: string, change: Partial<StreamGrant>): void {
	const info = fx.introspection.get(CLIENT_TOKEN) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
	const [detail] = info.authorization_details as { streams: StreamGrant[] }[];
	assert.ok(detail);
	detail.streams = detail.streams.map((stream) => (stream.name === name ? { ...stream, ...change } : stream));
	const kept = new Set(detail.streams.flatMap((stream) => stream.instance_ids.map((id) => `${stream.name} ${id}`)));
	info.pdpp_instance_bindings = (info.pdpp_instance_bindings as { rs_instance: string; stream: string }[]).filter(
		(binding) => kept.has(`${binding.stream} ${binding.rs_instance}`),
	);
}

test("an app is told nothing about a target it may not read", async (t) => {
	for (const [label, stream, change] of [
		["other records only", "parents", { resources: ["p2"] }],
		["not the target's key", "parents", { fields: ["name"], required_fields: ["name"] }],
		["not in this connection", "parents", { instance_ids: [INTERNAL_B] }],
		["not the field that links", "mentions", { fields: ["id"] }],
	] satisfies [string, string, Partial<StreamGrant>][]) {
		await t.test(label, async (t) => {
			const fx = await setUp(t);
			regrant(fx, stream, change);
			const first = await sync(fx.client, "beginning");
			await remove("parents", "p1");
			assert.deepEqual((await sync(fx.client, first.token)).records, {});
		});
	}
});

const text = { type: "string" };
const reference = { properties: { record_id: text, source_id: text, stream: text }, type: "object" };
const targetsOf = (schema: object, granted: object = {}) =>
	linkTargets({ name: "a", schema }, [{ name: "b", primary_key: ["id"] }], [{ name: "b", ...granted }], "one");

test("only a stream that declares links is followed", () => {
	assert.equal(targetsOf({ properties: { id: text, target: { type: "object" } } }), null);
	for (const target of [reference, { items: reference, type: "array" }, { anyOf: [reference, { type: "null" }] }]) {
		assert.equal(targetsOf({ properties: { target } })?.length, 1);
	}
});

test("a sync token that cannot say which links changed is refused", () => {
	const links = targetsOf({ properties: { target: reference } }) ?? [];
	const heads = (start: object, floor = 0) =>
		targetHeads(links, { since: 3, ...start }, new Map([["b", { floor, head: 9 }]]));
	assert.deepEqual(heads({ targets: { b: 4 } }), { b: 9 });
	assert.deepEqual(heads({ since: 0 }), { b: 9 });
	for (const refused of [
		() => heads({}),
		() => heads({ targets: { c: 4 } }),
		() => heads({ targets: { b: 4 } }, 5),
		() => heads({ targets: { b: 10 } }),
	]) {
		assert.throws(refused, { code: "cursor_expired" });
	}
	assert.equal(parseChangesStart({ since: 3, targets: { b: -1 } }), null);
	assert.ok(!("targets" in (parseChangesStart({ since: 3 }) ?? {})));
});

test("a target that enters or leaves the grant's time limit counts as switched", () => {
	const time_constraint = { field: "at", since: "2026-01-01T00:00:00Z", type: "date-time" };
	const [target] = targetsOf({ properties: { target: reference } }, { time_constraint }) ?? [];
	assert.ok(target);
	const at = (key: string, version: number, year: number) => ({
		deleted: false,
		json: JSON.stringify({ at: `${year}-06-01T00:00:00Z`, id: key }),
		key,
		version,
	});
	const versions = [at("left", 1, 2026), at("left", 5, 2025), at("stayed", 2, 2026), at("stayed", 6, 2027)];
	assert.deepEqual([...switchedKeys(target, 4, [...versions, at("out", 3, 2024), at("out", 7, 2025)])], ["left"]);
});

for (const change of ["deleted", "deleted and stored again"] as const) {
	test(`a target ${change} after the first page of a later session is told once, by the next session`, async (t) => {
		const fx = await setUp(t);
		const first = await sync(fx.client, "beginning");
		// Two changes of its own, so this session has a second page after the target changed.
		await put("mentions", { id: "m1", target: link("p2") });
		await put("mentions", { id: "m4", target: link("p1") });
		const between = async () => {
			await remove("parents", "p2");
			if (change !== "deleted") {
				await put("parents", { id: "p2", name: "Two" });
			}
		};
		const session = await sync(fx.client, first.token, { between, limit: 1 });
		assert.deepEqual(session.records, { m1: full("p2"), m4: full("p1") });
		const next = await sync(fx.client, session.token);
		const served = change === "deleted" ? hidden : full("p2");
		assert.deepEqual(next.records, { m1: served, m2: served });
		assert.deepEqual((await sync(fx.client, next.token)).records, {}, "told once");
	});
}
