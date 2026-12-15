// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { emitSpineEvent } from "../lib/spine.ts";
import {
	CLIENT_A,
	CLIENT_B,
	CONNECTOR_ID,
	INTERNAL_A,
	INTERNAL_B,
	INTERNAL_C,
	INTERNAL_FOREIGN,
	makeFixture,
	OWNER_SUBJECT,
	type Reply,
} from "./helpers/pairwise-rs-read-fixture.ts";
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

async function runEnded(id: string, instance: string, at: string, status: "succeeded" | "failed") {
	await emitSpineEvent({
		data: { connector_instance_id: instance },
		event_type: status === "succeeded" ? "run.completed" : "run.failed",
		object_id: id,
		object_type: "run",
		occurred_at: at,
		run_id: id,
		source_id: CONNECTOR_ID,
		source_kind: "connector",
		status,
		subject_id: OWNER_SUBJECT,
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
	const top = rowsOf(reply).find((row) => row.name === "top_artists" && row.instance_id === CLIENT_A) as Record<string, unknown>;
	const seen = byHandle(entriesOf(top));
	// The success of the hour still open is not shown; the older one, in an interval that has ended, is, cut to its hour.
	assert.equal(seen.get(CLIENT_A)?.last_success_at, OLD_SUCCESS_SHOWN);
	assert.equal(seen.get(CLIENT_B)?.last_success_at, null, "a failure is a success of nobody; a sibling's run is not B's");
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

test("the owner gets an array too: stored instance ids, exact times, and a failure time", async (t) => {
	const fx = await makeFixture(t);
	await addFixtureOwner();
	await runEnded("run_a_old", INTERNAL_A, OLD_SUCCESS, "succeeded");
	await runEnded("run_b_failed", INTERNAL_B, "2026-03-01T11:45:30.000Z", "failed");
	for (const path of [`/v1/streams?${OWNER_SCOPE}`, `/v1/streams/top_artists?${OWNER_SCOPE}`]) {
		const reply = await fx.owner(path);
		assert.equal(reply.status, 200, reply.text);
		const holder = path.startsWith("/v1/streams/top_artists")
			? reply.body
			: rowsOf(reply).find((row) => row.name === "top_artists" && row.connection_id === INTERNAL_A) as Record<string, unknown>;
		const seen = byHandle(entriesOf(holder));
		assert.deepEqual([...seen.keys()].sort(), [INTERNAL_A, INTERNAL_B], path);
		assert.deepEqual(seen.get(INTERNAL_A), { instance_id: INTERNAL_A, last_failure_at: null, last_success_at: OLD_SUCCESS });
		assert.deepEqual(seen.get(INTERNAL_B), {
			instance_id: INTERNAL_B,
			last_failure_at: "2026-03-01T11:45:30.000Z",
			last_success_at: null,
		});
	}
});

test("the protected resource metadata declares the granularity the entries are cut to", async (t) => {
	const fx = await makeFixture(t);
	const reply = await fx.request("/.well-known/oauth-protected-resource");
	assert.equal(reply.status, 200, reply.text);
	const granularity = reply.body.pdpp_freshness_granularity_seconds;
	assert.ok(Number.isInteger(granularity) && (granularity as number) >= 3600, String(granularity));
	assert.equal(Date.parse(OLD_SUCCESS_SHOWN) % ((granularity as number) * 1000), 0);
});
