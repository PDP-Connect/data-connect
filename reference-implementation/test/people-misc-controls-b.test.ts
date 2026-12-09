// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pages and changes that belong to the person who runs the server. Person A is the admin and person B is a member.
 * A is told the truth and gets her pages; B is refused, and nothing B asked for changes. The claim of unowned
 * rows is the one change that must also leave everything alone once a second person exists.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { actAs, personActor } from "./helpers/people/actors.ts";
import { openPersonalDb, type PersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows, type RowHashes } from "./helpers/people/row-fingerprint.ts";
import { sameRefusal } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
let db: PersonalDb;

before(async () => {
	world = await startPeopleWorld();
	db = openPersonalDb(world.backend);
});

after(async () => {
	await world?.close();
});

async function rowsOf(person: "A" | "B"): Promise<RowHashes> {
	return await hashPersonRows(db, await readSchema(db), world.people[person].subject);
}

function code(body: unknown): unknown {
	return (body as { error?: { code?: unknown } } | null)?.error?.code;
}

test("AS GET /_ref/server-address", async () => {
	const asA = await actAs(world, personActor(world, "A")).as("/_ref/server-address");
	const asB = await actAs(world, personActor(world, "B")).as("/_ref/server-address");
	assert.equal(asA.status, 200);
	assert.equal(asB.status, 200);
	const a = asA.body as { mcp_resource: string; object: string; you_run_this_server: boolean };
	const b = asB.body as { mcp_resource: string; object: string; you_run_this_server: boolean };
	assert.equal(typeof a.mcp_resource, "string", "control: the server has an address");
	assert.equal(a.you_run_this_server, true, "the admin is told she runs the server");
	assert.equal(b.you_run_this_server, false, "the member is told she does not");
	assert.deepEqual({ ...b, you_run_this_server: true }, a, "both are told the same address and nothing else");
});

test("AS GET /_ref/provider-app-config", async () => {
	const beforeB = await rowsOf("B");
	const asA = await actAs(world, personActor(world, "A")).as("/_ref/provider-app-config");
	assert.equal(asA.status, 200, "control: the admin opens the shared application settings");
	assert.equal((asA.body as { object: string }).object, "provider_app_config_list");
	const asB = await actAs(world, personActor(world, "B")).as("/_ref/provider-app-config");
	assert.equal(asB.status, 403, "a member is refused the shared application settings");
	assert.equal(code(asB.body), "read_authority.not_admin");
	assert.equal(asB.text.includes("object"), false, "the refusal carries no settings");
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
});

test("AS POST /_ref/provider-app-config", async () => {
	const body = { identity_group: "google", values: { client_id: "member-client", client_secret: "member-secret" } };
	const configRows = async () => (await db.all("SELECT * FROM provider_app_config")).length;
	const beforeB = await rowsOf("B");
	const rowsBefore = await configRows();
	// The fixture install declares no provider group, so the admin's request is answered at the group lookup.
	// It got past the admin check, which is the difference that matters here.
	const asA = await actAs(world, personActor(world, "A")).as("/_ref/provider-app-config", { body, method: "POST" });
	assert.equal(asA.status, 404, "control: the admin's request is past the admin check and meets the group lookup");
	assert.equal(code(asA.body), "not_found");
	const asB = await actAs(world, personActor(world, "B")).as("/_ref/provider-app-config", { body, method: "POST" });
	assert.equal(asB.status, 403, "a member cannot change the shared application settings");
	assert.equal(code(asB.body), "read_authority.not_admin");
	assert.equal(await configRows(), rowsBefore, "no setting was written");
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
});

test("AS POST /_ref/dev/playground/session", async () => {
	const beforeB = await rowsOf("B");
	// The member is asked first, so a missing check would hand her a session rather than leave the admin's.
	const asB = await actAs(world, personActor(world, "B")).as("/_ref/dev/playground/session", {
		body: { backend: "neko" },
		method: "POST",
	});
	assert.equal(asB.status, 403, "a member cannot open a playground session");
	assert.equal(code(asB.body), "read_authority.not_admin");
	assert.equal(asB.text.includes("interaction_id"), false, "the refusal carries no session");
	const asA = await actAs(world, personActor(world, "A")).as("/_ref/dev/playground/session", {
		body: { backend: "neko" },
		method: "POST",
	});
	assert.equal(asA.status, 200, "control: the admin opens one");
	assert.equal((asA.body as { object: string }).object, "stream_playground_session");
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
});

test("AS POST /owner/people/claim-unowned", async () => {
	// A row that names no person: the claim must leave it alone once a second person exists.
	const NOBODY = "owner_before_sign_in";
	const now = "2026-01-01T00:00:00Z";
	await db.run(
		"INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
		["doc_unowned_misc", NOBODY, now, now],
	);
	const ownerOfUnowned = async () =>
		(await db.all("SELECT owner_subject_id FROM cimd_client_documents WHERE document_id = ?", ["doc_unowned_misc"])).map(
			(row) => row.owner_subject_id,
		);
	const [beforeA, beforeB] = [await rowsOf("A"), await rowsOf("B")];
	const body = { name: "Ada", signInName: "ada" };
	const path = "/owner/people/claim-unowned";

	const asA = await actAs(world, personActor(world, "A")).as(path, { body, method: "POST" });
	assert.equal(asA.status, 409, "with a second person here the admin's claim is refused");
	assert.equal(code(asA.body), "several_people");
	assert.deepEqual(await ownerOfUnowned(), [NOBODY], "the unowned row stayed unowned");

	// A member is told nothing about the route: the answer is the one for a path the server does not have.
	const asB = await actAs(world, personActor(world, "B")).as(path, { body, method: "POST" });
	const unknown = await actAs(world, personActor(world, "B")).as(`${path}-x`, { body, method: "POST" });
	assert.equal(asB.status, 404);
	assert.ok(sameRefusal(asB, unknown, [path], [`${path}-x`]), "B's refusal matches the answer for a route that does not exist");
	assert.deepEqual(await ownerOfUnowned(), [NOBODY], "the unowned row is still unowned after B asked");
	assert.deepEqual(changedTables(beforeA, await rowsOf("A")), [], "none of A's rows changed");
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
});
