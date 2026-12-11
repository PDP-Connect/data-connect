// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	pairwiseClientReadMap,
	pairwiseOwnerReadMap,
	parsePairwiseReadSelector,
	localReference,
	projectPairwiseDetailRecord,
	safePairwiseDetailError,
} from "../server/pairwise-rs-identity.ts";

const ownerBindings = [
	{ instance_id: "public-a", rs_instance: "cin_a", source_id: "source-a" },
	{ instance_id: "public-b", rs_instance: "cin_b", source_id: "source-a" },
];

test("pairwise detail selector accepts equal aliases and a stored id in scope, and rejects duplicates, conflicts, and ids out of scope", () => {
	const ownerMap = pairwiseOwnerReadMap({
		pdpp_instance_bindings: ownerBindings,
	});
	assert.deepEqual(
		parsePairwiseReadSelector(
			{ instance_id: "public-a", connection_id: "public-a" },
			ownerMap,
		),
		{ handle: "public-a", internalId: "cin_a" },
	);
	for (const query of [
		{ instance_id: ["public-a", "public-a"] },
		{ instance_id: "public-a", connection_id: "public-b" },
		{ instance_id: "" },
		{ instance_id: "cin_unknown" },
		{ connection_id: "cin_unknown" },
	]) {
		assert.throws(() => parsePairwiseReadSelector(query, ownerMap));
	}
	// A saved link names the stored id; it resolves because the caller's own scope holds it, and is answered with
	// the public handle.
	assert.deepEqual(parsePairwiseReadSelector({ connection_id: "cin_b" }, ownerMap), {
		handle: "public-b",
		internalId: "cin_b",
	});
	// The same id is not found, with the same error as an unknown one, when the scope does not hold it.
	const narrow = pairwiseOwnerReadMap({ pdpp_instance_bindings: [ownerBindings[0]!] });
	const refusal = (query: Record<string, unknown>) => {
		try {
			parsePairwiseReadSelector(query, narrow);
		} catch (error) {
			return { code: (error as { code?: string }).code, message: (error as Error).message };
		}
		return null;
	};
	assert.deepEqual(refusal({ connection_id: "cin_b" }), refusal({ connection_id: "cin_unknown" }));
	assert.equal(refusal({ connection_id: "cin_b" })?.code, "not_found");
	assert.throws(() => parsePairwiseReadSelector({}, ownerMap));
});

test("client detail map rejects an invalid unselected binding before narrowing", () => {
	const token = {
		client_id: "client-a",
		subject_id: "owner-a",
		grant: {
			source: { id: "source-a" },
			streams: [{ instance_ids: ["cin_a", "cin_b"], name: "items" }],
		},
		pdpp_instance_bindings: [
			{
				instance_id: "public-a",
				rs_instance: "cin_a",
				source_id: "source-a",
				stream: "items",
			},
			{
				instance_id: "public-b",
				rs_instance: "cin_b",
				source_id: "source-wrong",
				stream: "items",
			},
		],
	};
	assert.throws(() => pairwiseClientReadMap(token, "source-a", "items"));
});

test("record detail errors keep two fixed, caller-actionable messages and hide every other backend text", () => {
	const refusal = "expand[] is not supported for client-token reads in PDPP v0.1";
	const expansion = safePairwiseDetailError({ code: "invalid_request", message: refusal, param: "expand" });
	assert.equal(expansion.message, refusal);
	assert.equal(expansion.param, "expand");

	const manifest = "Connector manifest for spotify is malformed or no longer valid";
	assert.equal(safePairwiseDetailError({ code: "connector_invalid", message: manifest }).message, manifest);

	// The same codes with text that is not the fixed wording stay generic.
	assert.equal(
		safePairwiseDetailError({ code: "invalid_request", message: "expand[] is not supported for cin_secret" }).message,
		"The record detail request is invalid",
	);
	const other = safePairwiseDetailError({ code: "connector_invalid", message: "Instance cin_other is broken" });
	assert.equal(other.message, "Record detail request failed");
	assert.equal(other.code, "api_error");
});

