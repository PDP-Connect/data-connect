// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { getDb } from "../server/db.ts";
import { holdsAnyStoredIdOrShape, safeClientListError, sanitizeErrorBody } from "../server/pairwise-rs-list.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import {
	CLIENT_A,
	CLIENT_B,
	CONNECTOR_ID,
	INTERNAL_A,
	INTERNAL_B,
	makeFixture,
	OWNER_SUBJECT,
	type Reply,
} from "./helpers/pairwise-rs-read-fixture.ts";

// The owner has two connections of one source (A and B), but no usable
// binding can be built for B for this app: its grant and bindings name A
// only. Selecting B must get the auth layer's typed denial on every read
// route, never "400 Unsupported query parameter: instance_id" for the
// synthetic selector the route rewrote connection_id to.
async function fixtureWithUnusableBinding(t: Parameters<typeof makeFixture>[0]) {
	const fx = await makeFixture(t);
	const info = fx.introspection.get("pairwise-detail-client-token") as {
		authorization_details?: { streams?: { instance_ids?: string[] }[] }[];
		pdpp_instance_bindings?: unknown;
	};
	for (const detail of info.authorization_details ?? []) {
		for (const stream of detail.streams ?? []) stream.instance_ids = [INTERNAL_A];
	}
	info.pdpp_instance_bindings = (info.pdpp_instance_bindings as Record<string, unknown>[]).filter(
		(binding) => binding.rs_instance === INTERNAL_A,
	);
	return fx;
}

function assertTypedDenial(label: string, reply: Reply): void {
	assert.equal(reply.status, 403, `${label}: ${reply.text}`);
	const error = reply.body.error as Record<string, unknown>;
	assert.equal(error?.code, "grant_instance_not_allowed", `${label}: ${reply.text}`);
	assert.doesNotMatch(reply.text, /Unsupported query parameter/, label);
}

/** The error body minus its per-request id, for plain-vs-refused comparison. */
function errorWithoutRequestId(reply: Reply): Record<string, unknown> {
	const error = { ...(reply.body.error as Record<string, unknown>) };
	delete error.request_id;
	return error;
}

const ROUTES = [
	{ label: "schema", path: (selector: string) => `/v1/schema?stream=top_artists&${selector}` },
	{ label: "search", path: (selector: string) => `/v1/search?q=application&${selector}` },
	{ label: "records-list", path: (selector: string) => `/v1/streams/top_artists/records?${selector}` },
	{ label: "streams-list", path: (selector: string) => `/v1/streams?${selector}` },
	{ label: "stream-detail", path: (selector: string) => `/v1/streams/top_artists?${selector}` },
	{ label: "aggregate", path: (selector: string) => `/v1/streams/top_artists/aggregate?metric=count&${selector}` },
] as const;

test("selecting a connection with no usable binding returns the typed denial on schema, search and records-list", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	for (const route of ROUTES) {
		for (const selector of [`instance_id=${CLIENT_B}`, `connection_id=${INTERNAL_B}`, `connection_id=${CLIENT_B}`]) {
			assertTypedDenial(`${route.label} ${selector}`, await fx.client(route.path(selector)));
		}
	}
});

test("a selector naming the connection with a working binding still returns 200", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	for (const route of ROUTES) {
		for (const selector of [`instance_id=${CLIENT_A}`, `connection_id=${INTERNAL_A}`]) {
			const reply = await fx.client(route.path(selector));
			assert.equal(reply.status, 200, `${route.label} ${selector}: ${reply.text}`);
		}
	}
});

test("a malformed selector still returns its syntax error, and parameter syntax precedes the denial", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	for (const route of ROUTES) {
		const clash = await fx.client(route.path(`instance_id=${CLIENT_A}&connection_id=${CLIENT_B}`));
		assert.equal(clash.status, 400, `${route.label} clash: ${clash.text}`);
	}
	const schema = await fx.client(`/v1/schema?stream=top_artists&bogus=1&instance_id=${CLIENT_B}`);
	assert.equal(schema.status, 400, schema.text);
	assert.match(schema.text, /Unsupported query parameter: bogus/);
	const search = await fx.client(`/v1/search?instance_id=${CLIENT_B}`);
	assert.equal(search.status, 400, search.text);
	// The records list keeps its existing order: a selector outside the grant is refused before the other
	// parameters are read, and that refusal is the typed denial, not an unsupported-parameter error.
	const records = await fx.client(`/v1/streams/top_artists/records?bogus=1&instance_id=${CLIENT_B}`);
	assert.equal(records.status, 403, records.text);
	assert.doesNotMatch(records.text, /Unsupported query parameter/);
});

