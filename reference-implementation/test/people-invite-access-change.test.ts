// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An admin's access ends (paused here) and is given back. Risk: ending access deleted the admin's invitations,
 * including cancelled ones, so a retry from that admin's browser with a saved attempt key made a new working
 * invitation: a cancelled one came back, and one that the access change ended was made again. Oracle: after the
 * access change, both retries are refused as closed, and no invitation is listed or works.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { B_PASSWORD, type PeopleWorld, SIGN_IN_NAMES, signInAs, startPeopleWorld } from "./helpers/people/world.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";

let world: PeopleWorld;
before(async () => {
	world = await startPeopleWorld();
});
after(async () => world?.close());

function post(path: string, cookie: string, body: object = {}) {
	return fetch(new URL(path, world.asUrl), {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
}

async function listed(cookie: string) {
	const response = await fetch(new URL("/owner/people/invites", world.asUrl), { headers: { Accept: "application/json", Cookie: cookie } });
	return ((await response.json()) as { invites: { name: string }[] }).invites.map((invite) => invite.name);
}

const tokenOf = (link: string) => new URLSearchParams(new URL(link).hash.slice(1)).get("token") ?? "";

test("after an admin's access is paused and given back, a retry never brings back a cancelled invitation or one the pause ended", async () => {
	const { A } = world.people;
	const b = await createPeopleStore().findBySubject(world.people.B.subject);
	assert.ok(b, "set-up: B is a person here");
	assert.equal((await post(`/owner/people/${b.personId}/role`, A.sessionCookie, { role: "admin" })).status, 204, "set-up: B is an admin");
	const bBefore = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);

	const cancelledKey = "access-cancelled-0123456789abcdef0123456";
	const openKey = "access-open-0123456789abcdef0123456789ab";
	const cancelled = await post("/owner/people/invites", bBefore, { idempotencyKey: cancelledKey, name: "Rory" });
	assert.equal(cancelled.status, 201, "set-up: B invites Rory");
	const { id } = (await cancelled.json()) as { id: string };
	assert.equal((await post(`/owner/people/invites/${id}/cancel`, bBefore)).status, 204, "set-up: and cancels it");
	const open = await post("/owner/people/invites", bBefore, { idempotencyKey: openKey, name: "Sky" });
	assert.equal(open.status, 201, "set-up: B invites Sky and leaves it open");
	const { link } = (await open.json()) as { link: string };

	assert.equal((await post(`/owner/people/${b.personId}/access`, A.sessionCookie, { action: "pause" })).status, 204);
	assert.equal((await post(`/owner/people/${b.personId}/access`, A.sessionCookie, { action: "restore" })).status, 204);
	const bAfter = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);

	for (const [name, key] of [["Rory", cancelledKey], ["Sky", openKey]] as const) {
		const retry = await post("/owner/people/invites", bAfter, { idempotencyKey: key, name });
		assert.equal(retry.status, 409, `${name}: the retry makes no new invitation`);
		assert.equal(((await retry.json()) as { error: { code: string } }).error.code, "invitation_closed");
	}
	assert.deepEqual((await listed(bAfter)).filter((name) => name === "Rory" || name === "Sky"), [], "neither is listed");
	const preview = await post("/owner/invite/preview", "", { token: tokenOf(link) });
	assert.equal(preview.status, 404, "the link the pause ended still does not work");
});