// The handle is per app, subject, instance and source, not per grant: it is unlinkable across apps, and two
// grants from one app to one source agree on it.
function clientToken(instanceIds: string[], bindings: string[]) {
	return {
		client_id: "client-a",
		grant: { source: { id: "source-a" }, streams: [{ instance_ids: instanceIds, name: "items" }] },
		pdpp_instance_bindings: bindings.map((id) => ({
			instance_id: `public-${id}`,
			rs_instance: `cin_${id}`,
			source_id: "source-a",
			stream: "items",
		})),
		subject_id: "owner-a",
	};
}

test("two overlapping grants of one app with different scope give the same handle for the shared instance", () => {
	const narrow = pairwiseClientReadMap(clientToken(["cin_a"], ["a"]), "source-a", "items");
	const wide = pairwiseClientReadMap(clientToken(["cin_a", "cin_b"], ["a", "b"]), "source-a", "items");
	assert.equal(narrow.byInternalId.get("cin_a"), "public-a");
	assert.equal(wide.byInternalId.get("cin_a"), narrow.byInternalId.get("cin_a"));
	assert.equal(wide.byInternalId.get("cin_b"), "public-b");
	assert.equal(narrow.byInternalId.has("cin_b"), false);
});

test("a handle for an instance the current grant lacks is refused", () => {
	const narrow = pairwiseClientReadMap(clientToken(["cin_a"], ["a"]), "source-a", "items");
	assert.throws(() => parsePairwiseReadSelector({ instance_id: "public-b" }, narrow));
	// The same handle is accepted by the grant that does hold the instance.
	const wide = pairwiseClientReadMap(clientToken(["cin_a", "cin_b"], ["a", "b"]), "source-a", "items");
	assert.deepEqual(parsePairwiseReadSelector({ instance_id: "public-b" }, wide), {
		handle: "public-b",
		internalId: "cin_b",
	});
});

// The protocol-owned parts of a detail answer (the instance id, links, meta and the relationship list wrappers) are
// rebuilt from the public handle; the application's own data passes through untouched, even where it happens to
// contain text that looks like a stored id.
test("a record with nested relationships carries no stored id in any protocol-owned part", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const child = (key: string) => ({
		connection_id: "cin_a",
		connector_instance_id: "cin_a",
		data: { note: "see cin_a in the text", id: key },
		id: key,
		links: { self: `/v1/streams/comments/records/${key}?connection_id=cin_a`, parent: "/v1/x?connector_instance_id=cin_a&k=1" },
		meta: { connection_id: "cin_a", count: { kind: "none" }, nested: { connector_instance_id: "cin_a" }, warnings: [] },
		object: "record",
	});
	const record = {
		connection_id: "cin_a",
		connector_instance_id: "cin_a",
		data: { title: "kept cin_a verbatim" },
		expanded: {
			author: child("author-1"),
			comments: {
				connection_id: "cin_a",
				data: [child("c-1"), child("c-2")],
				has_more: false,
				links: { next: "/v1/streams/comments/records?connection_id=cin_a&cursor=x", self: "/v1/y?connection_id=cin_a" },
				meta: { connector_instance_id: "cin_a", count: { kind: "none" } },
				next_cursor: "cursor-for-cin_a",
				object: "list",
			},
		},
		id: "p-1",
		links: { related: "/v1/streams/p/records/p-1?connection_id=cin_a" },
		meta: { connection_id: "cin_a", warnings: [] },
		object: "record",
	};
	const projected = projectPairwiseDetailRecord(record, readMap) as Record<string, unknown>;

	const protocolOwned = (value: unknown): unknown[] => {
		const out: unknown[] = [];
		const walkRecord = (node: unknown) => {
			if (!node || typeof node !== "object" || Array.isArray(node)) return;
			const rec = node as Record<string, unknown>;
			out.push(rec.instance_id, rec.connection_id, rec.connector_instance_id, rec.links, rec.meta);
			for (const wrapper of Object.values((rec.expanded as Record<string, unknown>) ?? {})) {
				const list = wrapper as Record<string, unknown> | null;
				if (list && Array.isArray(list.data)) {
					out.push(Object.fromEntries(Object.entries(list).filter(([key]) => key !== "data")));
					list.data.forEach(walkRecord);
				} else {
					walkRecord(list);
				}
			}
		};
		walkRecord(value);
		return out;
	};
	assert.doesNotMatch(JSON.stringify(protocolOwned(projected)), /cin_a/, "no stored id in a protocol-owned part");
	assert.equal(projected.instance_id, "public-a");

	const data = (projected.data as Record<string, unknown>).title;
	assert.equal(data, "kept cin_a verbatim", "the application's own data is untouched");
	const comments = (projected.expanded as Record<string, { data: Record<string, unknown>[] }>).comments;
	assert.equal((comments?.data[0]?.data as Record<string, unknown>).note, "see cin_a in the text");
	assert.deepEqual(comments?.data.map((c) => c.id), ["c-1", "c-2"]);
	assert.deepEqual(
		Object.keys(comments ?? {}).sort(),
		["data", "has_more", "object"],
		"the list wrapper is rebuilt from the protocol's own fields"
	);
	assert.match(String(((comments?.data[0]?.links as Record<string, string>) ?? {}).self), /instance_id=public-a/);
});

