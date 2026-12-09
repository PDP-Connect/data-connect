// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A server that has only ever had its admin, holding things saved before their sign-in was set up: rows under an
 * owner id that names no person, and records whose data source row is gone (one of them soft-deleted). The check
 * gives the removed data source back on its own, as a recovered fragment; "Make them mine" takes what names no
 * person. Risk: either takes something a person owns, deletes or rewrites anything (records above all, a
 * soft-deleted one included), makes the removed data source sync again or look connected, counts on the panel
 * something the button does not move, or runs twice with a different result. Oracle: row counts, every
 * person-owned row's owner, and every record's content are unchanged; the fragment has exactly its shape and owner,
 * Sources lists it as archived, and a sync or resume of it is refused; a second check changes nothing; the check
 * passes after the press and a repeat is refused with nothing changed.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { claimUnassigned } from "../server/people-upgrade.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { OWNER_PASSWORD, type PeopleWorld, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

async function change(sql: string): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(sql);
	else getDb().exec(sql);
}

/** What a page sends to "Make them mine": the names the server last answered a check with. */
const checkedNames = (answer: { displayName: string; signInName: string }) => ({ name: answer.displayName, signInName: answer.signInName });

let solo: SoloOwnerWorld;
let cookie: string;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
});

after(async () => {
	await solo.close();
});

const OWNED_TABLES = [
	["connector_instances", "owner_subject_id", "connector_instance_id"],
	["grants", "subject_id", "grant_id"],
	["tokens", "subject_id", "token_id"],
	["cimd_client_documents", "owner_subject_id", "document_id"],
] as const;

async function snapshot() {
	const taken: Record<string, Record<string, string | null>> = {};
	const counts: Record<string, number> = {};
	for (const [table, column, key] of OWNED_TABLES) {
		const found = await rows<Record<string, string | null>>(`SELECT ${key} AS k, ${column} AS s FROM ${table}`);
		counts[table] = found.length;
		taken[table] = Object.fromEntries(found.map((row) => [String(row.k), row.s ?? null]));
	}
	return { counts, owners: taken };
}

async function post(path: string, body: unknown = {}, session = cookie) {
	const response = await fetch(`${solo.asUrl}${path}`, {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: session },
		method: "POST",
	});
	// The tests read fields off the answer by name; its shape is the route's.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	return { body: (await response.json().catch(() => null)) as any, status: response.status };
}

/** Every record's identity and content, as one digest: any record added, removed or rewritten changes it. */
async function recordsDigest() {
	const all = await rows<Record<string, unknown>>(
		"SELECT connector_instance_id, stream, record_key, record_json, version, deleted FROM records ORDER BY connector_instance_id, stream, record_key",
	);
	return { count: all.length, digest: createHash("sha256").update(JSON.stringify(all.map((row) => Object.values(row).map(String)))).digest("hex") };
}