test("a selector on a stream outside the grant gets the stream's own answer, not one about the selector", async (t) => {
	const fx = await makeFixture(t, { withUngrantedStream: true });
	const routes = [
		(query: string) => `/v1/streams/folders/records?${query}`,
		(query: string) => `/v1/streams/folders?${query}`,
		(query: string) => `/v1/streams/folders/aggregate?metric=count&${query}`,
	];
	for (const path of routes) {
		const plain = await fx.client(path("").replace(/[?&]$/, ""));
		for (const selector of [`instance_id=${CLIENT_A}`, `connection_id=${INTERNAL_A}`]) {
			const reply = await fx.client(path(selector));
			assert.doesNotMatch(reply.text, /Unsupported query parameter/, `${path(selector)}: ${reply.text}`);
			assert.equal(reply.status, plain.status, `${path(selector)}: ${reply.text} vs ${plain.text}`);
			assert.equal(
				(reply.body.error as Record<string, unknown> | undefined)?.code,
				(plain.body.error as Record<string, unknown> | undefined)?.code,
				path(selector),
			);
		}
	}
});

test("a refused selector still carries the reference trace id", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	for (const route of ROUTES) {
		const reply = await fx.client(route.path(`instance_id=${CLIENT_B}`));
		assertTypedDenial(route.label, reply);
		assert.match(reply.headers.toLowerCase(), /pdpp-reference-trace-id","trc_/, `${route.label}: ${reply.headers}`);
	}
});

test("the trace id on a refused selector resolves to query.received and query.rejected events", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	for (const route of ROUTES) {
		const reply = await fx.client(route.path(`instance_id=${CLIENT_B}`));
		assertTypedDenial(route.label, reply);
		const traceId = /pdpp-reference-trace-id","(trc_[^"]+)"/i.exec(reply.headers)?.[1];
		assert.ok(traceId, `${route.label}: ${reply.headers}`);
		// Read the spine rows for this trace directly: the owner-scoped page
		// helper needs a people row this fixture does not seed.
		const rows =
			process.env.CORE1_DETAIL_PG === "1"
				? (await postgresQuery("SELECT * FROM spine_events WHERE trace_id = $1", [traceId])).rows
				: (getDb()
						.prepare("SELECT * FROM spine_events WHERE trace_id = ?")
						.all(traceId) as { event_type: string }[]);
		const kinds = rows.map((row) => row.event_type);
		assert.equal(kinds.filter((k) => k === "query.received").length, 1, `${route.label}: ${kinds.join(",")}`);
		assert.equal(kinds.filter((k) => k === "query.rejected").length, 1, `${route.label}: ${kinds.join(",")}`);
		assert.doesNotMatch(JSON.stringify(rows), new RegExp(INTERNAL_B), route.label);
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_B), route.label);
	}
});

test("a malformed filter value answers its own error, not the selector denial, on schema, search and aggregate", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	const cases = [
		`/v1/schema?stream=top_artists&filter[rank]=abc&instance_id=${CLIENT_B}`,
		`/v1/search?q=application&streams[]=top_artists&filter[rank]=abc&instance_id=${CLIENT_B}`,
		`/v1/streams/top_artists/aggregate?metric=count&filter[rank][gte]=abc&instance_id=${CLIENT_B}`,
	];
	for (const path of cases) {
		const reply = await fx.client(path);
		assert.equal(reply.status, 400, `${path}: ${reply.text}`);
		assert.notEqual(
			(reply.body.error as Record<string, unknown>)?.code,
			"grant_instance_not_allowed",
			`${path}: ${reply.text}`,
		);
		assert.match(reply.text, /filter/, path);
	}
	// The same precedence for the routes' other value and stream errors.
	const detail = await fx.client(`/v1/schema?detail=full&instance_id=${CLIENT_B}`);
	assert.equal(detail.status, 400, detail.text);
	assert.match(detail.text, /detail/, detail.text);
	const stream = await fx.client(`/v1/search?q=application&streams[]=folders&instance_id=${CLIENT_B}`);
	assert.equal(stream.status, 403, stream.text);
	assert.equal(
		(stream.body.error as Record<string, unknown>)?.code,
		"grant_stream_not_allowed",
		stream.text,
	);
});