// A fragment is never sent to a server and has no meaning in a protocol link, so a rebuilt link carries none. Before,
// a fragment holding the stored id percent-encoded passed the check, and an absolute link kept it.
test("a stored id in a link fragment, raw or percent-encoded, does not reach the answer", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const record = {
		connection_id: "cin_a",
		data: {},
		id: "p-1",
		links: {
			relative_encoded: "/v1/streams/p/records/p-1?k=1#cin%5Fa",
			relative_plain: "/v1/streams/p/records/p-1#section",
			relative_raw: "/v1/streams/p/records/p-1?k=1#cin_a",
		},
		object: "record",
	};
	const links = (projectPairwiseDetailRecord(record, readMap) as Record<string, Record<string, string>>).links ?? {};
	assert.doesNotMatch(JSON.stringify(links), /cin_a|cin%5Fa|#/);
	assert.match(links.relative_encoded ?? "", /^\/v1\/streams\/p\/records\/p-1\?k=1&instance_id=public-a$/);
	assert.match(links.relative_raw ?? "", /k=1&instance_id=public-a$/);
	assert.match(links.relative_plain ?? "", /^\/v1\/streams\/p\/records\/p-1\?instance_id=public-a$/);
});

// The resource server writes its protocol links as a path and query. A link that names another place, by scheme,
// host, credentials or a slash spelling that a URL parser reads as a host, would send the app's handle there, so
// it is dropped.
test("a protocol link that is not a plain path on this server is dropped, so the handle never goes elsewhere", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const record = {
		connection_id: "cin_a",
		data: {},
		id: "p-1",
		links: {
			absolute_same_shape: "https://rs.example/v1/streams/p/records/p-1",
			backslash_host: "/\\evil.example/v1/x",
			kept: "/v1/streams/p/records/p-1?k=1",
			other_host: "https://evil.example/v1/streams/p/records/p-1",
			other_scheme: "ftp://rs.example/v1/x",
			protocol_relative: "//evil.example/v1/x",
			userinfo: "https://user:secret@rs.example/v1/x",
			userinfo_relative_looking: "http://rs.example@evil.example/v1/x",
			no_leading_slash: "v1/streams/p/records/p-1",
		},
		object: "record",
	};
	const links = (projectPairwiseDetailRecord(record, readMap) as Record<string, Record<string, string>>).links ?? {};
	assert.deepEqual(Object.keys(links), ["kept"]);
	assert.match(links.kept ?? "", /^\/v1\/streams\/p\/records\/p-1\?k=1&instance_id=public-a$/);
	assert.doesNotMatch(JSON.stringify(links), /evil|secret|rs\.example|ftp/u);
});

