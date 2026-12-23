// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The marker records and every read of record content, shared by the tests of records that belong to no one. */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { instanceHandle } from "../instance-handle.ts";
import { getDb } from "../../../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../../../server/postgres-storage.ts";
import { rpc } from "./mcp-calls.ts";
import type { PeopleWorld, PersonId, SoloOwnerWorld } from "./world.ts";

/** The word each search asks for. A server may repeat the question in its answer, so a leak is judged by SECRET. */
export const MARK = {
	gone: `zqgone${randomBytes(4).toString("hex")}`,
	nobody: `zqnobody${randomBytes(4).toString("hex")}`,
} as const;
/** A second word in each marker record, never sent in any request: an answer that holds it returned the record. */
export const SECRET = {
	gone: `zqsecretgone${randomBytes(4).toString("hex")}`,
	nobody: `zqsecretnobody${randomBytes(4).toString("hex")}`,
} as const;
/** Whose connection holds which marker before it stops belonging to anyone. */
export const HOLDER: Record<keyof typeof MARK, PersonId> = { gone: "A", nobody: "B" };

/**
 * Every kind of read, each of which must find its owner's marker while the connection is still theirs (the positive
 * control): a reader that never finds anything cannot show, later, that a record was withheld.
 */
export const OWNER_PATHS = [
	"session: Explore records",
	"session: records timeline",
	"script token: search",
	"script token: messages",
	"app: search",
	"assistant: search",
	"app: messages",
	"assistant: messages",
];

/** Change the database as a removed data source or an old owner id left it: past the routes, which never do this. */
export async function change(sql: string): Promise<void> {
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

/**
 * What one read came to: whether the reader answered as it does when it works, and the whole answer. Working means a
 * success, or a typed refusal: the person has no connection the reader may read (`connection_not_found`), or the
 * connection an app's permission names was deleted (`grant_invalid`):
 * that is the server's answer, not a failure. Anything else (a 5xx, a 401 or 403, a reply that is not JSON-RPC) is a
 * reader that failed, and its silence proves nothing.
 */
interface Answer {
	readonly ok: boolean;
	readonly text: string;
}

interface Read {
	readonly name: string;
	readonly text: () => Promise<Answer>;
}

const NO_CONNECTION = /"connection_not_found"|\\"connection_not_found\\"/;
const CONNECTION_GONE = /\\?"grant_invalid\\?"[\s\S]*Grant is malformed or no longer valid/;

async function get(url: string, headers: Record<string, string>): Promise<Answer> {
	const response = await fetch(url, { headers, redirect: "manual" });
	const text = `${response.status} ${await response.text()}`;
	return { ok: response.ok || (response.status === 404 && NO_CONNECTION.test(text)) || (response.status === 403 && CONNECTION_GONE.test(text)), text };
}

async function tool(world: PeopleWorld | SoloOwnerWorld, token: string, name: string, args: Record<string, unknown>): Promise<Answer> {
	const answer = await rpc(world as PeopleWorld, token, "tools/call", { arguments: args, name });
	return { ok: answer.outcome === "success" || (answer.outcome === "refused" && (NO_CONNECTION.test(answer.text) || CONNECTION_GONE.test(answer.text))), text: answer.text };
}

/** The reads of one world: whose connection is whose, a marker write, and every read that returned a secret. */
export function worldReads(world: PeopleWorld | SoloOwnerWorld) {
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
				{ name: `${who} app, assistant: search ${marker}`, text: () => tool(world, p.app.accessToken, "search", { q: marker }) },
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
		reads.push({ name: `${who} app, assistant: messages`, text: () => tool(world, p.app.accessToken, "query_records", { stream: "messages" }) });
		return reads;
	}

	/**
	 * Every read of `id` that returned one of the `secrets`, by name. Each read must first answer as it does when it
	 * works (a 2xx, or a tool call that succeeds): a reader that fails returns no secret, and that proves nothing.
	 */
	async function found(id: PersonId, secrets: readonly string[], holders?: readonly PersonId[]): Promise<string[]> {
		const names: string[] = [];
		const failed: string[] = [];
		for (const read of reads(id, holders)) {
			const { ok, text } = await read.text();
			if (!ok) failed.push(`${read.name}: ${text.slice(0, 200)}`);
			if (secrets.some((secret) => text.includes(secret))) names.push(read.name);
		}
		assert.deepEqual(failed, [], "every read answered; a failed read cannot show that a record was withheld");
		return names;
	}

	/** The handle `id`'s app reads one of its connections by (read from the token's own instance bindings). */
	function handleOf(id: PersonId, connectionId: string): Promise<string> {
		return instanceHandle(world.asUrl, person(id).app.accessToken, connectionId);
	}

	/**
	 * The connections an app is offered for its streams by schema discovery (`GET /v1/schema`, granted_connections),
	 * as the app sees them: by handle. A stored id in an offer is returned too, so it can never pass as absent.
	 */
	async function offered(id: PersonId): Promise<string[]> {
		const response = await fetch(`${world.rsUrl}/v1/schema`, { headers: { Authorization: `Bearer ${person(id).app.accessToken}` } });
		const text = await response.text();
		// An app whose only connection was deleted is told so, and is offered nothing.
		if (response.status === 403 && CONNECTION_GONE.test(text)) return [];
		assert.equal(response.status, 200, "schema discovery answers");
		const body = JSON.parse(text) as { connectors?: { streams?: { granted_connections?: { connection_id?: string; instance_id?: string }[] }[] }[] };
		const ids = (body.connectors ?? []).flatMap((connector) =>
			(connector.streams ?? []).flatMap((stream) => (stream.granted_connections ?? []).flatMap((connection) => [connection.instance_id, connection.connection_id].filter((value): value is string => typeof value === "string"))),
		);
		return [...new Set(ids)].sort();
	}

	return { found, handleOf, ingestMarker, offered, person };
}
