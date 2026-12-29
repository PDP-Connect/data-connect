// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { emitSpineEvent, listRunSummariesByConnectorIds, listSpineCorrelations } from "../lib/spine.ts";
import { CLOSED_INTERVAL_MAX_PAGES, getLatestConnectorRunSummaryBefore, runCouldTouch } from "../server/connector-run-evidence.ts";
import { withDiscoveryReadConcurrency } from "../server/discovery-read-concurrency.ts";
import { personScopeFromBearer } from "../server/person-scope.ts";
import {
	CLIENT_A,
	CLIENT_B,
	CONNECTOR_ID,
	type Fixture,
	INTERNAL_A,
	INTERNAL_B,
	INTERNAL_C,
	INTERNAL_FOREIGN,
	INTERNAL_INACTIVE,
	ingestRecord,
	makeFixture,
	OWNER_A,
	OWNER_B,
	OWNER_C,
	OWNER_SUBJECT,
	OWNER_TOKEN,
	type Reply,
	SOURCE_ID,
} from "./helpers/pairwise-rs-read-fixture.ts";
import { clientReadScope, projectClientStreamMetadata, projectClientStreamSummary } from "../server/pairwise-rs-list.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { findStoredIdLeaks } from "./helpers/stored-id-leak-scan.ts";

// Core, "Freshness metadata": `freshness` is an array with one entry per authorized instance. A client entry is
// { instance_id (the app's handle), last_success_at (cut to the declared granularity) } and never a failure time;
// an owner entry may add last_failure_at. The declared granularity is in the protected resource metadata.

const STORED_IDS = [INTERNAL_A, INTERNAL_B, INTERNAL_C, INTERNAL_FOREIGN];
const OWNER_SCOPE = `connector_id=${CONNECTOR_ID}`;
const OLD_SUCCESS = "2026-03-01T10:17:00.000Z";
const OLD_SUCCESS_SHOWN = "2026-03-01T10:00:00.000Z";

// The run history is read for a person who exists; the fixture's instances belong to this one.
async function addFixtureOwner() {
	await createPeopleStore().createPerson({ isAdmin: false, name: "Fixture owner", signInName: "fixture-owner", subjectId: OWNER_SUBJECT, verifier: null });
}

interface RunShape {
	/** The streams the run was started for; the fixture's own stream when absent, and nothing recorded when null. */
	readonly streams?: readonly Record<string, unknown>[] | null;
	/** A run that only filled gaps, with the streams it filled. */
	readonly filled?: readonly string[];
}

async function runEnded(id: string, instance: string, at: string, status: "succeeded" | "failed" | "cancelled" | "abandoned", shape: RunShape = {}) {
	const base = {
		object_id: id,
		object_type: "run",
		run_id: id,
		source_id: CONNECTOR_ID,
		source_kind: "connector",
		subject_id: OWNER_SUBJECT,
	};
	const { filled, streams = [{ name: "top_artists" }, { name: "saved_tracks" }] } = shape;
	await emitSpineEvent({
		...base,
		data: { boot_epoch: "11111111-1111-4111-8111-111111111111", connector_instance_id: instance, seq: 1, ...(streams && { scope: { streams } }) },
		event_type: "run.started",
		occurred_at: new Date(Date.parse(at) - 1).toISOString(),
		status: "started",
	});
	await emitSpineEvent({
		...base,
		data: {
			connector_instance_id: instance,
			...(filled && { recovery_only: true }),
			...(filled?.length && { recovery_gap_closure_facts: { streams: filled.map((stream) => ({ recovered_count: 1, stream })) } }),
		},
		event_type: { abandoned: "run.abandoned", cancelled: "run.cancelled", failed: "run.failed", succeeded: "run.completed" }[status],
		occurred_at: at,
		status,
	});
}

function entriesOf(row: Record<string, unknown>): Record<string, unknown>[] {
	assert.ok(Array.isArray(row.freshness), `freshness must be an array: ${JSON.stringify(row.freshness)}`);
	return row.freshness as Record<string, unknown>[];
}

function rowsOf(reply: Reply): Record<string, unknown>[] {
	assert.equal(reply.status, 200, reply.text);
	return reply.body.data as Record<string, unknown>[];
}