// A path that URL normalization turns into one starting with "//" would read as authority-relative once emitted
// bare, so it must come out with exactly one leading "/" or not at all, and always resolve to this server.
test("a protocol link never comes out authority-relative after normalization", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const record = {
		connection_id: "cin_a",
		data: {},
		id: "p-1",
		links: {
			dot_then_double_slash: "/.//evil/x",
			dotdot_then_double_slash: "/..//evil/x",
			encoded_slash: "/%2F/evil",
			inner_dotdot: "/a/..//evil/x",
			kept: "/v1/streams/p/records/p-1?k=1",
			protocol_relative: "//evil/x",
		},
		object: "record",
	};
	const links = (projectPairwiseDetailRecord(record, readMap) as Record<string, Record<string, string>>).links ?? {};
	assert.ok(links.kept, "an ordinary link is kept");
	for (const [name, link] of Object.entries(links)) {
		assert.match(link, /^\/(?![/\\])/u, `${name} starts with exactly one slash`);
		assert.equal(new URL(link, "http://rs.example").origin, "http://rs.example", `${name} resolves to this server`);
	}
});

test("localReference refuses a path that is authority-relative and keeps one that stays on the origin", () => {
	const origin = "http://rs.example";
	assert.equal(localReference(new URL("http://rs.example//evil/x?a=1"), origin), null);
	assert.equal(localReference(new URL("http://rs.example/v1/x?a=1"), origin), "/v1/x?a=1");
	assert.equal(localReference(new URL("http://rs.example/%2F/evil"), origin), "/%2F/evil");
});

// A stored id can sit where no selector key names it: in a link's path or another query value, or in a metadata
// value. Protocol-owned parts are validated by value, so none of those survives; the application's data does.
test("a stored id outside the named selector keys, in a protocol-owned part, does not reach the answer", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const record = {
		connection_id: "cin_a",
		data: { text: "cin_a stays in application data" },
		id: "p-1",
		links: {
			in_path: "/v1/streams/p/records/p-1/instances/cin_a",
			in_query: "/v1/streams/p/records?cursor=after-cin_a&k=1",
			in_other_key: "/v1/streams/p/records?scope_cin_a=1",
			in_encoded_path: "/v1/streams/p/records/cin%5Fa",
			kept: "/v1/streams/p/records/p-1?k=1",
		},
		meta: {
			count: { kind: "none" },
			note: "owned by cin_a",
			origin: { label: "cin_a/main", ok: true },
			warnings: ["fine", "see cin_a"],
		},
		object: "record",
	};
	const projected = projectPairwiseDetailRecord(record, readMap) as Record<string, unknown>;
	assert.doesNotMatch(JSON.stringify({ links: projected.links, meta: projected.meta }), /cin_a|cin%5Fa/);
	assert.deepEqual(Object.keys(projected.links as object), ["kept"]);
	assert.match((projected.links as Record<string, string>).kept ?? "", /k=1&instance_id=public-a$/);
	assert.deepEqual(projected.meta, { count: { kind: "none" }, warnings: ["fine"] }, "only the protocol's own meta members remain");
	assert.equal((projected.data as Record<string, unknown>).text, "cin_a stays in application data");
});

// The record envelope names its instance by connection_id and connector_instance_id, both checked against the
// selected instance. An instance_id the envelope already carries was not checked: it was overwritten by the
// selected handle, so an envelope that named another instance there was relabelled as the selected one.
test("an envelope that names a different instance in instance_id is refused, not relabelled", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const envelope = (instanceId: unknown) => ({ connection_id: "cin_a", data: {}, id: "p-1", instance_id: instanceId, object: "record" });
	for (const other of ["public-b", "cin_b", "", "public-a ", null, 7, ["public-a"]]) {
		assert.throws(
			() => projectPairwiseDetailRecord(envelope(other), readMap),
			(error: unknown) => (error as { code?: string }).code === "grant_invalid",
			`instance_id ${JSON.stringify(other)}`
		);
	}
	const same = projectPairwiseDetailRecord(envelope("public-a"), readMap) as Record<string, unknown>;
	assert.equal(same.instance_id, "public-a", "an instance_id that is the selected handle is kept");
	const stored = projectPairwiseDetailRecord(envelope("cin_a"), readMap) as Record<string, unknown>;
	assert.equal(stored.instance_id, "public-a", "the stored id this envelope carries for its own instance, as the store writes it, becomes the handle");
	const absent = projectPairwiseDetailRecord({ connection_id: "cin_a", data: {}, id: "p-1", object: "record" }, readMap) as Record<string, unknown>;
	assert.equal(absent.instance_id, "public-a", "an envelope with none gets the handle, as before");
});

