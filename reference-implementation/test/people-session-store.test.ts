// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the stores refuse on their own, whatever the caller checked
 * first: using a session never revives one that ended, and a removed person
 * gets neither a new session nor a longer old one, and cannot change their password with an old recovery code. Runs on both backends.
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { getDb } from "../server/db.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../server/postgres-storage.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { ownerPasswordVerifierRevision } from "../server/stores/owner-password-verifier-store.ts";
import type { OwnerSessionRecord } from "../server/owner-session.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import {
	activePersonWhere,
	createPeopleStore,
	isActivePerson,
} from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

test("the active person rule agrees in JavaScript and SQLite for every timestamp combination", () => {
	const database = new DatabaseSync(":memory:");
	try {
		const query = database.prepare(`
			SELECT ${activePersonWhere()} AS bare, ${activePersonWhere("p")} AS qualified
			FROM (SELECT ? AS removed_at, ? AS paused_at, ? AS purged_at) AS p
		`);
		for (const removedAt of [null, 0]) {
			for (const pausedAt of [null, 1]) {
				for (const purgedAt of [null, 2]) {
					const state = { removedAt, pausedAt, purgedAt };
					const message = JSON.stringify(state);
					const active = isActivePerson(state);
					const row = query.get(removedAt, pausedAt, purgedAt);
					assert.equal(active, removedAt === null && pausedAt === null, message);
					assert.equal(row?.bare, Number(active), message);
					assert.equal(row?.qualified, Number(active), message);
				}
			}
		}
	} finally {
		database.close();
	}
});

const DAY = 24 * 60 * 60;
const SIGNED_IN = 1_800_000_000;
const ROLLING = { absoluteMaxSeconds: 90 * DAY, idleSeconds: 30 * DAY };

async function sql(text: string, params: unknown[] = []): Promise<void> {
	if (isPostgresStorageBackend()) {
		let index = 0;
		await postgresQuery(
			text.replace(/\?/gu, () => `$${++index}`),
			params,
		);
		return;
	}
	getDb()
		.prepare(text)
		.run(...params);
}

function sessionFor(subject: string, idHash: string): OwnerSessionRecord {
	return {
		deviceKey: `device-${idHash}`,
		exp: SIGNED_IN + 30 * DAY,
		iat: SIGNED_IN,
		idHash,
		ipAddress: null,
		label: "Laptop",
		lastSeenAt: SIGNED_IN,
		publicId: `public-${idHash}`,
		revokedAt: null,
		sub: subject,
		userAgent: null,
	};
}

async function expiryOf(subject: string, at: number): Promise<number | undefined> {
	return (await getOwnerSessionStore().listSessions(subject, at))[0]?.exp;
}

eachBackend("using a session that already ended does not bring it back", async () => {
	await createPeopleStore().adoptInstallOwner("owner_local");
	const store = getOwnerSessionStore();
	assert.equal(await store.createSession(sessionFor("owner_local", "ended-1")), true);

	// Past its end: a touch must not push the end out again.
	const late = SIGNED_IN + 31 * DAY;
	await store.touchSession("ended-1", late, ROLLING);
	assert.equal(await store.readSession("ended-1", late), null, "still ended");
	assert.equal(await expiryOf("owner_local", SIGNED_IN), SIGNED_IN + 30 * DAY, "end unchanged");

	// Signed out: a touch must not change a revoked session either.
	assert.equal(await store.createSession(sessionFor("owner_local", "revoked-1")), true);
	await store.revokeSession("revoked-1", SIGNED_IN + 10);
	await store.touchSession("revoked-1", SIGNED_IN + 2 * DAY, ROLLING);
	assert.equal(await store.readSession("revoked-1", SIGNED_IN + 2 * DAY), null);
});

eachBackend("a removed person's session is not lengthened by use", async () => {
	const people = createPeopleStore();
	await people.adoptInstallOwner("owner_local");
	const store = getOwnerSessionStore();
	assert.equal(await store.createSession(sessionFor("owner_local", "removed-touch")), true);
	await sql("UPDATE people SET removed_at = ? WHERE subject_id = ?", [SIGNED_IN + 5, "owner_local"]);

	await store.touchSession("removed-touch", SIGNED_IN + 2 * DAY, ROLLING);
	await sql("UPDATE people SET removed_at = NULL WHERE subject_id = ?", ["owner_local"]);
	assert.equal(
		await expiryOf("owner_local", SIGNED_IN),
		SIGNED_IN + 30 * DAY,
		"the removed person's session kept its end",
	);
});

