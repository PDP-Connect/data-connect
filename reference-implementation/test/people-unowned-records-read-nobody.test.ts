// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * On a server with people, a record that belongs to no one is returned to no one: not to the administrator, not to
 * an invited person, not to an app, not to a token. "Belongs to no one" is either of two cases:
 *
 *   gone    its data source row is gone (records keep the connection id; there is no foreign key)
 *   nobody  its data source is under an owner id that names no person (an owner id from before sign-in)
 *
 * The world has two people: A, the administrator, and B, invited. Each has a connection, an app approved for it and
 * a script token. A marker record is written into A's connection and into B's, and each owner finds it (the
 * control). Then A's connection row is removed and B's is moved to an owner id that names no person. Every reader
 * then reads every path that returns record content, and no answer may hold either marker. The paths: the Explore
 * pages and the records timeline (by session), the record list and search (by script token and by app), and the
 * assistant (MCP) by app. The server has no record export.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { rpc } from "./helpers/people/mcp-calls.ts";
import { type PeopleWorld, type PersonId, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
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

async function ingestMarker(person: PersonId, marker: string, secret: string): Promise<void> {
	const p = world.people[person];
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
function reads(person: PersonId): Read[] {
	const p = world.people[person];
	const session = { Cookie: p.sessionCookie };
	const owner = { Authorization: `Bearer ${p.ownerToken}` };
	const app = { Authorization: `Bearer ${p.app.accessToken}` };
	const who = `${person}${p.admin ? " (administrator)" : ""}`;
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
				text: async () => (await rpc(world, p.app.accessToken, "tools/call", { arguments: { q: marker }, name: "search" })).text,
			},
		);
	}
	for (const holder of Object.values(HOLDER)) {
		const connectorId = world.people[holder].connectorId;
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
			(await rpc(world, p.app.accessToken, "tools/call", { arguments: { stream: "messages" }, name: "query_records" })).text,
	});
	return reads;
}

before(async () => {
	world = await startPeopleWorld();
	for (const [kind, person] of Object.entries(HOLDER) as [keyof typeof MARK, PersonId][]) {
		await ingestMarker(person, MARK[kind], SECRET[kind]);
	}
});

after(async () => {
	await world.close();
});

test("a record that belongs to no one is returned to no one: administrator, invited person, app or token", async () => {
	// Control: while the connections are their owners', each owner's own reads find their marker, so an answer
	// without it later is not an answer that could never have held it.
	for (const [kind, person] of Object.entries(HOLDER) as [keyof typeof MARK, PersonId][]) {
		const found = [];
		for (const read of reads(person)) {
			if ((await read.text()).includes(SECRET[kind])) found.push(read.name);
		}
		for (const path of ["session: Explore records", "script token: search", "app: search", "assistant: search", "app: messages"]) {
			assert.ok(
				found.some((name) => name.includes(path)),
				`control: ${person} finds their ${kind} marker through "${path}" (found through: ${found.join("; ") || "nothing"})`,
			);
		}
	}

	const gone = world.people[HOLDER.gone].connectionId;
	const nobody = world.people[HOLDER.nobody].connectionId;
	await change(`DELETE FROM connector_instances WHERE connector_instance_id = '${gone}'`);
	await change(`UPDATE connector_instances SET owner_subject_id = 'owner_before_sign_in' WHERE connector_instance_id = '${nobody}'`);

	const leaks: string[] = [];
	for (const person of ["A", "B"] as const) {
		for (const read of reads(person)) {
			const text = await read.text();
			for (const [kind, secret] of Object.entries(SECRET)) {
				if (text.includes(secret)) leaks.push(`${read.name} returned the ${kind} record`);
			}
		}
	}
	assert.deepEqual(leaks, []);
});