test("an expanded record that names a different instance in instance_id is refused too", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const record = {
		connection_id: "cin_a",
		data: {},
		expanded: { author: { connection_id: "cin_a", data: {}, id: "a-1", instance_id: "public-b", object: "record" } },
		id: "p-1",
		object: "record",
	};
	assert.throws(
		() => projectPairwiseDetailRecord(record, readMap),
		(error: unknown) => (error as { code?: string }).code === "grant_invalid"
	);
});

// Link values were checked for the stored id but link names were not, so a name that is the stored id went through.
test("a link whose name holds the stored id is dropped", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const record = {
		connection_id: "cin_a",
		data: {},
		id: "p-1",
		links: { cin_a: "/x", "see-cin_a": "/y", kept: "/v1/streams/p/records/p-1" },
		object: "record",
	};
	const links = (projectPairwiseDetailRecord(record, readMap) as Record<string, Record<string, string>>).links ?? {};
	assert.deepEqual(Object.keys(links), ["kept"]);
	assert.doesNotMatch(JSON.stringify(links), /cin_a/);
});

// `expanded` was copied through unchanged unless it was a plain object, so an array-shaped or non-object value
// survived with whatever stored selector fields it carried. It is now rebuilt from validated relations only.
test("an expanded value that is not a relation map, or holds a relation that is not a record or a list, is refused", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const base = { connection_id: "cin_a", data: {}, id: "p-1", object: "record" };
	const bad: Array<[string, unknown]> = [
		["an array of records", [{ connection_id: "cin_a", connector_instance_id: "cin_a", data: {}, id: "a-1" }]],
		["null", null],
		["a string", "cin_a"],
		["a number", 7],
		["a relation that is an array", { author: [{ connection_id: "cin_a", data: {}, id: "a-1" }] }],
		["a relation that is a string", { author: "cin_a" }],
		["a relation list whose items are not records", { comments: { data: ["cin_a"], has_more: false, object: "list" } }],
	];
	for (const [label, expanded] of bad) {
		assert.throws(
			() => projectPairwiseDetailRecord({ ...base, expanded }, readMap),
			(error: unknown) => (error as { code?: string }).code === "grant_invalid",
			label
		);
	}
	const kept = projectPairwiseDetailRecord(
		{ ...base, expanded: { author: null, comments: { data: [], has_more: false, links: { self: "/v1/x?connection_id=cin_a" }, object: "list" } } },
		readMap
	) as Record<string, unknown>;
	assert.deepEqual(kept.expanded, { author: null, comments: { data: [], has_more: false, object: "list" } }, "a has_one with no match stays null, and a list is rebuilt");
	const absent = projectPairwiseDetailRecord(base, readMap) as Record<string, unknown>;
	assert.equal("expanded" in absent, false, "no expanded in, none out");
});

// The same stored instance listed under two sources with different handles meant the owner's reverse lookup kept the
// last handle and the first was lost without a sign.
test("an owner binding set that lists one stored instance under two sources is refused", () => {
	assert.throws(
		() =>
			pairwiseOwnerReadMap({
				pdpp_instance_bindings: [
					{ instance_id: "public-a", rs_instance: "cin_a", source_id: "source-a" },
					{ instance_id: "public-c", rs_instance: "cin_a", source_id: "source-b" },
				],
			}),
		(error: unknown) => (error as { code?: string }).code === "grant_invalid"
	);
	const separate = pairwiseOwnerReadMap({
		pdpp_instance_bindings: [
			{ instance_id: "public-a", rs_instance: "cin_a", source_id: "source-a" },
			{ instance_id: "public-c", rs_instance: "cin_c", source_id: "source-b" },
		],
	});
	assert.equal(separate.byInternalId.get("cin_a"), "public-a");
	assert.equal(separate.byInternalId.get("cin_c"), "public-c");
});