function byHandle(entries: Record<string, unknown>[]): Map<string, Record<string, unknown>> {
	return new Map(entries.map((entry) => [String(entry.instance_id), entry]));
}

test("the stream list gives an app one freshness entry per instance of the grant, by handle, cut to the hour, with no failure time", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	await runEnded("run_a_old", INTERNAL_A, OLD_SUCCESS, "succeeded");
	await runEnded("run_a_now", INTERNAL_A, new Date().toISOString(), "succeeded");
	await runEnded("run_b_failed", INTERNAL_B, OLD_SUCCESS, "failed");
	const reply = await fx.client("/v1/streams");
	assert.deepEqual(findStoredIdLeaks(reply, STORED_IDS), [], reply.text);
	for (const row of rowsOf(reply)) {
		const entries = entriesOf(row);
		assert.deepEqual(entries.map((entry) => entry.instance_id).sort(), [CLIENT_A, CLIENT_B], `${row.name}: every instance, once`);
		for (const entry of entries) {
			assert.deepEqual(Object.keys(entry).sort(), ["instance_id", "last_success_at"], "no failure time, no other member");
		}
	}
	const tops = rowsOf(reply).filter((row) => row.name === "top_artists");
	assert.equal(tops.length, 1, "a stream that two instances hold is listed once");
	const top = tops[0] as Record<string, unknown>;
	const seen = byHandle(entriesOf(top));
	// The success of the hour still open is not shown; the older one, in an interval that has ended, is, cut to its hour.
	assert.equal(seen.get(CLIENT_A)?.last_success_at, OLD_SUCCESS_SHOWN);
	assert.equal(seen.get(CLIENT_B)?.last_success_at, null, "a failure is a success of nobody; a sibling's run is not B's");
});

type Discovered = { streams: object[] };

test("what an app reads about its streams does not change when a field outside its grant does, and tells no collection time", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	const paths = ["/v1/streams", "/v1/streams/top_artists", "/v1/schema", "/v1/schema?view=compact", "/v1/connectors"];
	const read = async () => {
		const replies = await Promise.all(paths.map((path) => fx.client(path)));
		for (const reply of replies) assert.equal(reply.status, 200, reply.text);
		return replies.map(({ body }) => body);
	};
	const change = (emitted_at: string) =>
		ingestRecord(
			{ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A },
			{
				data: { id: "shared", name: "application A", observed_at: emitted_at, rank: 7 },
				emitted_at,
				key: "shared",
				stream: "top_artists",
			},
		);
	const before = await read();
	await change("2026-03-05T00:00:00Z");
	assert.deepEqual(await read(), before, "before any run");

	await runEnded("run_success", INTERNAL_A, "2026-03-06T10:17:03.000Z", "succeeded");
	await runEnded("run_failure", INTERNAL_A, "2026-03-07T11:18:04.000Z", "failed");
	const collected = await read();
	assert.doesNotMatch(JSON.stringify(collected), /10:17:03|11:18:04/, "an exact success time, or any failure time");
	const [, , schema, , listed] = collected as [unknown, unknown, { connectors: Discovered[] }, unknown, { data: Discovered[] }];
	for (const { streams } of [...schema.connectors, ...listed.data]) {
		assert.ok(streams.length > 0);
		for (const stream of streams) assert.equal(Object.hasOwn(stream, "freshness"), false, JSON.stringify(stream));
	}
	await change("2026-03-08T00:00:00Z");
	assert.deepEqual(await read(), collected, "after a run");

	const ownSchema = await fx.owner("/v1/schema");
	assert.match(ownSchema.text, /"freshness":\{"status"/, "the owner keeps the status");
	const [streams, connectors] = [await fx.owner(`/v1/streams?${OWNER_SCOPE}`), await fx.owner("/v1/connectors")];
	assert.match(streams.text, /"last_updated":"2026-03-08/, "the owner still sees when a record last changed");
	assert.match(connectors.text, /11:18:04/, "the owner still sees the last attempt");
});

test("stream metadata gives the same array to an app", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	await runEnded("run_a_old", INTERNAL_A, OLD_SUCCESS, "succeeded");
	const reply = await fx.client("/v1/streams/top_artists");
	assert.equal(reply.status, 200, reply.text);
	assert.deepEqual(findStoredIdLeaks(reply, STORED_IDS), [], reply.text);
	const seen = byHandle(entriesOf(reply.body));
	assert.deepEqual([...seen.keys()].sort(), [CLIENT_A, CLIENT_B]);
	assert.equal(seen.get(CLIENT_A)?.last_success_at, OLD_SUCCESS_SHOWN);
	assert.equal(Object.hasOwn(seen.get(CLIENT_A) as object, "last_failure_at"), false);
});