test("cross-stream-disabled search without streams[] answers streams-required for usable and unusable selectors alike", async (t) => {
	const cases = [
		{ label: "lexical", options: { lexicalCrossStreamDisabled: true }, route: "/v1/search" },
		{ label: "semantic", options: { semanticCrossStreamDisabled: true }, route: "/v1/search/semantic" },
		// Hybrid: lexical cross_stream enabled, semantic disabled only. The either-capability gate must still
		// answer streams-required before any lexical planning, for usable and unusable selectors alike.
		{ label: "hybrid semantic-only-disabled", options: { lexicalCrossStreamEnabled: true, semanticCrossStreamDisabled: true }, route: "/v1/search/hybrid" },
		{ label: "hybrid both-disabled", options: { lexicalCrossStreamDisabled: true, semanticCrossStreamDisabled: true }, route: "/v1/search/hybrid" },
	] as const;
	for (const { label, options, route } of cases) {
		const fx = await makeFixture(t, options);
		try {
			// Make CLIENT_B unusable while keeping the grant naming A only for search.
			const info = fx.introspection.get("pairwise-detail-client-token") as { authorization_details?: { streams?: { instance_ids?: string[] }[] }[]; pdpp_instance_bindings?: unknown };
			for (const detail of info.authorization_details ?? []) for (const stream of detail.streams ?? []) stream.instance_ids = [INTERNAL_A];
			info.pdpp_instance_bindings = (info.pdpp_instance_bindings as Record<string, unknown>[]).filter((b) => b.rs_instance === INTERNAL_A);
			// The plain request first: a refused (or usable) selector must answer exactly as it does, so a
			// degraded plain path (e.g. hybrid falling back to lexical-only) cannot hide behind both
			// refused selectors agreeing with each other.
			const plain = await fx.client(`${route}?q=application`);
			assert.equal(plain.status, 400, `${label} plain: ${plain.text}`);
			assert.equal((plain.body.error as Record<string, unknown>)?.code, "invalid_request", `${label} plain: ${plain.text}`);
			assert.match(plain.text, /streams\[\] is required/, `${label} plain`);
			for (const selector of [`instance_id=${CLIENT_A}`, `instance_id=${CLIENT_B}`, `connection_id=${CLIENT_B}`]) {
				const reply = await fx.client(`${route}?q=application&${selector}`);
				assert.equal(reply.status, plain.status, `${label} ${selector}: ${reply.text} vs ${plain.text}`);
				assert.deepEqual(errorWithoutRequestId(reply), errorWithoutRequestId(plain), `${label} ${selector}: ${reply.text} vs ${plain.text}`);
			}
		} finally {
			// Restore the process-global semantic backend per case, not stacked in t.after.
			fx.restoreSemanticBackend();
		}
	}
});

