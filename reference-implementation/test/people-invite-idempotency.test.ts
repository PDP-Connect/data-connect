// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An admin whose "make invite link" answer was lost must be able to try again without making a
 * second invitation, and a retry must not break a link that already reached them. Risk: a retry
 * after a late commit, or racing requests, makes two invitations or rotates the link. Oracle: with
 * one key there is one invitation and every answer carries the same working link.
 */

import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createPeopleInvite, sqlAll } from "../server/stores/people-store.ts";
import { type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

let world: SoloOwnerWorld;
let admin: string;
const key = "attempt-0123456789abcdef0123456789abcdef";

before(async () => {
	world = await startPeopleWorld({ soloOwner: true });
	admin = world.people.A.sessionCookie;
	const check = await post("/owner/people/first-invite", { name: "Ada", signInName: "ada" });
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

async function change(sql: string): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(sql);
	else getDb().exec(sql);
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

test("a database leak alone gives neither the link nor a way to check a guessed key", async () => {
	const rows = await sqlAll<Record<string, string | null>>("SELECT * FROM people_invites WHERE name = ?", ["Alex"]);
	const stored = JSON.stringify(rows);
	const link = await (await post("/owner/people/invites", { idempotencyKey: key, name: "Alex" })).json() as { id: string; link: string };
	const token = tokenOf(link.link);
	assert.ok(!stored.includes(key), "the key is not stored");
	assert.ok(!stored.includes(token), "the token is not stored");
	// Everything a database reader has: the invitation id and the stored hashes. A guessed key must not
	// reproduce them without the server's own key, so a weak key cannot be checked offline.
	const guesses = [
		createHash("sha256").update(key).digest("hex"),
		createHash("sha256").update("pdpp-invite-key-v1\0").update(key).digest("hex"),
		createHash("sha256").update(createHmac("sha256", key).update(`pdpp-invite-token-v1\0${link.id}`).digest("base64url")).digest("hex"),
		createHash("sha256").update(createHmac("sha256", key).update(`people-invite-v1\0${link.id}`).digest("base64url")).digest("hex"),
	];
	for (const guess of guesses) assert.ok(!stored.includes(guess), "a hash computed from the key alone is not what is stored");
});

test("the link is 32 bytes of the server's own strength: it differs for another attempt key and another invitation", async () => {
	const one = await (await post("/owner/people/invites", { idempotencyKey: "strength-one-0123456789abcdef0123456789", name: "S1" })).json() as { link: string };
	const two = await (await post("/owner/people/invites", { idempotencyKey: "strength-two-0123456789abcdef0123456789", name: "S1" })).json() as { link: string };
	assert.equal(Buffer.from(tokenOf(one.link), "base64url").length, 32);
	assert.notEqual(tokenOf(one.link), tokenOf(two.link));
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

test("two admins using one key never touch each other's invitations, including an expired one", async () => {
	const shared = "shared-0123456789abcdef0123456789abcdef";
	const password = "a password specific to the second admin";
	const made = await (await post("/owner/people/invites", { name: "Bo" })).json() as { link: string };
	const accepted = await fetch(new URL("/owner/invite/accept", world.asUrl), {
		body: JSON.stringify({ password, signInName: "bo", token: tokenOf(made.link) }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
	});
	assert.equal(accepted.status, 201);
	const roster = await (await fetch(new URL("/owner/people?view=management", world.asUrl), {
		headers: { Accept: "application/json", Cookie: admin },
	})).json() as { people: { id: string; signInName: string }[] };
	const bo = roster.people.find((person) => person.signInName === "bo");
	assert.ok(bo);
	const promoted = await post(`/owner/people/${bo.id}/role`, { role: "admin" });
	assert.equal(promoted.status, 204);
	const boCookie = await signInAs(world.asUrl, "bo", password);
	const asBo = (path: string, body: object) =>
		fetch(new URL(path, world.asUrl), {
			body: JSON.stringify(body),
			headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: boCookie },
			method: "POST",
		});

	const mine = await (await post("/owner/people/invites", { idempotencyKey: shared, name: "Cy" })).json() as { id: string };
	await sqlAll("UPDATE people_invites SET expires_at = ? WHERE invite_id = ? RETURNING invite_id", [1, mine.id]);
	// The other admin uses the same key: their request must not remove the first admin's lapsed row.
	const theirs = await asBo("/owner/people/invites", { idempotencyKey: shared, name: "Cy" });
	assert.equal(theirs.status, 201);
	const stillThere = await sqlAll("SELECT invite_id FROM people_invites WHERE invite_id = ?", [mine.id]);
	assert.equal(stillThere.length, 1, "another admin's request leaves a lapsed invitation alone");
	// The first admin trying again clears only their own lapsed row and makes a fresh invitation.
	const again = await post("/owner/people/invites", { idempotencyKey: shared, name: "Cy" });
	assert.equal(again.status, 201);
	assert.equal((await sqlAll("SELECT invite_id FROM people_invites WHERE invite_id = ?", [mine.id])).length, 0);
	assert.equal((await sqlAll("SELECT invite_id FROM people_invites WHERE name = ?", ["Cy"])).length, 2);
});

test("a replay never answers with a link that is not the invitation's: another link key makes a new invitation, a changed stored hash is refused", async () => {
	const subject = world.people.A.subject;
	const idem = "linkkey-0123456789abcdef0123456789abcdef";
	const oldKey = Buffer.alloc(32, 1);
	const newKey = Buffer.alloc(32, 2);
	const first = await createPeopleInvite(subject, "Linus", { key: idem, linkKey: oldKey });
	assert.ok(first && "token" in first, "made under the first link key");
	// The key hash is keyed by the link key too, so a server whose link key changed does not match the old row at all.
	const second = await createPeopleInvite(subject, "Linus", { key: idem, linkKey: newKey });
	assert.ok(second && "token" in second, "under another link key it is a new invitation, with a link that works");
	assert.notEqual(second.id, first.id);
	assert.equal(await preview(second.token), 200);
	// What deploy/server-identity.md promises after a deliberate identity change: the link already sent still works.
	assert.equal(await preview(first.token), 200, "the link made under the earlier link key still works");
	// A row that matches by key and name but holds the hash of another token: the recomputed link would not work.
	const stored = "stored-0123456789abcdef0123456789abcdef";
	const made = await (await post("/owner/people/invites", { idempotencyKey: stored, name: "Mona" })).json() as { id: string; link: string };
	assert.equal(await preview(tokenOf(made.link)), 200);
	await change(`UPDATE people_invites SET token_hash = '${"0".repeat(64)}' WHERE invite_id = '${made.id}'`);
	const replay = await post("/owner/people/invites", { idempotencyKey: stored, name: "Mona" });
	assert.equal(replay.status, 409, "refused, not answered with a recomputed link that fails");
	assert.equal((await replay.json() as { error: { code: string } }).error.code, "idempotency_key_reused");
});

test("a lost answer retried after the admin cancelled that invitation, or after it was used, makes no new invitation", async () => {
	// Cancelled: the first answer was lost, the admin cancels the pending invitation, then the box sends its saved key again.
	const cancelKey = "cancel-0123456789abcdef0123456789abcdef";
	const made = await (await post("/owner/people/invites", { idempotencyKey: cancelKey, name: "Cleo" })).json() as { id: string; link: string };
	assert.equal((await post(`/owner/people/invites/${made.id}/cancel`, {})).status, 204);
	const afterCancel = await post("/owner/people/invites", { idempotencyKey: cancelKey, name: "Cleo" });
	assert.equal(afterCancel.status, 409, "the cancelled invitation's key does not make a new one");
	assert.equal((await afterCancel.json() as { error: { code: string } }).error.code, "invitation_closed");
	assert.deepEqual((await list()).filter((invite) => invite.name === "Cleo"), [], "the cancelled invitation stays cancelled");
	assert.equal(await preview(tokenOf(made.link)), 404, "and its link still does not work");

	// Used: the invited person joined with the link, then the admin's stale retry arrives.
	const usedKey = "used-0123456789abcdef0123456789abcdef01";
	const used = await (await post("/owner/people/invites", { idempotencyKey: usedKey, name: "Uma" })).json() as { id: string; link: string };
	const joined = await fetch(new URL("/owner/invite/accept", world.asUrl), {
		body: JSON.stringify({ password: "a password specific to the invited person", signInName: "uma-joined", token: tokenOf(used.link) }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
	});
	assert.ok(joined.status < 300, `the invited person joined (${joined.status})`);
	const afterUse = await post("/owner/people/invites", { idempotencyKey: usedKey, name: "Uma" });
	assert.equal(afterUse.status, 409, "a used invitation's key does not make a second one");
	assert.equal((await afterUse.json() as { error: { code: string } }).error.code, "invitation_closed");
	assert.deepEqual((await list()).filter((invite) => invite.name === "Uma"), []);
	assert.equal(await preview(tokenOf(used.link)), 404, "the used link cannot be used again");

	// The admin's next press is a new attempt with a new key: that makes a new invitation as asked.
	const again = await post("/owner/people/invites", { idempotencyKey: "fresh-0123456789abcdef0123456789abcdef", name: "Cleo" });
	assert.equal(again.status, 201);

	// Kept no longer than a retry can need it: once past its expiry, the next create deletes a closed invitation.
	const stored = async () => (await sqlAll<{ invite_id: string }>(
		"SELECT invite_id FROM people_invites WHERE invite_id IN (?, ?)", [made.id, used.id],
	)).length;
	assert.equal(await stored(), 2, "both closed invitations are kept while a retry may still arrive");
	await change(`UPDATE people_invites SET expires_at = 1 WHERE invite_id IN ('${made.id}', '${used.id}')`);
	assert.equal((await post("/owner/people/invites", { name: "Nell" })).status, 201);
	assert.equal(await stored(), 0, "closed invitations past their expiry are deleted");
});