test("an app naming one instance still sees the whole grant's instances in the array", async (t) => {
	const fx = await makeFixture(t);
	const reply = await fx.client(`/v1/streams?instance_id=${CLIENT_A}`);
	for (const row of rowsOf(reply)) {
		assert.deepEqual(entriesOf(row).map((entry) => entry.instance_id).sort(), [CLIENT_A, CLIENT_B]);
	}
});

/** Gives the owner's disconnected connection its handle, as a real owner token does: its saved records stay readable. */
function nameDisconnected(fx: Fixture): void {
	const token = fx.introspection.get(OWNER_TOKEN) as { pdpp_instance_bindings: Record<string, unknown>[] };
	token.pdpp_instance_bindings.push({ instance_id: OWNER_C, rs_instance: INTERNAL_INACTIVE, source_id: SOURCE_ID });
}

test("the owner gets an array too: the owner's handles, as on records, exact times, and a failure time", async (t) => {
	const fx = await makeFixture(t);
	nameDisconnected(fx);
	await addFixtureOwner();
	await runEnded("run_a_old", INTERNAL_A, OLD_SUCCESS, "succeeded");
	await runEnded("run_b_failed", INTERNAL_B, "2026-03-01T11:45:30.000Z", "failed");
	for (const path of [`/v1/streams?${OWNER_SCOPE}`, `/v1/streams/top_artists?${OWNER_SCOPE}`]) {
		const reply = await fx.owner(path);
		assert.equal(reply.status, 200, reply.text);
		const holder = path.startsWith("/v1/streams/top_artists")
			? reply.body
			: rowsOf(reply).find((row) => row.name === "top_artists") as Record<string, unknown>;
		const seen = byHandle(entriesOf(holder));
		assert.deepEqual([...seen.keys()].sort(), [OWNER_A, OWNER_B, OWNER_C], path);
		assert.deepEqual(seen.get(OWNER_A), { instance_id: OWNER_A, last_failure_at: null, last_success_at: OLD_SUCCESS });
		assert.deepEqual(seen.get(OWNER_B), {
			instance_id: OWNER_B,
			last_failure_at: "2026-03-01T11:45:30.000Z",
			last_success_at: null,
		});
	}
});

test("every client entry is cut to the granularity the metadata declares", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	const declared = (await fx.request("/.well-known/oauth-protected-resource")).body.pdpp_freshness_granularity_seconds;
	assert.ok(Number.isInteger(declared) && (declared as number) >= 3600, String(declared));
	const granularityMs = (declared as number) * 1000;
	// Not on a boundary of any granularity the server could declare, and long closed.
	await runEnded("run_a_old", INTERNAL_A, "2026-03-01T10:17:43.123Z", "succeeded");
	await runEnded("run_b_old", INTERNAL_B, "2026-03-02T23:59:59.999Z", "succeeded");
	const lists = rowsOf(await fx.client("/v1/streams"));
	const detail = (await fx.client("/v1/streams/top_artists")).body;
	const live = [...lists.flatMap(entriesOf), ...entriesOf(detail)];
	const shown = live.map((entry) => entry.last_success_at).filter((value): value is string => typeof value === "string");
	assert.equal(shown.length > 0, true, "the fixture must produce live success times");
	for (const value of shown) {
		assert.equal(Date.parse(value) % granularityMs, 0, `${value} is not a multiple of the declared ${String(declared)} s`);
	}
});

test("a success that ended exactly on the hour boundary is in the open hour and is not shown", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	const openStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
	await runEnded("run_a_old", INTERNAL_A, OLD_SUCCESS, "succeeded");
	await runEnded("run_a_edge", INTERNAL_A, new Date(openStart).toISOString(), "succeeded");
	await runEnded("run_b_edge", INTERNAL_B, new Date(openStart - 1).toISOString(), "succeeded");
	const seen = byHandle(entriesOf((await fx.client("/v1/streams/top_artists")).body));
	assert.equal(seen.get(CLIENT_A)?.last_success_at, OLD_SUCCESS_SHOWN, "a success at exactly the open hour's start is not yet shown");
	assert.equal(
		seen.get(CLIENT_B)?.last_success_at,
		new Date(openStart - 3_600_000).toISOString(),
		"a success one millisecond before the boundary is shown as the hour it ended in",
	);
});