test("ambiguous detail=full schema answers ambiguous_schema_detail for an unusable selector and with no selector alike", async (t) => {
	const fx = await makeFixture(t);
	const plain = await fx.client(`/v1/schema?stream=top_artists&detail=full`);
	assert.equal((plain.body.error as Record<string, unknown>)?.code, "ambiguous_schema_detail", plain.text);
	const refused = await fx.client(`/v1/schema?stream=top_artists&detail=full&instance_id=inst_v1_pairwise_client_unusable`);
	assert.equal(refused.status, plain.status, refused.text);
	assert.equal((refused.body.error as Record<string, unknown>)?.code, "ambiguous_schema_detail", refused.text);
	// Same error body as the no-selector reply, modulo the per-request id: the early error carries the same
	// available_connections policy and stored-id sanitising as the handler error.
	assert.deepEqual(errorWithoutRequestId(refused), errorWithoutRequestId(plain));
	// Equality alone would pass if both replies leaked stored ids the same way; neither may name one.
	for (const reply of [plain, refused]) {
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_A), reply.text);
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_B), reply.text);
		// The refusal tells the caller to retry with a connection id, so on both paths it must name the
		// app's own handles to retry with, not merely omit the stored ids.
		assert.equal((reply.body.error as Record<string, unknown>)?.retry_with, "connection_id", reply.text);
		const available = (reply.body.error as Record<string, unknown>)?.available_connections as
			| { connection_id?: unknown }[]
			| undefined;
		assert.deepEqual(
			available?.map((entry) => entry.connection_id).sort(),
			[CLIENT_A, CLIENT_B].sort(),
			reply.text,
		);
	}
	// A caller who already sent connection_id keeps the selector denial, not "retry with connection_id".
	const byConnection = await fx.client(`/v1/schema?stream=top_artists&detail=full&connection_id=cin_never_existed`);
	assert.equal(byConnection.status, 403, byConnection.text);
	assert.equal((byConnection.body.error as Record<string, unknown>)?.code, "grant_instance_not_allowed", byConnection.text);
});
test("ambiguous detail=full schema keeps the usable connection's handle when another binding is unusable", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	// The grant names both connections again, but the bindings still cover A only: building the whole read
	// scope throws over B, yet the refusal must still name A's handle to retry with. B, which has no usable
	// binding, is named without a connection id rather than by its stored id.
	const info = fx.introspection.get("pairwise-detail-client-token") as {
		authorization_details?: { streams?: { instance_ids?: string[] }[] }[];
	};
	for (const detail of info.authorization_details ?? []) {
		for (const stream of detail.streams ?? []) stream.instance_ids = [INTERNAL_A, INTERNAL_B];
	}
	const plain = await fx.client(`/v1/schema?stream=top_artists&detail=full`);
	const refused = await fx.client(`/v1/schema?stream=top_artists&detail=full&instance_id=inst_v1_pairwise_client_unusable`);
	for (const reply of [plain, refused]) {
		assert.equal((reply.body.error as Record<string, unknown>)?.code, "ambiguous_schema_detail", reply.text);
		assert.equal((reply.body.error as Record<string, unknown>)?.retry_with, "connection_id", reply.text);
		const available = (reply.body.error as Record<string, unknown>)?.available_connections as
			| { connection_id?: unknown }[]
			| undefined;
		assert.equal(available?.length, 2, reply.text);
		assert.deepEqual(
			available?.map((entry) => entry.connection_id).filter((id) => typeof id === "string"),
			[CLIENT_A],
			reply.text,
		);
		assert.equal(available?.filter((entry) => !("connection_id" in entry)).length, 1, reply.text);
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_A), reply.text);
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_B), reply.text);
		assert.doesNotMatch(reply.text, new RegExp(CLIENT_B), reply.text);
	}
	assert.deepEqual(errorWithoutRequestId(refused), errorWithoutRequestId(plain), `${refused.text} vs ${plain.text}`);
});

test("ambiguous detail=full schema drops display names holding stored ids instead of collapsing to a generic error", async (t) => {
	const fx = await makeFixture(t);
	const now = new Date().toISOString();
	// Owner-set labels: one holds a cin_ id outside this grant, the other this grant's stored id
	// percent-encoded. Neither may make the sanitizer strip the whole refusal, handles included.
	for (const [connectorInstanceId, displayName] of [
		[INTERNAL_A, "cin_0123456789abcdef01234567"],
		[INTERNAL_B, INTERNAL_B.replaceAll("_", "%5F")],
	] as const) {
		await fx.store.upsert({
			connectorId: CONNECTOR_ID,
			connectorInstanceId,
			createdAt: now,
			displayName,
			ownerSubjectId: OWNER_SUBJECT,
			sourceBinding: { fixture: connectorInstanceId },
			sourceBindingKey: connectorInstanceId,
			sourceKind: "account",
			status: "active",
			updatedAt: now,
		});
	}
	const plain = await fx.client(`/v1/schema?stream=top_artists&detail=full`);
	const refused = await fx.client(`/v1/schema?stream=top_artists&detail=full&instance_id=inst_v1_pairwise_client_unusable`);
	for (const reply of [plain, refused]) {
		assert.equal((reply.body.error as Record<string, unknown>)?.code, "ambiguous_schema_detail", reply.text);
		assert.equal((reply.body.error as Record<string, unknown>)?.retry_with, "connection_id", reply.text);
		const available = (reply.body.error as Record<string, unknown>)?.available_connections as
			| { connection_id?: unknown; display_name?: unknown }[]
			| undefined;
		assert.deepEqual(
			available?.map((entry) => entry.connection_id).sort(),
			[CLIENT_A, CLIENT_B].sort(),
			reply.text,
		);
		assert.ok(
			available?.every((entry) => !("display_name" in entry)),
			reply.text,
		);
		assert.doesNotMatch(reply.text, /cin_0123456789abcdef01234567/, reply.text);
		assert.doesNotMatch(reply.text, /%5F/, reply.text);
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_A), reply.text);
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_B), reply.text);
	}
	assert.deepEqual(errorWithoutRequestId(refused), errorWithoutRequestId(plain), `${refused.text} vs ${plain.text}`);
});

