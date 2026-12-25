// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every route that takes a connection id, on an install with two people. Person B aims their own
 * sign-in at person A's connection id and at an id nobody has. B must get the same answer both ways
 * (status and body, with the id B typed removed), so B cannot find out which connection ids exist or
 * whose they are. Routes are walked over the real server, on both doors: the owner bearer (`/v1/owner`)
 * and the signed-in session (`/_ref`). SQLite, and PostgreSQL when PDPP_TEST_POSTGRES_URL names a
 * dedicated server.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { actAs, credentialActor, personActor } from "./helpers/people/actors.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
const UNKNOWN = "cin_nobody_has_this_one";

before(async () => {
	world = await startPeopleWorld();
});
after(async () => {
	await world.close();
});

type Route = readonly [door: "rs" | "as", method: string, path: string, body?: Record<string, unknown>];

const routes = (id: string): readonly Route[] => [
	["rs", "PATCH", `/v1/owner/connections/${id}`, { display_name: "taken over" }],
	["rs", "DELETE", `/v1/owner/connections/${id}`],
	["rs", "GET", `/v1/owner/connections/${id}/config`],
	["rs", "GET", `/v1/owner/connections/${id}/config/revisions`],
	["rs", "POST", `/v1/owner/connections/${id}/config/revisions`, { base_epoch: 1, base_revision: 0, config: {}, source_of_change: "taking over" }],
	["rs", "POST", `/v1/owner/connections/${id}/config/revisions/1/confirm`, {}],
	["rs", "POST", `/v1/owner/connections/${id}/config/revisions/1/reject`, {}],
	["rs", "GET", `/v1/owner/connections/${id}/collection-scope`],
	["rs", "PUT", `/v1/owner/connections/${id}/collection-scope`, { since: "2026-01-01T00:00:00Z" }],
	["rs", "DELETE", `/v1/owner/connections/${id}/collection-scope`],
	["rs", "GET", `/v1/owner/connections/${id}/diagnostics`],
	["rs", "POST", `/v1/owner/connections/${id}/run`, {}],
	["rs", "POST", `/v1/owner/connections/${id}/pause`, {}],
	["rs", "POST", `/v1/owner/connections/${id}/resume`, {}],
	["rs", "POST", `/v1/owner/connections/${id}/revoke`, {}],
	["rs", "POST", `/v1/owner/connections/${id}/reactivate`, {}],
	["rs", "POST", `/v1/owner/connections/${id}/reset-state`, {}],
	["rs", "POST", `/v1/owner/connections/${id}/schedule/pause`, {}],
	["rs", "POST", `/v1/owner/connections/${id}/schedule/resume`, {}],
	["rs", "DELETE", `/v1/owner/connections/${id}/schedule`],
	["as", "GET", `/_ref/connections/${id}`],
	["as", "GET", `/_ref/connector-instances/${id}`],
	["as", "PATCH", `/_ref/connections/${id}`, { display_name: "taken over" }],
	["as", "DELETE", `/_ref/connections/${id}`],
	["as", "POST", `/_ref/connections/${id}/run`, {}],
	["as", "PUT", `/_ref/connections/${id}/schedule`, { enabled: false, interval_seconds: 60 }],
	["as", "POST", `/_ref/connections/${id}/schedule/pause`, {}],
	["as", "POST", `/_ref/connections/${id}/schedule/resume`, {}],
	["as", "DELETE", `/_ref/connections/${id}/schedule`],
	["as", "POST", `/_ref/connections/${id}/pause`, {}],
	["as", "POST", `/_ref/connections/${id}/resume`, {}],
	["as", "POST", `/_ref/connections/${id}/revoke`, {}],
	["as", "POST", `/_ref/connections/${id}/reactivate`, {}],
	["as", "POST", `/_ref/connections/${id}/reset-state`, {}],
	["as", "POST", `/_ref/connections/${id}/browser-profile/purge`, {}],
	["as", "POST", `/_ref/connections/${id}/acknowledge-loss`, {}],
	["as", "POST", `/_ref/connections/${id}/coverage-horizon`, {}],
	["as", "POST", `/_ref/connections/${id}/abandon-enrollment`, {}],
	["as", "GET", `/_ref/connections/${id}/record-rejections`],
	["as", "GET", `/_ref/connections/${id}/record-rejections/rej_1`],
	["as", "GET", `/_ref/connections/${id}/removals`],
	["as", "POST", `/_ref/connections/${id}/removals/bring-back`, {}],
	["as", "POST", `/_ref/connections/${id}/removals/confirm`, {}],
	["as", "GET", `/_ref/connections/${id}/setup-status`],
	["as", "POST", `/_ref/connections/${id}/static-secret-credential`, { secret: "a-secret" }],
];

/** What B can tell about an id: status and body, with the id B typed and per-request ids removed. */
function shape(response: { status: number; text: string }, id: string) {
	return {
		body: response.text
			.split(id)
			.join("<id>")
			.replace(/"(request_id|trace_id)":"[^"]*"/gu, '"$1":"<x>"'),
		status: response.status,
	};
}

for (const [door, method, path, body] of routes(":id")) {
	test(`${method} ${path.replace(":id", "<connection>")}: B aiming at A's connection is answered like an unknown id`, async () => {
		const subject = world.people.B.subject;
		const b = actAs(world, door === "rs" ? credentialActor("B", subject, "owner_token") : personActor(world, "B"));
		const init = () => ({ ...(body === undefined ? {} : { body }), method });
		const theirs = await b[door](path.replace(":id", world.people.A.connectionId), init());
		const unknown = await b[door](path.replace(":id", UNKNOWN), init());
		// Control: the unknown id is refused as not found, not by an earlier check on the body.
		assert.equal(unknown.status, 404, unknown.text);
		assert.deepEqual(shape(theirs, world.people.A.connectionId), shape(unknown, UNKNOWN));
	});
}

test("control: A reads their own connection through both doors", async () => {
	const a = world.people.A;
	assert.equal((await actAs(world, personActor(world, "A")).as(`/_ref/connections/${a.connectionId}`)).status, 200);
	const bearer = actAs(world, credentialActor("A", a.subject, "owner_token"));
	assert.equal((await bearer.rs(`/v1/owner/connections/${a.connectionId}/diagnostics`)).status, 200);
});
