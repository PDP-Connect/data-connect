// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An admin whose "make invite link" answer was lost must be able to try again without making a
 * second invitation, and a retry must not break a link that already reached them. Risk: a retry
 * after a late commit, or racing requests, makes two invitations or rotates the link. Oracle: with
 * one key there is one invitation and every answer carries the same working link.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sqlAll } from "../server/stores/people-store.ts";
import { type SoloOwnerWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: SoloOwnerWorld;
let admin: string;
const key = "attempt-0123456789abcdef0123456789abcdef";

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

test("a retry with the same key returns the same working link, and the first link still works", async () => {
	const first = await post("/owner/people/invites", { idempotencyKey: key, name: "Alex" });
	assert.equal(first.status, 201);
	const made = await first.json() as { id: string; expiresAt: number; link: string };
	const retry = await post("/owner/people/invites", { idempotencyKey: key, name: "Alex" });
	assert.equal(retry.status, 201);
	const again = await retry.json() as { id: string; expiresAt: number; link: string };
	assert.equal(again.id, made.id);
	assert.equal(again.expiresAt, made.expiresAt);
	assert.equal(again.link, made.link, "the same key gives the same link");
	assert.equal((await list()).filter((invite) => invite.name === "Alex").length, 1);
	assert.equal(await preview(tokenOf(again.link)), 200);
	assert.equal(await preview(tokenOf(made.link)), 200, "a link that already reached the owner is not broken by a retry");
});

test("three racing requests with one key make one invitation and all return the same working link", async () => {
	const racing = "racing-0123456789abcdef0123456789abcdef";
	const responses = await Promise.all(
		[1, 2, 3].map(() => post("/owner/people/invites", { idempotencyKey: racing, name: "Racer" })),
	);
	assert.deepEqual(responses.map((response) => response.status), [201, 201, 201]);
	const bodies = await Promise.all(responses.map(async (response) => await response.json() as { id: string; link: string }));
	assert.equal(new Set(bodies.map((body) => body.link)).size, 1);
	assert.equal(new Set(bodies.map((body) => body.id)).size, 1);
	assert.equal((await list()).filter((invite) => invite.name === "Racer").length, 1);
	assert.equal(await preview(tokenOf(bodies[0]?.link ?? "")), 200);
});

test("the stored row cannot give the link back: it holds a hash of the key and a hash of the token", async () => {
	const rows = await sqlAll<Record<string, string | null>>("SELECT * FROM people_invites WHERE name = ?", ["Alex"]);
	const stored = JSON.stringify(rows);
	assert.ok(!stored.includes(key), "the key is not stored");
	const link = await (await post("/owner/people/invites", { idempotencyKey: key, name: "Alex" })).json() as { link: string };
	assert.ok(!stored.includes(tokenOf(link.link)), "the token is not stored");
});

test("a key is for one name; another key, or none, makes another invitation", async () => {
	const reused = await post("/owner/people/invites", { idempotencyKey: key, name: "Someone else" });
	assert.equal(reused.status, 409);
	assert.equal((await reused.json() as { error: { code: string } }).error.code, "idempotency_key_reused");
	assert.equal((await post("/owner/people/invites", { idempotencyKey: "other-0123456789abcdef0123456789abcdef", name: "Alex" })).status, 201);
	assert.equal((await post("/owner/people/invites", { name: "Alex" })).status, 201);
	assert.equal((await list()).filter((invite) => invite.name === "Alex").length, 3);
	// An earlier attempt is not cancelled by a later one with another name or key: it stays pending.
	assert.equal((await list()).filter((invite) => invite.name === "Racer").length, 1);
});

test("a malformed key is refused", async () => {
	const response = await post("/owner/people/invites", { idempotencyKey: "short", name: "Alex" });
	assert.equal(response.status, 400);
	assert.equal((await response.json() as { error: { code: string } }).error.code, "invalid_idempotency_key");
});