test("ambiguous detail=full schema counts a revoked second connection the same with or without a refused selector", async (t) => {
	const fx = await makeFixture(t);
	const now = new Date().toISOString();
	await fx.store.upsert({
		connectorId: CONNECTOR_ID,
		connectorInstanceId: INTERNAL_B,
		createdAt: now,
		displayName: INTERNAL_B,
		ownerSubjectId: OWNER_SUBJECT,
		sourceBinding: { fixture: INTERNAL_B },
		sourceBindingKey: INTERNAL_B,
		sourceKind: "account",
		status: "revoked",
		updatedAt: now,
	});
	// A grant keeps reading a connection revoked after approval (source-kind-runtime-neutrality pins that), so
	// B is still one of the grant's sources and detail=full stays ambiguous. The early refusal counts sources
	// the way the handler does, so a refused selector answers exactly the plain reply, body included.
	const plain = await fx.client(`/v1/schema?stream=top_artists&detail=full`);
	assert.equal((plain.body.error as Record<string, unknown>)?.code, "ambiguous_schema_detail", plain.text);
	const refused = await fx.client(`/v1/schema?stream=top_artists&detail=full&instance_id=inst_v1_pairwise_client_unusable`);
	assert.equal(refused.status, plain.status, refused.text);
	assert.deepEqual(errorWithoutRequestId(refused), errorWithoutRequestId(plain), `${refused.text} vs ${plain.text}`);
	for (const reply of [plain, refused]) {
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_A), reply.text);
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_B), reply.text);
	}
});
test("ambiguous detail=full schema fallback drops bindings failing each usable-binding guard", async (t) => {
	const fx = await makeFixture(t);
	const info = fx.introspection.get("pairwise-detail-client-token") as { pdpp_instance_bindings?: unknown };
	const original = info.pdpp_instance_bindings as Record<string, unknown>[];
	const sourceId = original[0]?.source_id as string;
	const binding = (instance_id: string, rs_instance: string, extra: Record<string, unknown> = {}) => ({
		instance_id,
		rs_instance,
		source_id: sourceId,
		stream: "top_artists",
		...extra,
	});
	const altA = "inst_v1_pairwise_client_a_alt";
	// Each case names the bindings (top_artists only, so the whole scope cannot be built and the fallback
	// names what it can) and the only handles the refusal may carry, on plain and refused-selector alike.
	const cases: { label: string; bindings: Record<string, unknown>[]; handles: string[]; absent?: string[] }[] = [
		// Conflicts over a stored id, in both orders: A is contested, B keeps its uncontested handle.
		{ label: "stored conflict", bindings: [binding(CLIENT_A, INTERNAL_A), binding(altA, INTERNAL_A), binding(CLIENT_B, INTERNAL_B)], handles: [CLIENT_B], absent: [CLIENT_A, altA] },
		{ label: "stored conflict reversed", bindings: [binding(CLIENT_B, INTERNAL_B), binding(altA, INTERNAL_A), binding(CLIENT_A, INTERNAL_A)], handles: [CLIENT_B], absent: [CLIENT_A, altA] },
		// Conflicts over a handle, in both orders: the handle is contested, so neither side is named by it.
		{ label: "handle conflict", bindings: [binding(CLIENT_A, INTERNAL_A), binding(CLIENT_A, INTERNAL_B)], handles: [], absent: [CLIENT_A] },
		{ label: "handle conflict reversed", bindings: [binding(CLIENT_A, INTERNAL_B), binding(CLIENT_A, INTERNAL_A)], handles: [], absent: [CLIENT_A] },
		// A->h1, A->h2, B->h2 in both orders: h2 is claimed for A too, so B is not named by it either.
		{ label: "skipped binding handle", bindings: [binding(CLIENT_A, INTERNAL_A), binding(CLIENT_B, INTERNAL_A), binding(CLIENT_B, INTERNAL_B)], handles: [], absent: [CLIENT_A, CLIENT_B] },
		{ label: "skipped binding handle reversed", bindings: [binding(CLIENT_B, INTERNAL_B), binding(CLIENT_B, INTERNAL_A), binding(CLIENT_A, INTERNAL_A)], handles: [], absent: [CLIENT_A, CLIENT_B] },
		// A handle that is, encodes, or embeds a stored id (this grant's or a foreign one) is dropped.
		{ label: "handle is stored id", bindings: [binding(CLIENT_A, INTERNAL_A), binding(INTERNAL_B, INTERNAL_B)], handles: [CLIENT_A] },
		{ label: "handle encodes grant stored id", bindings: [binding(CLIENT_A, INTERNAL_A), binding(INTERNAL_B.replaceAll("_", "%5F"), INTERNAL_B)], handles: [CLIENT_A], absent: ["%5F"] },
		{ label: "handle encodes foreign stored id", bindings: [binding(CLIENT_A, INTERNAL_A), binding("cin%5F0123456789abcdef01234567", INTERNAL_B)], handles: [CLIENT_A], absent: ["cin%5F0123456789abcdef01234567", "0123456789abcdef01234567"] },
		{ label: "handle encodes cin prefix", bindings: [binding(CLIENT_A, INTERNAL_A), binding("%63in_0123456789abcdef01234567", INTERNAL_B)], handles: [CLIENT_A], absent: ["0123456789abcdef01234567"] },
		{ label: "handle embeds foreign stored id", bindings: [binding(CLIENT_A, INTERNAL_A), binding("xcin_0123456789abcdef01234567", INTERNAL_B)], handles: [CLIENT_A], absent: ["0123456789abcdef01234567"] },
		{ label: "handle embeds after underscore", bindings: [binding(CLIENT_A, INTERNAL_A), binding("_cin_0123456789abcdef01234567", INTERNAL_B)], handles: [CLIENT_A], absent: ["0123456789abcdef01234567"] },
		// A binding carrying grant_id, or outside the grant, source or stream, is not usable for B.
		{ label: "binding with grant_id", bindings: [binding(CLIENT_A, INTERNAL_A), binding(CLIENT_B, INTERNAL_B, { grant_id: "grant_x" })], handles: [CLIENT_A], absent: [CLIENT_B] },
		{ label: "binding outside grant", bindings: [binding(CLIENT_A, INTERNAL_A), binding(CLIENT_B, "cin_fedcba9876543210fedcba98")], handles: [CLIENT_A], absent: [CLIENT_B, "cin_fedcba9876543210fedcba98"] },
		{ label: "binding outside source", bindings: [binding(CLIENT_A, INTERNAL_A), binding(CLIENT_B, INTERNAL_B, { source_id: "other_source" })], handles: [CLIENT_A], absent: [CLIENT_B] },
		{ label: "binding outside stream", bindings: [binding(CLIENT_A, INTERNAL_A), binding(CLIENT_B, INTERNAL_B, { stream: "not_a_granted_stream" })], handles: [CLIENT_A], absent: [CLIENT_B] },
	];
	try {
		for (const { label, bindings, handles, absent } of cases) {
			info.pdpp_instance_bindings = bindings;
			const plain = await fx.client(`/v1/schema?stream=top_artists&detail=full`);
			const refused = await fx.client(`/v1/schema?stream=top_artists&detail=full&instance_id=inst_v1_pairwise_client_unusable`);
			for (const reply of [plain, refused]) {
				assert.equal((reply.body.error as Record<string, unknown>)?.code, "ambiguous_schema_detail", `${label}: ${reply.text}`);
				assert.equal((reply.body.error as Record<string, unknown>)?.retry_with, "connection_id", `${label}: ${reply.text}`);
				const available = (reply.body.error as Record<string, unknown>)?.available_connections as
					| { connection_id?: unknown }[]
					| undefined;
				assert.equal(available?.length, 2, `${label}: ${reply.text}`);
				assert.deepEqual(
					available?.map((entry) => entry.connection_id).filter((id) => typeof id === "string").sort(),
					[...handles].sort(),
					`${label}: ${reply.text}`,
				);
				assert.equal(available?.filter((entry) => !("connection_id" in entry)).length, 2 - handles.length, `${label}: ${reply.text}`);
				assert.doesNotMatch(reply.text, new RegExp(INTERNAL_A), `${label}: ${reply.text}`);
				assert.doesNotMatch(reply.text, new RegExp(INTERNAL_B), `${label}: ${reply.text}`);
				for (const gone of absent ?? []) assert.ok(!reply.text.includes(gone), `${label} leaked ${gone}: ${reply.text}`);
			}
			assert.deepEqual(errorWithoutRequestId(refused), errorWithoutRequestId(plain), `${label}: ${refused.text} vs ${plain.text}`);
		}
	} finally {
		info.pdpp_instance_bindings = original;
	}
});