test("more than one page of successes in the open hour does not hide an older closed-hour success", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	await runEnded("run_a_old", INTERNAL_A, OLD_SUCCESS, "succeeded");
	const openStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
	for (let i = 0; i < 55; i += 1) {
		await runEnded(`run_a_open_${i}`, INTERNAL_A, new Date(openStart + i).toISOString(), "succeeded");
	}
	const seen = byHandle(entriesOf((await fx.client("/v1/streams/top_artists")).body));
	assert.equal(seen.get(CLIENT_A)?.last_success_at, OLD_SUCCESS_SHOWN);
});

test("an owner list narrowed by a connection selector still lists every instance of the stream, collected or not", async (t) => {
	const fx = await makeFixture(t);
	nameDisconnected(fx);
	await addFixtureOwner();
	await runEnded("run_a_ok", INTERNAL_A, OLD_SUCCESS, "succeeded");
	// INTERNAL_B has no run at all: an authorized instance with no evidence, and no row in the narrowed page.
	const narrowed = await fx.owner(`/v1/streams?${OWNER_SCOPE}&connection_id=${INTERNAL_A}`);
	const rows = rowsOf(narrowed).filter((row) => row.name === "top_artists");
	assert.equal(rows.length, 1, "the selector narrows the page to one instance");
	const seen = byHandle(entriesOf(rows[0] as Record<string, unknown>));
	assert.deepEqual([...seen.keys()].sort(), [OWNER_A, OWNER_B, OWNER_C]);
	assert.deepEqual(seen.get(OWNER_B), { instance_id: OWNER_B, last_failure_at: null, last_success_at: null });
	assert.equal(seen.get(OWNER_A)?.last_success_at, OLD_SUCCESS);
});

test("discovery ranks recent owned runs alongside visible events with missing connections", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	const otherOwner = "pairwise_detail_other_owner";
	await createPeopleStore().createPerson({
		isAdmin: false, name: "Other owner", signInName: "other-owner", subjectId: otherOwner, verifier: null,
	});
	const deletedConnection = "fixture-deleted-connection";
	const tie = "2026-03-12T10:17:00.000Z";
	const runs: { id: string; at: string; instance?: string; subject?: string }[] = [
		{ id: "unbound", at: "2026-03-15T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "deleted", instance: deletedConnection, at: "2026-03-14T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "deleted-foreign", instance: deletedConnection, at: "2026-03-19T10:17:00.000Z", subject: otherOwner },
		{ id: "foreign", instance: INTERNAL_FOREIGN, at: "2026-03-18T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "ownerless", at: "2026-03-17T10:17:00.000Z" },
		{ id: "shared", instance: INTERNAL_A, at: "2026-03-13T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "shared", instance: INTERNAL_B, at: "2026-03-11T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "tie-a", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-b", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-c", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-d", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-z", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-0-unbound", at: tie, subject: OWNER_SUBJECT },
	];
	// The visible event on the deleted connection is behind a full page of denied history.
	for (let i = 0; i < 130; i += 1) {
		runs.push({
			id: `denied-${i}`,
			instance: deletedConnection,
			at: new Date(Date.parse("2026-03-19T10:18:00.000Z") + i).toISOString(),
			subject: otherOwner,
		});
	}
	for (const { id, at, instance, subject } of runs) {
		// biome-ignore lint/performance/noAwaitInLoops: write the fixture events in a deterministic order.
		await emitSpineEvent({
			data: instance ? { connector_instance_id: instance } : {},
			event_type: "run.completed",
			object_id: id,
			object_type: "run",
			occurred_at: at,
			run_id: id,
			source_id: CONNECTOR_ID,
			source_kind: "connector",
			status: "succeeded",
			subject_id: subject ?? null,
		});
	}

	const person = personScopeFromBearer({ subject_id: OWNER_SUBJECT });
	const sourceRuns = await listRunSummariesByConnectorIds([CONNECTOR_ID], person, null, { schemaFreshness: true });
	assert.deepEqual(sourceRuns.get(CONNECTOR_ID)?.map(({ run_id, event_count }) => [run_id, event_count]), [
		["unbound", 1], ["deleted", 1], ["shared", 2], [fx.backend === "postgres" ? "tie-0-unbound" : "tie-z", 1],
	]);

	const page = await withDiscoveryReadConcurrency(() => listSpineCorrelations("run", {
		connectorInstanceId: deletedConnection, discoveryPerson: person, limit: 1,
		sourceId: CONNECTOR_ID, sourceKind: "connector", subjectId: person.personId,
	}));
	assert.equal(page.hasMore, false);
	assert.deepEqual(page.summaries.map(({ run_id }) => run_id), ["deleted"]);
});

test("an owner failure time is the newest run that ended without success: failed, cancelled or abandoned", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	await runEnded("run_a_failed", INTERNAL_A, "2026-03-01T08:00:00.000Z", "failed");
	await runEnded("run_a_cancelled", INTERNAL_A, "2026-03-01T09:00:00.000Z", "cancelled");
	await runEnded("run_b_failed", INTERNAL_B, "2026-03-01T08:00:00.000Z", "failed");
	await runEnded("run_b_abandoned", INTERNAL_B, "2026-03-01T07:00:00.000Z", "abandoned");
	const seen = byHandle(entriesOf((await fx.owner(`/v1/streams/top_artists?${OWNER_SCOPE}`)).body));
	assert.equal(seen.get(OWNER_A)?.last_failure_at, "2026-03-01T09:00:00.000Z");
	assert.equal(seen.get(OWNER_B)?.last_failure_at, "2026-03-01T08:00:00.000Z");
});

