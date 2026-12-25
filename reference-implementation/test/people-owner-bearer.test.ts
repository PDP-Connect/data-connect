// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /oauth/owner_bearer`, the console's one-step sign-in, on an install
 * with two people. The bearer a person receives is theirs: it reads their own
 * connection and gets nothing for the other person's. The person comes from the
 * session; a request cannot name one.
 * SQLite, and PostgreSQL when PDPP_TEST_POSTGRES_URL names a dedicated server.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
	world = await startPeopleWorld();
});

after(async () => {
	await world.close();
});

async function mint(sessionCookie: string, body: Record<string, unknown>): Promise<Response> {
	return await fetch(`${world.asUrl}/oauth/owner_bearer`, {
		body: JSON.stringify(body),
		headers: { "Content-Type": "application/json", Cookie: sessionCookie },
		method: "POST",
	});
}

const diagnostics = (token: string, id: string) =>
	fetch(`${world.rsUrl}/v1/owner/connections/${encodeURIComponent(id)}/diagnostics`, {
		headers: { authorization: `Bearer ${token}` },
	}).then((response) => response.status);

test("each person's console bearer reads that person's own connection and not the other's", async () => {
	const { A, B } = world.people;
	const tokens = new Map<string, string>();
	for (const person of [A, B]) {
		const response = await mint(person.sessionCookie, { client_id: "dataconnect-console" });
		assert.equal(response.status, 200, await response.clone().text());
		const issued = (await response.json()) as { access_token?: unknown };
		assert.equal(typeof issued.access_token, "string");
		tokens.set(person.id, issued.access_token as string);
	}
	assert.notEqual(tokens.get(A.id), tokens.get(B.id), "two people never share one bearer");
	assert.equal(await diagnostics(tokens.get(A.id) as string, A.connectionId), 200);
	assert.equal(await diagnostics(tokens.get(B.id) as string, B.connectionId), 200);
	assert.notEqual(await diagnostics(tokens.get(B.id) as string, A.connectionId), 200, "B's bearer does not read A's connection");
	assert.notEqual(await diagnostics(tokens.get(A.id) as string, B.connectionId), 200, "A's bearer does not read B's connection");

	for (const [person, other] of [[A, B], [B, A]] as const) {
		const token = tokens.get(person.id);
		const browse = (connectionId: string) => fetch(
			`${world.rsUrl}/v1/streams/messages/records?connection_id=${encodeURIComponent(connectionId)}`,
			{ headers: { Authorization: `Bearer ${token}`, "x-dc-browse-text": "1", "x-dc-browse-placement": "1" } },
		);
		const own = await browse(person.connectionId);
		assert.equal(own.status, 200);
		const result = (await own.json()) as { data: { id: string; placement?: { at: string } }[] };
		assert.ok(result.data.some(({ id, placement }) => id === person.recordKey && placement?.at));
		assert.deepEqual(result.data.map(({ id }) => id), [person.recordKey], "the placed-time list holds only this person's records");
		assert.equal((await browse(other.connectionId)).status, 404);

		const timeline = await fetch(
			`${world.asUrl}/_ref/explore/records?stream=messages&connection_id=${encodeURIComponent(other.connectionId)}`,
			{ headers: { Cookie: person.sessionCookie, "x-dc-browse-text": "1" } },
		);
		assert.equal(timeline.status, 200);
		const timelineRows = (await timeline.json()) as { data: unknown[] };
		assert.deepEqual(timelineRows.data, []);
	}
});

test("only the console can ask for stream metadata without its freshness, and it loses nothing else", async () => {
	const { A } = world.people;
	const minted = await mint(A.sessionCookie, { client_id: "dataconnect-console" });
	const { access_token: consoleToken } = (await minted.json()) as { access_token: string };
	const metadata = async (token: string, headers: Record<string, string> = {}) => {
		const query = new URLSearchParams({ connection_id: A.connectionId, connector_id: A.connectorId });
		const response = await fetch(`${world.rsUrl}/v1/streams/messages?${query}`, { headers: { Authorization: `Bearer ${token}`, ...headers } });
		assert.equal(response.status, 200, await response.clone().text());
		return (await response.json()) as Record<string, unknown>;
	};
	const skip = { "x-dc-skip-freshness": "1" };
	const { freshness, ...rest } = await metadata(consoleToken);
	assert.ok(Array.isArray(freshness) && freshness.length > 0, "the default answer has the array");
	const without = await metadata(consoleToken, skip);
	assert.ok(!("freshness" in without), "the console asked for none");
	assert.deepEqual(Object.keys(without).sort(), Object.keys(rest).sort());
	assert.deepEqual(without.field_capabilities, rest.field_capabilities);
	assert.deepEqual((await metadata(A.ownerToken, skip)).freshness, freshness, "the header does nothing for another client");
});

test("a request cannot name the person the bearer is for", async () => {
	const { A, B } = world.people;
	const response = await mint(B.sessionCookie, { client_id: "dataconnect-console", subject_id: A.subject });
	assert.equal(response.status, 400);
});
