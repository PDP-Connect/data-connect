// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * On a server that has had people, a record that belongs to no one is returned to no one: not to the administrator,
 * not to an invited person, not to an app, not to a token. "Belongs to no one" is either of two cases:
 *
 *   gone    its data source row is gone (records keep the connection id; there is no foreign key)
 *   nobody  its data source is under an owner id that names no person (an owner id from before sign-in)
 *
 * The world has two people: A, the administrator, and B, invited. Each has a connection, an app approved for it and
 * a script token. A marker record is written into A's connection and into B's, and each owner finds it (the
 * control). Then A's connection row is removed and B's is moved to an owner id that names no person. Every reader
 * then reads every path that returns record content, and no answer may hold either marker. The paths: the Explore
 * pages and the records timeline (by session), the record list and search (by script token and by app), and the
 * assistant (MCP) by app. The server has no record export. A person who is removed keeps their people row, so the
 * server still has had people after it: nothing comes back.
 *
 * On a server that has only ever had one person, records whose data source is gone are still that person's: their
 * Explore pages, their script token, their app and the assistant read them as the day before.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { rpc } from "./helpers/people/mcp-calls.ts";
import { type PeopleWorld, type PersonId, type SoloOwnerWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld | SoloOwnerWorld;
/** The word each search asks for. A server may repeat the question in its answer, so a leak is judged by SECRET. */
const MARK = {
	gone: `zqgone${randomBytes(4).toString("hex")}`,
	nobody: `zqnobody${randomBytes(4).toString("hex")}`,
} as const;
/** A second word in each marker record, never sent in any request: an answer that holds it returned the record. */
const SECRET = {
	gone: `zqsecretgone${randomBytes(4).toString("hex")}`,
	nobody: `zqsecretnobody${randomBytes(4).toString("hex")}`,
} as const;
/** Whose connection holds which marker before it stops belonging to anyone. */
const HOLDER: Record<keyof typeof MARK, PersonId> = { gone: "A", nobody: "B" };

function person(id: PersonId) {
	const p = (world.people as Partial<Record<PersonId, PeopleWorld["people"]["A"]>>)[id];
	assert.ok(p, `the world has ${id}`);
	return p;
}

async function ingestMarker(id: PersonId, marker: string, secret: string): Promise<void> {
	const p = person(id);
	const query = new URLSearchParams({ connector_id: p.connectorId, connector_instance_id: p.connectionId });
	const response = await fetch(`${world.rsUrl}/v1/ingest/messages?${query}`, {
		body: `${JSON.stringify({
			data: { id: `msg_${marker}`, received_at: "2026-04-02T00:00:00Z", subject: `${marker} ${secret}`, thread_id: `t_${marker}` },
			emitted_at: "2026-04-02T00:00:00Z",
			key: `msg_${marker}`,
		})}\n`,
		headers: { Authorization: `Bearer ${p.ownerToken}`, "Content-Type": "application/x-ndjson" },
		method: "POST",
	});
	assert.equal(response.status, 200, await response.text());
}

/** Change the database as a removed data source or an old owner id left it: past the routes, which never do this. */
async function change(sql: string): Promise<void> {
	if (isPostgresStorageBackend()) {
		await postgresQuery(`SET session_replication_role = replica; ${sql}; SET session_replication_role = origin`);
		return;
	}
	const db = getDb();
	db.pragma("foreign_keys = OFF");
	try {
		db.exec(sql);
	} finally {
		db.pragma("foreign_keys = ON");
	}
}

interface Read {
	readonly name: string;
	readonly text: () => Promise<string>;
}

async function get(url: string, headers: Record<string, string>): Promise<string> {
	const response = await fetch(url, { headers, redirect: "manual" });
	return `${response.status} ${await response.text()}`;
}

/** Every read of record content each reader has, by the credential it uses. */
function reads(id: PersonId, holders: readonly PersonId[] = Object.values(HOLDER)): Read[] {
	const p = person(id);
	const session = { Cookie: p.sessionCookie };
	const owner = { Authorization: `Bearer ${p.ownerToken}` };
	const app = { Authorization: `Bearer ${p.app.accessToken}` };
	const who = `${id}${p.admin ? " (administrator)" : ""}`;
	const reads: Read[] = [
		{ name: `${who} session: Explore records`, text: () => get(`${world.asUrl}/_ref/explore/records?limit=200`, session) },
		{ name: `${who} session: records timeline`, text: () => get(`${world.asUrl}/_ref/records/timeline?limit=200`, session) },
	];
	for (const marker of Object.values(MARK)) {
		reads.push(
			{ name: `${who} script token: search ${marker}`, text: () => get(`${world.rsUrl}/v1/search?q=${marker}`, owner) },
			{ name: `${who} app: search ${marker}`, text: () => get(`${world.rsUrl}/v1/search?q=${marker}`, app) },
			{
				name: `${who} app, assistant: search ${marker}`,
				text: async () => (await rpc(world as PeopleWorld, p.app.accessToken, "tools/call", { arguments: { q: marker }, name: "search" })).text,
			},
		);
	}
	for (const holder of holders) {
		const connectorId = person(holder).connectorId;
		reads.push(
			{
				name: `${who} script token: messages of ${connectorId}`,
				text: () => get(`${world.rsUrl}/v1/streams/messages/records?connector_id=${connectorId}&limit=200`, owner),
			},
		);
	}
	reads.push({ name: `${who} app: messages`, text: () => get(`${world.rsUrl}/v1/streams/messages/records?limit=200`, app) });
	reads.push({
		name: `${who} app, assistant: messages`,
		text: async () =>
			(await rpc(world as PeopleWorld, p.app.accessToken, "tools/call", { arguments: { stream: "messages" }, name: "query_records" })).text,
	});
	return reads;
}

/** Every read of `id` that returned one of the `secrets`, by name. */
async function found(id: PersonId, secrets: readonly string[], holders?: readonly PersonId[]): Promise<string[]> {
	const names: string[] = [];
	for (const read of reads(id, holders)) {
		const text = await read.text();
		if (secrets.some((secret) => text.includes(secret))) names.push(read.name);
	}
	return names;
}

const OWNER_PATHS = ["session: Explore records", "script token: search", "app: search", "assistant: search", "app: messages"];

describe("a server that has had people", () => {
	before(async () => {
		world = await startPeopleWorld();
		for (const [kind, holder] of Object.entries(HOLDER) as [keyof typeof MARK, PersonId][]) {
			await ingestMarker(holder, MARK[kind], SECRET[kind]);
		}
	});

	after(async () => {
		await world.close();
	});

	test("a record that belongs to no one is returned to no one: administrator, invited person, app or token", async () => {
		// Control: while the connections are their owners', each owner's own reads find their marker, so an answer
		// without it later is not an answer that could never have held it.
		for (const [kind, holder] of Object.entries(HOLDER) as [keyof typeof MARK, PersonId][]) {
			const names = await found(holder, [SECRET[kind]]);
			for (const path of OWNER_PATHS) {
				assert.ok(
					names.some((name) => name.includes(path)),
					`control: ${holder} finds their ${kind} marker through "${path}" (found through: ${names.join("; ") || "nothing"})`,
				);
			}
		}

		const gone = person(HOLDER.gone).connectionId;
		const nobody = person(HOLDER.nobody).connectionId;
		await change(`DELETE FROM connector_instances WHERE connector_instance_id = '${gone}'`);
		await change(`UPDATE connector_instances SET owner_subject_id = 'owner_before_sign_in' WHERE connector_instance_id = '${nobody}'`);

		const leaks: string[] = [];
		for (const id of ["A", "B"] as const) {
			for (const name of await found(id, Object.values(SECRET))) leaks.push(`${name} returned a record that belongs to no one`);
		}
		assert.deepEqual(leaks, []);
	});

	test("a removed person leaves the server one that has had people: still nothing comes back", async () => {
		await change(`UPDATE people SET removed_at = 1 WHERE subject_id = 'owner_b'`);
		assert.deepEqual(await found("A", Object.values(SECRET)), []);
	});
});

describe("a server that has only ever had one person", () => {
	before(async () => {
		world = await startPeopleWorld({ soloOwner: true });
		await ingestMarker("A", MARK.gone, SECRET.gone);
	});

	after(async () => {
		await world.close();
	});

	// The reads that found such records before people existed: Explore, and the app (its record list and search, and
	// the assistant). The script token and the records timeline already lost them when the data source row went
	// (they read through the connection row), before and after this change.
	const STILL_FOUND = [
		"A (administrator) session: Explore records",
		`A (administrator) app: search ${MARK.gone}`,
		`A (administrator) app, assistant: search ${MARK.gone}`,
		"A (administrator) app: messages",
		"A (administrator) app, assistant: messages",
	];

	test("records whose data source is gone are still theirs: Explore, the app and the assistant read them", async () => {
		const before = await found("A", [SECRET.gone], ["A"]);
		for (const path of OWNER_PATHS) {
			assert.ok(before.some((name) => name.includes(path)), `control: A finds the marker through "${path}" (found through: ${before.join("; ") || "nothing"})`);
		}
		await change(`DELETE FROM connector_instances WHERE connector_instance_id = '${person("A").connectionId}'`);
		const after = await found("A", [SECRET.gone], ["A"]);
		assert.deepEqual(STILL_FOUND.filter((name) => !after.includes(name)), [], `found through: ${after.join("; ") || "nothing"}`);
	});
});