test("ambiguous detail=full schema drops display names embedding a stored-id-shaped string", async (t) => {
	const fx = await makeFixture(t);
	const now = new Date().toISOString();
	// Embedded after a word character or underscore: no word boundary before `cin_`, still dropped, and
	// the refusal (handles included) is not collapsed to a generic error by the sanitizer.
	for (const [connectorInstanceId, displayName] of [
		[INTERNAL_A, "xcin_0123456789abcdef01234567"],
		[INTERNAL_B, "_cin_fedcba9876543210fedcba98"],
	] as const) {
		await fx.store.upsert({
			connectorId: CONNECTOR_ID,
			connectorInstanceId,
			createdAt: now,
			displayName,
			ownerSubjectId: OWNER_SUBJECT,
			sourceBinding: { fixture: connectorInstanceId },
			sourceBindingKey: connectorInstanceId,
			sourceKind: "account",
			status: "active",
			updatedAt: now,
		});
	}
	const plain = await fx.client(`/v1/schema?stream=top_artists&detail=full`);
	const refused = await fx.client(`/v1/schema?stream=top_artists&detail=full&instance_id=inst_v1_pairwise_client_unusable`);
	for (const reply of [plain, refused]) {
		assert.equal((reply.body.error as Record<string, unknown>)?.code, "ambiguous_schema_detail", reply.text);
		const available = (reply.body.error as Record<string, unknown>)?.available_connections as
			| { connection_id?: unknown; display_name?: unknown }[]
			| undefined;
		assert.deepEqual(available?.map((entry) => entry.connection_id).sort(), [CLIENT_A, CLIENT_B].sort(), reply.text);
		assert.ok(available?.every((entry) => !("display_name" in entry)), reply.text);
		assert.doesNotMatch(reply.text, /0123456789abcdef01234567|fedcba9876543210fedcba98/, reply.text);
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_A), reply.text);
		assert.doesNotMatch(reply.text, new RegExp(INTERNAL_B), reply.text);
	}
	assert.deepEqual(errorWithoutRequestId(refused), errorWithoutRequestId(plain), `${refused.text} vs ${plain.text}`);
});