// Links are parsed and decoded before the stored id is looked for; meta was checked as the raw text only, so an
// encoded form of the stored id stayed on the wire. Protocol-owned parts are now read through their decoded forms
// (repeatedly, as a double-encoded value is still one), and only the members the protocol defines are kept.
test("an encoded stored id in a protocol-owned meta value or link name is dropped, like the raw one", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const record = {
		connection_id: "cin_a",
		data: { text: "cin%5Fa in application data stays" },
		id: "p-1",
		links: { "see-cin%5Fa": "/x", "see-cin%255fa": "/y", kept: "/v1/streams/p/records/p-1" },
		meta: {
			field_money: { amount: { currency: "USD" } },
			internal_note: "not a protocol member",
			warnings: [
				{ code: "raw", message: "see cin_a" },
				{ code: "encoded", message: "see cin%5Fa" },
				{ code: "lower_hex", message: "see cin%5fa" },
				{ code: "double", message: "see cin%255Fa" },
				{ code: "fine", message: "nothing here" },
			],
		},
		object: "record",
	};
	const projected = projectPairwiseDetailRecord(record, readMap) as Record<string, unknown>;
	assert.deepEqual(projected.meta, {
		field_money: { amount: { currency: "USD" } },
		warnings: [{ code: "raw" }, { code: "encoded" }, { code: "lower_hex" }, { code: "double" }, { code: "fine", message: "nothing here" }],
	});
	assert.deepEqual(Object.keys(projected.links as object), ["kept"]);
	assert.equal((projected.data as Record<string, unknown>).text, "cin%5Fa in application data stays", "application data is untouched");
});

test("a top-level field the protocol does not define is absent from the answer, and data is byte-identical", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const data = { text: "cin_a in application data stays", nested: { connection_id: "cin_a", list: [1, "cin%5Fa"] } };
	const record = {
		connection_id: "cin_a",
		data,
		emitted_at: "2026-01-01T00:00:00Z",
		id: "p-1",
		next_cursor: "page:2",
		next_page: { href: "/v1/instances/cin%255fa/records" },
		note: "a later field with nothing identifying",
		object: "record",
		stream: "p",
	};
	const projected = projectPairwiseDetailRecord(record, readMap) as Record<string, unknown>;
	for (const unknown of ["next_cursor", "next_page", "note", "connection_id"]) {
		assert.equal(unknown in projected, false, `${unknown} does not reach the answer`);
	}
	assert.equal(JSON.stringify(projected.data), JSON.stringify(data), "the application's data object is unchanged");
	assert.deepEqual(Object.keys(projected).sort(), ["data", "emitted_at", "id", "instance_id", "object", "stream"]);
	const withAbsent = projectPairwiseDetailRecord(
		{ connection_id: "cin_a", expanded: undefined, id: "p-2", links: undefined, meta: undefined, object: "record" },
		readMap,
	) as Record<string, unknown>;
	assert.deepEqual(Object.keys(withAbsent).sort(), ["id", "instance_id", "object"], "absent members stay absent");
});

test("a relation whose name holds the stored id is dropped, raw or encoded, and the other relations stay", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const projected = projectPairwiseDetailRecord(
		{
			connection_id: "cin_a",
			expanded: { "cin%5Fa": null, cin_a: null, "see-cin_a": null, "see-cin%255fa": null, tags: null },
			id: "p-1",
			object: "record",
		},
		readMap,
	) as Record<string, unknown>;
	assert.deepEqual(Object.keys(projected.expanded as object), ["tags"]);
});

test("a display_name that holds the stored id, plain or encoded, is omitted; a clean one is kept", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const data = { display_name: "cin_a stays in application data" };
	for (const name of ["Work cin_a", "Work cin%5Fa", "Work cin%5fa", "Work cin%255Fa", { text: "cin_a" }]) {
		const projected = projectPairwiseDetailRecord(
			{ connection_id: "cin_a", data, display_name: name, id: "p-1", object: "record" },
			readMap,
		) as Record<string, unknown>;
		assert.equal("display_name" in projected, false, `display_name ${JSON.stringify(name)} is omitted`);
		assert.equal(JSON.stringify(projected.data), JSON.stringify(data), "data is untouched");
	}
	const clean = projectPairwiseDetailRecord(
		{ connection_id: "cin_a", display_name: "Work account", id: "p-1", object: "record" },
		readMap,
	) as Record<string, unknown>;
	assert.equal(clean.display_name, "Work account");
});