test("a client token that carries no instance handles gets no freshness array, and nothing of a stored id", () => {
	const token = {
		grant: { source: { id: "https://sources.example/none", kind: "connector" }, streams: [{ name: "top_artists" }] },
		pdpp_instance_bindings: [],
	} as unknown as Parameters<typeof clientReadScope>[0];
	const scope = clientReadScope(token);
	const stored = [{ instance_id: INTERNAL_A, last_success_at: OLD_SUCCESS }];
	const summary = projectClientStreamSummary({ freshness: stored, name: "top_artists" }, scope) as Record<string, unknown>;
	const metadata = projectClientStreamMetadata({ freshness: stored, name: "top_artists" }, scope) as Record<string, unknown>;
	for (const body of [summary, metadata]) {
		assert.equal(Object.hasOwn(body, "freshness"), false, JSON.stringify(body));
		assert.equal(JSON.stringify(body).includes(INTERNAL_A), false);
	}
});

test("a busy open hour past the page cap answers unknown, never a time that was not found", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	await runEnded("run_a_old", INTERNAL_A, OLD_SUCCESS, "succeeded");
	const openStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
	const runs = CLOSED_INTERVAL_MAX_PAGES * 50 + 5;
	for (let i = 0; i < runs; i += 1) {
		await runEnded(`run_a_cap_${i}`, INTERNAL_A, new Date(openStart + i).toISOString(), "succeeded");
	}
	const seen = byHandle(entriesOf((await fx.client("/v1/streams/top_artists")).body));
	assert.equal(seen.get(CLIENT_A)?.last_success_at, null, "the older success is beyond the cap: unknown");
	assert.deepEqual([...seen.keys()].sort(), [CLIENT_A, CLIENT_B], "the entry is still there");
});

test("a cursor that does not advance ends the read with unknown instead of looping", async () => {
	let calls = 0;
	const stuck = (async () => {
		calls += 1;
		return {
			hasMore: true,
			nextCursor: "same",
			summaries: [{ last_at: new Date().toISOString(), status: "succeeded" }],
		};
	}) as unknown as Parameters<typeof getLatestConnectorRunSummaryBefore>[6];
	const person = { personId: OWNER_SUBJECT } as Parameters<typeof getLatestConnectorRunSummaryBefore>[1];
	const found = await getLatestConnectorRunSummaryBefore(CONNECTOR_ID, person, "succeeded", INTERNAL_A, Date.now() - 3_600_000, { name: "top_artists" }, stuck);
	assert.equal(found, null);
	assert.equal(calls, 2, "the first page, then the page whose cursor repeated: no third read");
});