// The shared refusal construction behind the schema, streams-list, records-list and blob error paths:
// a foreign stored id (real shape: cin_ plus 24 lowercase hex) never survives plain, embedded after a
// word character, percent-encoded or double-encoded, in any member; the app's own handle and an
// ordinary display name containing cin_ do.
const FOREIGN_STORED_ID = "cin_0123456789abcdef01234567";
const ENCODED_FORMS = [
	FOREIGN_STORED_ID,
	`x${FOREIGN_STORED_ID}`,
	`_${FOREIGN_STORED_ID}`,
	FOREIGN_STORED_ID.replace("_", "%5F"),
	`%63${FOREIGN_STORED_ID.slice(1)}`,
	FOREIGN_STORED_ID.replace("_", "%255F"),
	`cin_unattributed_0123456789abcdef01234567`,
];

test("refusal construction drops a foreign stored id in every encoding and member", () => {
	const handle = "inst_v1_cin_client_a";
	for (const form of ENCODED_FORMS) {
		// Upstream error message on the list/blob paths (safeClientListError is their only scrub).
		const listed = safeClientListError(
			Object.assign(new Error(`upstream said ${form}`), { code: "invalid_request", param: "connection_id" }),
			[INTERNAL_A],
			[handle],
		) as Error & { code?: string; param?: string };
		assert.ok(!listed.message.includes("0123456789abcdef01234567"), `${form}: ${listed.message}`);
		assert.equal(listed.code, "invalid_request", form);
		assert.equal(listed.param, "connection_id", form);
		// Message, code, type, request_id, top-level and string error bodies (sanitizeErrorBody).
		for (const body of [
			{ error: { code: "invalid_request", message: `upstream said ${form}` } },
			{ error: { code: form, message: "nope" } },
			{ error: { code: "invalid_request", message: "nope", type: form } },
			{ error: { code: "invalid_request", message: "nope", request_id: form } },
			{ error: { code: "invalid_request", message: "nope" }, detail: form },
			{ error: form },
		]) {
			const out = sanitizeErrorBody(body, [INTERNAL_A], [handle]) as { error: Record<string, unknown> };
			assert.ok(!JSON.stringify(out).includes("0123456789abcdef01234567"), `${form}: ${JSON.stringify(out)}`);
			assert.deepEqual(Object.keys(out), ["error"], form);
		}
	}
});