// A record with nothing to screen serializes as it always did: members keep their stored order, instance_id takes
// the place it had, and goes last only when the stored record had none.
test("the answer keeps the stored member order, with instance_id in its own place or last", () => {
	const readMap = pairwiseOwnerReadMap({ pdpp_instance_bindings: ownerBindings });
	const stored = {
		object: "record",
		id: "p-1",
		stream: "p",
		data: { z: 1, a: 2 },
		emitted_at: "2026-01-01T00:00:00Z",
		display_name: "Public name",
		record_json_bytes: 12,
		connector_instance_id: "cin_a",
		instance_id: "cin_a",
		meta: {},
	};
	const projected = projectPairwiseDetailRecord(stored, readMap);
	assert.equal(
		JSON.stringify(projected),
		JSON.stringify({
			object: "record",
			id: "p-1",
			stream: "p",
			data: { z: 1, a: 2 },
			emitted_at: "2026-01-01T00:00:00Z",
			display_name: "Public name",
			record_json_bytes: 12,
			instance_id: "public-a",
			meta: {},
		}),
	);
	const noInstanceId = projectPairwiseDetailRecord({ connection_id: "cin_a", id: "p-2", object: "record" }, readMap);
	assert.equal(JSON.stringify(noInstanceId), JSON.stringify({ id: "p-2", object: "record", instance_id: "public-a" }));
});

// The read maps are keyed by handle, so a handle bound again to another stored id or source would have the last
// binding replace the first without a sign, and a read of that handle would resolve to the wrong instance. The
// binding validator (`validatePairwiseInstanceBindings`) refuses both cases before the maps are built; this pins it
// for the owner map and the client map.
test("one handle naming two stored instances is refused, in the owner map and in the client map", () => {
	const refused = (error: unknown) => (error as { code?: string }).code === "grant_invalid";
	assert.throws(
		() =>
			pairwiseOwnerReadMap({
				pdpp_instance_bindings: [
					{ instance_id: "H", rs_instance: "cin_a", source_id: "source-1" },
					{ instance_id: "H", rs_instance: "cin_b", source_id: "source-2" },
				],
			}),
		refused,
	);
	assert.throws(
		() =>
			pairwiseOwnerReadMap({
				pdpp_instance_bindings: [
					{ instance_id: "H", rs_instance: "cin_a", source_id: "source-1" },
					{ instance_id: "H", rs_instance: "cin_b", source_id: "source-1" },
				],
			}),
		refused,
		"the same source does not make it one instance",
	);
	// Positive control: the same two stored instances under distinct handles are accepted and resolve both ways, so the
	// refusals above come from the shared handle and not from the shape of the bindings.
	const owner = pairwiseOwnerReadMap({
		pdpp_instance_bindings: [
			{ instance_id: "H1", rs_instance: "cin_a", source_id: "source-1" },
			{ instance_id: "H2", rs_instance: "cin_b", source_id: "source-2" },
		],
	});
	assert.equal(owner.byHandle.get("H1"), "cin_a");
	assert.equal(owner.byHandle.get("H2"), "cin_b");
	assert.equal(owner.byInternalId.get("cin_a"), "H1");
	assert.equal(owner.byInternalId.get("cin_b"), "H2");
	const clientToken = (second: string) => ({
		client_id: "client-a",
		subject_id: "owner-a",
		grant: { source: { id: "source-a" }, streams: [{ instance_ids: ["cin_a", "cin_b"], name: "items" }] },
		pdpp_instance_bindings: [
			{ instance_id: "H", rs_instance: "cin_a", source_id: "source-a", stream: "items" },
			{ instance_id: second, rs_instance: "cin_b", source_id: "source-a", stream: "items" },
		],
	});
	assert.throws(() => pairwiseClientReadMap(clientToken("H"), "source-a", "items"), refused);
	assert.equal(pairwiseClientReadMap(clientToken("H2"), "source-a", "items").byHandle.get("H2"), "cin_b");
});