eachBackend("a removed person with a password gets no new session from a pairing", async () => {
	const people = createPeopleStore();
	await people.adoptInstallOwner("owner_local");
	await people.createPerson({
		isAdmin: false,
		name: "B",
		signInName: "bea",
		subjectId: "owner_b",
		verifier: await createOwnerPasswordVerifier("bea has her own password"),
	});
	const stored = isPostgresStorageBackend()
		? (await postgresQuery<{ verifier_json: string }>("SELECT verifier_json FROM people WHERE subject_id = $1", ["owner_b"])).rows[0]
		: getDb().prepare("SELECT verifier_json FROM people WHERE subject_id = ?").get<{ verifier_json: string }>("owner_b");
	assert.ok(stored);
	const revision = ownerPasswordVerifierRevision(stored.verifier_json);
	const store = getOwnerSessionStore();

	assert.equal(await store.createSession(sessionFor("owner_b", "b-live"), revision), true, "an active person gets one");
	await sql("UPDATE people SET removed_at = ? WHERE subject_id = ?", [SIGNED_IN + 5, "owner_b"]);
	assert.equal(await store.createSession(sessionFor("owner_b", "b-gone"), revision), false, "a removed person gets none");
	const rows = isPostgresStorageBackend()
		? (await postgresQuery<{ n: string }>("SELECT COUNT(*) AS n FROM owner_sessions WHERE id_hash = $1", ["b-gone"])).rows[0]
		: getDb().prepare("SELECT COUNT(*) AS n FROM owner_sessions WHERE id_hash = ?").get<{ n: number }>("b-gone");
	assert.equal(Number(rows?.n), 0, "no row was written");
});

eachBackend("a removed person's recovery code does not change their password", async () => {
	const people = createPeopleStore();
	await people.adoptInstallOwner("owner_local");
	const original = await createOwnerPasswordVerifier("bea has her own password");
	const bea = await people.createPerson({
		isAdmin: false,
		name: "B",
		signInName: "bea",
		subjectId: "owner_b",
		verifier: original,
	});
	await people.setRecoveryCodeHash("owner_b", "code-hash-1");
	const attempt = async () =>
		people.recoverPassword({
			newRecoveryCodeHash: "code-hash-2",
			newVerifier: await createOwnerPasswordVerifier("a password chosen with the old code"),
			personId: bea.personId,
			recoveryCodeHash: "code-hash-1",
		});
	const passwordRevision = async () => {
		const row = isPostgresStorageBackend()
			? (await postgresQuery<{ verifier_json: string }>("SELECT verifier_json FROM people WHERE subject_id = $1", ["owner_b"])).rows[0]
			: getDb().prepare("SELECT verifier_json FROM people WHERE subject_id = ?").get<{ verifier_json: string }>("owner_b");
		assert.ok(row);
		return ownerPasswordVerifierRevision(row.verifier_json);
	};
	const before = await passwordRevision();

	await sql("UPDATE people SET removed_at = ? WHERE subject_id = ?", [SIGNED_IN + 5, "owner_b"]);
	assert.equal(await attempt(), false, "refused for a removed person");
	assert.equal(await passwordRevision(), before, "the password is unchanged");

	await sql("UPDATE people SET removed_at = NULL WHERE subject_id = ?", ["owner_b"]);
	assert.equal(await attempt(), true, "the same code still works for an active person: the code was not spent");
	assert.notEqual(await passwordRevision(), before);
});

eachBackend("a session is never minted for a subject that is not an active person, whatever the caller passed", async () => {
	const people = createPeopleStore();
	await people.adoptInstallOwner("owner_local");
	const store = getOwnerSessionStore();
	assert.equal(await store.createSession(sessionFor("nobody_here", "ghost")), false, "unknown subject");
	await sql("UPDATE people SET removed_at = ? WHERE subject_id = ?", [SIGNED_IN + 5, "owner_local"]);
	assert.equal(await store.createSession(sessionFor("owner_local", "removed")), false, "removed person");
	await sql("UPDATE people SET removed_at = NULL WHERE subject_id = ?", ["owner_local"]);
	assert.equal(await store.createSession(sessionFor("owner_local", "active")), true, "active person");
	assert.equal(await store.readSession("ghost", SIGNED_IN), null);
	assert.equal(await store.readSession("removed", SIGNED_IN), null);
	assert.ok(await store.readSession("active", SIGNED_IN));
});
