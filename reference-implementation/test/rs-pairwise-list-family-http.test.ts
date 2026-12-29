// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { createConnectorInstallStore, readActiveConnectorManifest } from "../server/connector-install/index.ts";

import {
	CLIENT_A,
	CLIENT_B,
	CONNECTOR_ID,
	INTERNAL_A,
	OWNER_A,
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
test("owner list rows carry the owner's handle beside the stored connection id, and the stored-id selector works", async (t) => {
	const fx = await makeFixture(t);
	const owner = "connector_id=pairwise-detail-fixture";
	const reply = await fx.owner(`/v1/streams/top_artists/records?${owner}&connection_id=${INTERNAL_A}`);
	const rows = rowsOf(reply);
	assert.equal(rows.length, 2);
	for (const row of rows) {
		assert.equal(row.connection_id, INTERNAL_A);
		assert.equal(row.connector_instance_id, INTERNAL_A);
		assert.equal(row.instance_id, OWNER_A);
	}
	assert.match(String((reply.body.links as Record<string, unknown>).self), new RegExp(`connection_id=${INTERNAL_A}`));
});

test("the stream list has one row per stream, takes the handle as a selector, and shows no stored id", async (t) => {
	const fx = await makeFixture(t);
	const all = await fx.client("/v1/streams");
	assertNoLeak("streams", all);
	const rows = rowsOf(all);
	assert.ok(rows.length > 0);
	assert.equal(new Set(rows.map((row) => row.name)).size, rows.length, "each stream is listed once");
	for (const row of rows) {
		assert.equal(Object.hasOwn(row, "instance_id"), false, "the freshness entries name the instances");
		assert.equal(Object.hasOwn(row, "connection_id"), false);
		assert.equal(Object.hasOwn(row, "connector_instance_id"), false);
	}
	const countOf = (reply: Reply) => Number(rowsOf(reply).find((row) => row.name === "top_artists")?.record_count);
	const counts = await Promise.all([CLIENT_A, CLIENT_B].map(async (handle) => countOf(await fx.client(`/v1/streams?instance_id=${handle}`))));
	assert.equal(countOf(all), (counts[0] as number) + (counts[1] as number), "the count covers every instance of the grant");
	for (const selector of [`instance_id=${CLIENT_A}`, `connection_id=${INTERNAL_A}`]) {
		const one = await fx.client(`/v1/streams?${selector}`);
		assertNoLeak(selector, one);
		assert.deepEqual([...new Set(rowsOf(one).map((row) => row.instance_id))], [CLIENT_A], selector);
	}
});

// Every app-facing read of the list family, scanned whole: body and headers, raw, percent-decoded and base64-decoded.
test("owner schema preserves the installed manifest's field order", async (t) => {
	const fx = await makeFixture(t, { installedDeclaration: "active" });
	const installed = await readActiveConnectorManifest(createConnectorInstallStore(), CONNECTOR_ID);
	const installedStreams = installed?.streams as { name: string; schema: { properties: Record<string, unknown> } }[] | undefined;
	const declared = installedStreams?.find(({name}) => name === "top_artists");
	assert.ok(declared);
	const fields = Object.keys(declared.schema.properties);
	const jsonbOrder = [...fields].sort((a, b) => a.length - b.length || a.localeCompare(b));
	assert.notDeepEqual(fields, jsonbOrder, "the installed declaration must distinguish authored order from table order");

	const reply = await fx.owner("/v1/schema?stream=top_artists");
	assert.equal(reply.status, 200, reply.text);
	const connectors = reply.body.connectors as { streams: { schema: { properties: Record<string, unknown> }; field_capabilities: object }[] }[];
	const stream = connectors[0]?.streams[0];
	assert.ok(stream);
	assert.equal(JSON.stringify(stream.schema), JSON.stringify(declared.schema));
	assert.deepEqual(Object.keys(stream.field_capabilities), fields);
});

test("no app-facing read of the list family shows a stored id", async (t) => {
	const fx = await makeFixture(t);
	const failures: string[] = [];
	for (const path of [
		"/v1/streams/top_artists",
		"/v1/schema",
		"/v1/schema?view=compact",
		`/v1/schema?stream=top_artists&connection_id=${INTERNAL_A}`,
		`/v1/schema?stream=top_artists&instance_id=${CLIENT_A}`,
		"/v1/streams/top_artists/aggregate?metric=count",
		`/v1/streams/top_artists/aggregate?metric=count&instance_id=${CLIENT_A}`,
		`/v1/streams/top_artists?instance_id=${CLIENT_A}`,
		"/v1/connectors",
		"/v1/search?q=application",
		"/v1/search/semantic?q=application",
		"/v1/search/hybrid?q=application",
		`/v1/search?q=application&instance_id=${CLIENT_A}`,
		`/v1/search?q=application&connection_id=${INTERNAL_A}`,
		"/v1/streams/top_artists/records?connection_id=cin_never_existed",
		"/v1/streams/top_artists/records?limit=not-a-number",
		"/v1/streams/top_artists/records?expand[]=children",
		"/v1/streams/not_a_stream/records",
		"/v1/streams/not_a_stream",
		"/v1/streams?connection_id=cin_never_existed",
	]) {
		const reply = await fx.client(path);
		for (const leak of findStoredIdLeaks(reply, STORED_IDS)) failures.push(`${path} -> ${reply.status}: ${leak}`);
	}
	assert.deepEqual(failures, []);
});

test("a token whose bindings do not cover its grant is refused, never answered with stored ids", async (t) => {
	const fx = await makeFixture(t);
	const info = fx.introspection.get("pairwise-detail-client-token") as Record<string, unknown>;
	info.pdpp_instance_bindings = [];
	for (const path of ["/v1/streams/top_artists/records", "/v1/streams", "/v1/schema", "/v1/streams/top_artists"]) {
		const reply = await fx.client(path);
		assert.equal(reply.status, 403, `${path}: ${reply.text}`);
		assertNoLeak(path, reply);
	}
});

test("a search hit and its links name the instance by handle and drop the stored members", async () => {
	const { clientReadScope, projectClientPlainEnvelope, projectClientSearchHit } = await import("../server/pairwise-rs-list.ts");
	const bindings = [
		{ instance_id: CLIENT_A, rs_instance: INTERNAL_A, source_id: "https://sources.example/records/pairwise-detail-fixture", stream: "top_artists" },
	];
	const scope = clientReadScope({
		client_id: "c",
		grant: {
			source: { id: "https://sources.example/records/pairwise-detail-fixture" },
			streams: [{ instance_ids: [INTERNAL_A], name: "top_artists" }],
		},
		pdpp_instance_bindings: bindings,
		subject_id: "s",
	});
	const hit = {
		connection_id: INTERNAL_A,
		connector_instance_id: INTERNAL_A,
		links: { record: `/v1/streams/top_artists/records/r1?connection_id=${INTERNAL_A}` },
		object: "search_result",
		record_key: "r1",
	};
	const envelope = projectClientPlainEnvelope({ data: [hit], links: { self: `/v1/search?q=x&connection_id=${INTERNAL_A}` } }, scope, (row) =>
		projectClientSearchHit(row, scope),
	);
	const text = JSON.stringify(envelope);
	assert.deepEqual(findStoredIdLeaks({ headers: "", text }, [INTERNAL_A]), []);
	const [row] = envelope.data as Record<string, unknown>[];
	assert.equal(row?.instance_id, CLIENT_A);
	assert.match(String((row?.links as Record<string, string>).record), new RegExp(`instance_id=${CLIENT_A}`));
});

// Another app's handle is not in this token's bindings: it is answered exactly as a value that never existed.
test("a handle outside this token's bindings is refused like an unknown value, and is never translated", async (t) => {
	const fx = await makeFixture(t);
	const foreign = await fx.client("/v1/streams/top_artists/records?instance_id=inst_v1_notThisTokensHandle0000000000000000000000");
	const unknown = await fx.client("/v1/streams/top_artists/records?instance_id=inst_v1_neverIssued000000000000000000000000000");
	assert.equal(foreign.status, 403, foreign.text);
	assert.equal(foreign.status, unknown.status);
	const bare = (error: unknown) => {
		const copy = { ...(error as Record<string, unknown>) };
		delete copy.request_id;
		if (typeof copy.param === "string") copy.param = "";
		return copy;
	};
	assert.deepEqual(
		JSON.stringify(bare(foreign.body.error)).replaceAll("notThisTokensHandle0000000000000000000000", "X"),
		JSON.stringify(bare(unknown.body.error)).replaceAll("neverIssued000000000000000000000000000", "X"),
	);
});

// A person's own data can hold any text. Only what the server writes is checked for a stored id.
test("a record whose content holds a stored-id-shaped string is served; an envelope that holds a stored id is refused", async () => {
	const { clientReadScope, projectClientPlainEnvelope, projectClientRow } = await import("../server/pairwise-rs-list.ts");
	const scope = clientReadScope({
		client_id: "c",
		grant: {
			source: { id: "https://sources.example/records/pairwise-detail-fixture" },
			streams: [{ instance_ids: [INTERNAL_A], name: "top_artists" }],
		},
		pdpp_instance_bindings: [
			{ instance_id: CLIENT_A, rs_instance: INTERNAL_A, source_id: "https://sources.example/records/pairwise-detail-fixture", stream: "top_artists" },
		],
		subject_id: "s",
	});
	const nested = "%25".repeat(8);
	const row = {
		connection_id: INTERNAL_A,
		connector_instance_id: INTERNAL_A,
		data: { instance_id: INTERNAL_A, note: `copied ${INTERNAL_A} and ${nested}41`, other: "cin_0123456789abcdef01234567" },
		id: "r1",
		object: "record",
		stream: "top_artists",
	};
	const served = projectClientPlainEnvelope({ data: [row] }, scope, (item) => projectClientRow(item, scope.all));
	const [out] = served.data as Record<string, unknown>[];
	assert.equal(out?.instance_id, CLIENT_A, "the envelope names the instance by handle");
	assert.equal(out?.connection_id, undefined);
	assert.deepEqual(out?.data, row.data, "the person's own content is served exactly as stored");
	assert.throws(
		() => projectClientPlainEnvelope({ data: [], next_cursor: `pdc_${INTERNAL_A}` }, scope),
		/Authenticated instance bindings are invalid/,
	);
});