test("refusal construction keeps the app's handle, ordinary cin_ words and the retry fields", () => {
	const handle = "inst_v1_cin_client_a";
	assert.equal(holdsAnyStoredIdOrShape("marcin_kowalski", [INTERNAL_A]), false);
	assert.equal(holdsAnyStoredIdOrShape("lucin_a", [INTERNAL_A]), false);
	assert.equal(holdsAnyStoredIdOrShape(handle, [INTERNAL_A], [handle]), false);
	const out = sanitizeErrorBody(
		{
			error: {
				code: "ambiguous_schema_detail",
				message: `retry with ${handle}`,
				param: "connection_id",
				retry_with: "connection_id",
				request_id: "req_123",
				available_connections: [
					{
						connection_id: handle,
						connector_key: "spotify",
						stream: "top_artists",
						display_name: "marcin_kowalski",
						connector_instance_id: INTERNAL_A,
						extra: FOREIGN_STORED_ID,
					},
					{ connection_id: FOREIGN_STORED_ID, connector_key: FOREIGN_STORED_ID, display_name: 42, stream: null },
				],
			},
		},
		[INTERNAL_A],
		[handle],
	) as { error: Record<string, unknown> };
	assert.equal(out.error.code, "ambiguous_schema_detail");
	assert.equal(out.error.retry_with, "connection_id");
	assert.equal(out.error.request_id, "req_123");
	// An entry naming a connection outside the app's handles is dropped whole, so neither its
	// descriptive fields nor its place in the count reach the app.
	assert.deepEqual(out.error.available_connections, [
		{ connection_id: handle, connector_key: "spotify", stream: "top_artists", display_name: "marcin_kowalski" },
	]);
	assert.ok(!JSON.stringify(out).includes(INTERNAL_A), JSON.stringify(out));
	// A safe list error naming the app's own handle keeps its code and message. The error is
	// always rebuilt from the allowlist, so unchecked members never ride along.
	const safe = Object.assign(new Error(`no such connection ${handle}`), { code: "connection_not_found" });
	const rebuilt = safeClientListError(safe, [INTERNAL_A], [handle]) as Error & { code?: string };
	assert.equal(rebuilt.code, "connection_not_found");
	assert.equal(rebuilt.message, `no such connection ${handle}`);
});

test("ambiguous detail=full schema keeps an ordinary display name containing cin_", async (t) => {
	const fx = await makeFixture(t);
	const now = new Date().toISOString();
	for (const [connectorInstanceId, displayName] of [
		[INTERNAL_A, "marcin_kowalski"],
		[INTERNAL_B, "lucin_a"],
	] as const) {
		await fx.store.upsert({
			connectorId: CONNECTOR_ID,
			connectorInstanceId,
			createdAt: now,
			displayName,
			ownerSubjectId: OWNER_SUBJECT,
			sourceBinding: { fixture: connectorInstanceId },
			sourceBindingKey: connectorInstanceId,
			sourceKind: "account",
			status: "active",
			updatedAt: now,
		});
	}
	const reply = await fx.client(`/v1/schema?stream=top_artists&detail=full`);
	assert.equal((reply.body.error as Record<string, unknown>)?.code, "ambiguous_schema_detail", reply.text);
	assert.equal((reply.body.error as Record<string, unknown>)?.retry_with, "connection_id", reply.text);
	const available = (reply.body.error as Record<string, unknown>)?.available_connections as
		| { connection_id?: unknown; display_name?: unknown }[]
		| undefined;
	assert.deepEqual(available?.map((entry) => entry.connection_id).sort(), [CLIENT_A, CLIENT_B].sort(), reply.text);
	assert.deepEqual(
		available?.map((entry) => entry.display_name).sort(),
		["lucin_a", "marcin_kowalski"],
		reply.text,
	);
});
