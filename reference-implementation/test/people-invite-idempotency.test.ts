// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An admin whose "make invite link" answer was lost must be able to try again without making a
 * second invitation. Risk: a retry after a late commit, or two requests racing, makes two
 * invitations. Oracle: with one key there is one invitation; a retry returns the same id and
 * expiry with a new link, and only the new link works.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type SoloOwnerWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: SoloOwnerWorld;
let admin: string;
const key = "attempt-0123456789abcdef";

before(async () => {
	world = await startPeopleWorld({ soloOwner: true });
	admin = world.people.A.sessionCookie;
	const check = await post("/owner/people/first-invite", { signInName: "ada" });
	assert.equal((await check.json() as { invitingAllowed: boolean }).invitingAllowed, true);
});

after(async () => world?.close());

function post(path: string, body: object) {
	return fetch(new URL(path, world.asUrl), {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: admin },
		method: "POST",
	});
}

async function list() {
	const response = await fetch(new URL("/owner/people/invites", world.asUrl), {
		headers: { Accept: "application/json", Cookie: admin },
	});
	return (await response.json() as { invites: { id: string; name: string }[] }).invites;
}

const tokenOf = (link: string) => new URLSearchParams(new URL(link).hash.slice(1)).get("token") ?? "";

async function preview(token: string) {
	return (await fetch(new URL("/owner/invite/preview", world.asUrl), {
		body: JSON.stringify({ token }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
	})).status;
}

test("the same key returns the same invitation with a new link, and only the new link works", async () => {
	const first = await post("/owner/people/invites", { idempotencyKey: key, name: "Alex" });
	assert.equal(first.status, 201);
	const made = await first.json() as { id: string; expiresAt: number; link: string };
	const retry = await post("/owner/people/invites", { idempotencyKey: key, name: "Alex" });
	assert.equal(retry.status, 201);
	const again = await retry.json() as { id: string; expiresAt: number; link: string };
	assert.equal(again.id, made.id);
	assert.equal(again.expiresAt, made.expiresAt);
	assert.notEqual(again.link, made.link);
	assert.equal((await list()).filter((invite) => invite.name === "Alex").length, 1);
	assert.equal(await preview(tokenOf(again.link)), 200);
	assert.equal(await preview(tokenOf(made.link)), 404, "the link that was never seen no longer works");
});

test("two requests with one key racing, as when the first commits late, make one invitation", async () => {
	const racing = "racing-0123456789abcdef";
	const responses = await Promise.all(
		[1, 2, 3].map(() => post("/owner/people/invites", { idempotencyKey: racing, name: "Racer" })),
	);
	assert.deepEqual(responses.map((response) => response.status), [201, 201, 201]);
	assert.equal((await list()).filter((invite) => invite.name === "Racer").length, 1);
});

test("a key is for one name; another key, or none, makes another invitation", async () => {
	const reused = await post("/owner/people/invites", { idempotencyKey: key, name: "Someone else" });
	assert.equal(reused.status, 409);
	assert.equal((await reused.json() as { error: { code: string } }).error.code, "idempotency_key_reused");
	assert.equal((await post("/owner/people/invites", { idempotencyKey: "other-0123456789abcdef", name: "Alex" })).status, 201);
	assert.equal((await post("/owner/people/invites", { name: "Alex" })).status, 201);
	assert.equal((await list()).filter((invite) => invite.name === "Alex").length, 3);
});

test("a malformed key is refused", async () => {
	const response = await post("/owner/people/invites", { idempotencyKey: "short", name: "Alex" });
	assert.equal(response.status, 400);
	assert.equal((await response.json() as { error: { code: string } }).error.code, "invalid_idempotency_key");
});