const LATER = "2026-03-01T12:20:00.000Z";
const LATER_SHOWN = "2026-03-01T12:00:00.000Z";

for (const [what, shape, app, owner] of [
	["a later collection of another stream changes nothing", { streams: [{ name: "saved_tracks" }] }, OLD_SUCCESS_SHOWN, OLD_SUCCESS],
	["a later collection of this stream counts", { streams: [{ name: "top_artists" }] }, LATER_SHOWN, LATER],
	["a later run that only filled gaps in another stream changes nothing", { filled: ["saved_tracks"] }, OLD_SUCCESS_SHOWN, OLD_SUCCESS],
	["a later run that filled gaps in this stream counts", { filled: ["top_artists"] }, LATER_SHOWN, LATER],
	["a later run that looked for gaps and filled none changes nothing", { filled: [] }, OLD_SUCCESS_SHOWN, OLD_SUCCESS],
	["a later run that does not say which streams it had leaves the time unknown", { streams: null }, null, null],
] as const satisfies readonly (readonly [string, RunShape, string | null, string | null])[]) {
	test(`${what}, for an app and for the owner`, async (t) => {
		const fx = await makeFixture(t);
		await addFixtureOwner();
		await runEnded("run_whole", INTERNAL_A, OLD_SUCCESS, "succeeded");
		await runEnded("run_later", INTERNAL_A, LATER, "succeeded", shape);
		const seen = byHandle(entriesOf((await fx.client("/v1/streams/top_artists")).body));
		assert.equal(seen.get(CLIENT_A)?.last_success_at, app);
		const own = byHandle(entriesOf((await fx.owner(`/v1/streams/top_artists?${OWNER_SCOPE}`)).body));
		assert.equal(own.get(OWNER_A)?.last_success_at, owner);
	});
}

test("the owner's failure time follows the stream too", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	await runEnded("run_failed", INTERNAL_A, OLD_SUCCESS, "failed");
	await runEnded("run_failed_other", INTERNAL_A, LATER, "failed", { streams: [{ name: "saved_tracks" }] });
	const own = byHandle(entriesOf((await fx.owner(`/v1/streams/top_artists?${OWNER_SCOPE}`)).body));
	assert.equal(own.get(OWNER_A)?.last_failure_at, OLD_SUCCESS);
});

for (const [newer, older] of [
	["cancelled", "failed"],
	["failed", "abandoned"],
	["abandoned", "cancelled"],
] as const) {
	test(`a newest ${newer} run that does not say which streams it had leaves the failure time unknown, not the time of an older ${older} one`, async (t) => {
		const fx = await makeFixture(t);
		await addFixtureOwner();
		await runEnded("run_older", INTERNAL_A, OLD_SUCCESS, older);
		await runEnded("run_newer", INTERNAL_A, LATER, newer, { streams: null });
		const own = byHandle(entriesOf((await fx.owner(`/v1/streams/top_artists?${OWNER_SCOPE}`)).body));
		assert.equal(own.get(OWNER_A)?.last_failure_at, null);
	});
}

test("a run counts for a reader only when its records and time window meet the reader's", () => {
	const run = (scope: Record<string, unknown>) => ({ run_scope: [{ name: "s", ...scope }] });
	const cases: readonly (readonly [Record<string, unknown>, Record<string, unknown>, boolean])[] = [
		[{}, { resources: ["r1"], since: "2026-01-01" }, true],
		[{ resources: ["r2"] }, { resources: ["r1"] }, false],
		[{ resources: ["r1", "r2"] }, { resources: ["r1"] }, true],
		[{ resources: ["r2"] }, { resources: null }, true],
		[{ since: "2026-02-01" }, { until: "2026-02-01" }, false],
		[{ since: "2026-02-01" }, { until: "2026-02-02" }, true],
		[{ until: "2026-02-01T00:00:00Z" }, { since: "2026-02-01T00:00:00Z" }, false],
		[{ since: "2026-02-01" }, { since: null, until: null }, true],
	];
	for (const [scope, read, expected] of cases) {
		assert.equal(runCouldTouch(run(scope), { name: "s", ...read }), expected, JSON.stringify([scope, read]));
	}
	assert.equal(runCouldTouch(run({}), { name: "other" }), false);
	assert.equal(runCouldTouch({}, { name: "s" }), undefined);
});