test("the check gives a removed data source back as a fragment, and Make them mine takes only what names no person; nothing is deleted and no record changes", async () => {
	const A = solo.people.A;
	const first = await snapshot();
	assert.ok(Object.keys(first.owners.connector_instances ?? {}).length > 0, "set-up: the install has a source");
	const [grant] = await rows<{ client_id: string }>("SELECT client_id FROM grants LIMIT 1");
	assert.ok(grant, "set-up: the install has an app");
	const now = "2026-01-01T00:00:00Z";
	const insert = (id: string, owner: string) =>
		change(`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('${id}', '${owner}', '${now}', '${now}')`);
	// Saved before the admin's sign-in was set up: under an owner id no person here has.
	await insert("doc_before_1", "owner_before_sign_in");
	await insert("doc_before_2", "owner_before_sign_in");
	await insert("doc_admin", A.subject);
	await change(
		isPostgresStorageBackend()
			? `UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = jsonb_set(metadata_json::jsonb, '{issuer_subject_id}', '"owner_before_sign_in"') WHERE client_id = '${grant.client_id}'`
			: `UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = json_set(metadata_json, '$.issuer_subject_id', 'owner_before_sign_in') WHERE client_id = '${grant.client_id}'`,
	);
	// Records whose data source row is gone: the source was removed before the server had people. One of them is
	// soft-deleted: the claim must leave it exactly as it is.
	for (const [key, deleted] of [["gone-1", false], ["gone-2", false], ["gone-3", true]] as const) {
		await change(
			// PostgreSQL keeps the record's key twice (primary_key_text); SQLite has no such column.
			isPostgresStorageBackend()
				? `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, deleted, deleted_at) VALUES ('${A.connectorId}', 'cin_gone_source', 'messages', '${key}', '${key}', '{"text":"kept as it is"}', '${now}', ${deleted ? "TRUE" : "FALSE"}, ${deleted ? `'${now}'` : "NULL"})`
				: `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, deleted, deleted_at) VALUES ('${A.connectorId}', 'cin_gone_source', 'messages', '${key}', '{"text":"kept as it is"}', '${now}', ${deleted ? 1 : 0}, ${deleted ? `'${now}'` : "NULL"})`,
		);
	}
	const before = await snapshot();
	const recordsBefore = await recordsDigest();

	const checked = await post("/owner/people/first-invite", { signInName: "ada" });
	assert.equal(checked.status, 200);
	assert.equal(checked.body.claimed, 1, "the check gives the removed data source back on its own, with no panel for it");
	assert.equal(checked.body.invitingAllowed, false);
	assert.equal(checked.body.claimOffered, true, "what names no person is offered to the only person ever here");
	assert.deepEqual(
		checked.body.claimPlan,
		{ counts: { app: 3, "data source": 0, device: 0, other: 0, schedule: 0, "script or tool": 0 } },
		"the panel counts what the press moves: the app's registration and two documents, distinct",
	);
	assert.deepEqual(await recordsDigest(), recordsBefore, "the check changes no record, the soft-deleted one included");
	const fragment = async () =>
		(
			await rows<{ owner_subject_id: string; status: string; revoked_at: string | null; source_binding_json: unknown }>(
				"SELECT owner_subject_id, status, revoked_at, source_binding_json FROM connector_instances WHERE connector_instance_id = 'cin_gone_source'",
			)
		)[0];
	const adopted = await fragment();
	const binding = typeof adopted?.source_binding_json === "string" ? JSON.parse(adopted.source_binding_json) : adopted?.source_binding_json;
	assert.deepEqual(
		{ binding, owner: adopted?.owner_subject_id, removed: adopted?.revoked_at ?? null, status: adopted?.status },
		{ binding: { kind: "historical_archive", recovery_reason: "connection_metadata_missing" }, owner: A.subject, removed: null, status: "paused" },
		"a recovered fragment: its shape and its owner, nothing else",
	);

	const twice = await post("/owner/people/first-invite", { signInName: "ada" });
	assert.equal(twice.body.claimed, 0, "a second check gives nothing back again");
	assert.deepEqual(await fragment(), adopted, "and leaves the fragment as it was");

	const claimed = await post("/owner/people/claim-unowned", checkedNames(twice.body));
	assert.equal(claimed.status, 200);
	assert.equal(claimed.body.claimed, 3, "two documents and the app's registration: what the panel counted");
	assert.equal(claimed.body.invitingAllowed, true, "nothing is left that is not theirs");

	const after = await snapshot();
	assert.deepEqual(
		{ ...after.counts, connector_instances: (after.counts.connector_instances ?? 0) - 1 },
		before.counts,
		"nothing was removed, and the only row added is the removed data source's fragment",
	);
	for (const [table, owners] of Object.entries(before.owners)) {
		for (const [key, owner] of Object.entries(owners)) {
			const expected = owner === "owner_before_sign_in" ? A.subject : owner;
			assert.equal(after.owners[table]?.[key], expected, `${table} ${key}: a person's row keeps its owner; one under no person becomes the admin's`);
		}
	}
	assert.deepEqual(await recordsDigest(), recordsBefore, "every record is still there, unchanged");

	const me = actAs(solo as unknown as PeopleWorld, personActor(solo as unknown as PeopleWorld, "A"));
	const summary = await me.as("/_ref/connectors?connection=cin_gone_source");
	assert.equal(summary.status, 200);
	const [row] = (summary.body as { data: { source_visibility?: string }[] }).data;
	assert.equal(row?.source_visibility, "archived", "Sources lists it as archived: saved from a data source that was removed");
	const sync = await me.as("/_ref/connections/cin_gone_source/run", { body: {}, method: "POST" });
	assert.ok(sync.status >= 400 && sync.status < 500, `a sync of it is refused (${sync.status})`);
	const resume = await me.as("/_ref/connections/cin_gone_source/resume", { body: {}, method: "POST" });
	assert.equal(resume.status, 409, "and so is a resume");
	assert.equal((await fragment())?.status, "paused");
	const runs = await rows<{ n: number | string }>("SELECT COUNT(*) AS n FROM run_history WHERE connector_instance_id = 'cin_gone_source'");
	assert.equal(Number(runs[0]?.n ?? 0), 0, "and no run of it was started");

	const again = await post("/owner/people/claim-unowned", checkedNames(claimed.body));
	assert.equal(again.status, 409, "once inviting is allowed the claim is refused");
	assert.deepEqual(await snapshot(), after, "and changes nothing");
	assert.ok(await createPeopleStore().readInvitingAllowedAt(), "inviting is recorded as allowed");
});

test("a claim without a person signed in is refused and changes nothing", async () => {
	const before = await snapshot();
	const response = await fetch(`${solo.asUrl}/owner/people/claim-unowned`, {
		body: "{}",
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
	});
	assert.ok([401, 403, 404].includes(response.status), `status ${response.status}`);
	assert.deepEqual(await snapshot(), before);
});

test("claimUnassigned refuses someone who is not an active admin", async () => {
	const people = createPeopleStore();
	assert.deepEqual(await claimUnassigned(people, "a_subject_nobody_knows", { displayName: "", signInName: "" }), { kind: "forbidden" });
});
