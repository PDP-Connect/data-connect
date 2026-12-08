// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the stores refuse on their own, whatever the caller checked
 * first: using a session never revives one that ended, and a removed person
 * gets neither a new session nor a longer old one, and cannot change their password with an old recovery code. Runs on both backends.
 */

import assert from "node:assert/strict";
import { getDb } from "../server/db.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../server/postgres-storage.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { ownerPasswordVerifierRevision } from "../server/stores/owner-password-verifier-store.ts";
import { createOwnerSessionController, type OwnerSessionRecord } from "../server/owner-session.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";

const DAY = 24 * 60 * 60;
const LOOKUP = systemScope("test: find the person a session belongs to");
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
	return (await getOwnerSessionStore().listSessions(personScopeFromCheckedSubject(subject, "owner_session"), at))[0]?.exp;
}

eachBackend("using a session that already ended does not bring it back", async () => {
	await createPeopleStore().adoptInstallOwner("owner_local");
	const store = getOwnerSessionStore();
	assert.equal(await store.createSession(sessionFor("owner_local", "ended-1")), true);

	// Past its end: a touch must not push the end out again.
	const late = SIGNED_IN + 31 * DAY;
	await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "ended-1", late, ROLLING);
	assert.equal(await store.readSession(LOOKUP, "ended-1", late), null, "still ended");
	assert.equal(await expiryOf("owner_local", SIGNED_IN), SIGNED_IN + 30 * DAY, "end unchanged");

	// Signed out: a touch must not change a revoked session either.
	assert.equal(await store.createSession(sessionFor("owner_local", "revoked-1")), true);
	await store.revokeSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "revoked-1", SIGNED_IN + 10);
	await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "revoked-1", SIGNED_IN + 2 * DAY, ROLLING);
	assert.equal(await store.readSession(LOOKUP, "revoked-1", SIGNED_IN + 2 * DAY), null);
});

eachBackend("a removed person's session is not lengthened by use", async () => {
	const people = createPeopleStore();
	await people.adoptInstallOwner("owner_local");
	const store = getOwnerSessionStore();
	assert.equal(await store.createSession(sessionFor("owner_local", "removed-touch")), true);
	await sql("UPDATE people SET removed_at = ? WHERE subject_id = ?", [SIGNED_IN + 5, "owner_local"]);

	await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "removed-touch", SIGNED_IN + 2 * DAY, ROLLING);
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
	assert.equal(await store.readSession(LOOKUP, "ghost", SIGNED_IN), null);
	assert.equal(await store.readSession(LOOKUP, "removed", SIGNED_IN), null);
	assert.ok(await store.readSession(LOOKUP, "active", SIGNED_IN));
});

eachBackend("signing out with the cookie of a paused person's session still ends it, even after the person comes back", async () => {
	await createPeopleStore().adoptInstallOwner("owner_local");
	const controller = createOwnerSessionController({
		enabled: true,
		sessionStore: getOwnerSessionStore(),
		subjectId: "owner_local",
	});
	const setCookie = await controller.issueSessionCookieHeader({}, { label: "x" });
	assert.ok(setCookie);
	const cookie = setCookie.split(";")[0] ?? "";
	assert.ok(await controller.readSessionRecordFromCookieHeader(cookie), "the cookie works while the person is active");

	// The person is paused without the pause ending their sessions (a row the sign-out must still find).
	await sql("UPDATE people SET paused_at = ? WHERE subject_id = ?", [Math.floor(Date.now() / 1000), "owner_local"]);
	assert.equal(await controller.readSessionRecordFromCookieHeader(cookie), null, "refused while paused");
	assert.equal(await controller.revokeSessionFromCookieHeader(cookie), false, "no live session to report");

	await sql("UPDATE people SET paused_at = NULL WHERE subject_id = ?", ["owner_local"]);
	assert.equal(await controller.readSessionRecordFromCookieHeader(cookie), null, "the signed-out cookie stays refused after the person is back");
});

eachBackend("cookie sign-out reports whether the matching session was active", async () => {
	await createPeopleStore().adoptInstallOwner("owner_local");
	const store = getOwnerSessionStore();
	const controller = createOwnerSessionController({ enabled: true, sessionStore: store, subjectId: "owner_local" });
	assert.equal(await controller.revokeSessionFromCookieHeader(), false);

	const setCookie = await controller.issueSessionCookieHeader();
	assert.ok(setCookie);
	const cookie = setCookie.split(";")[0];
	const session = await controller.readSessionRecordFromCookieHeader(cookie);
	assert.ok(session);
	assert.equal(await controller.revokeSessionFromCookieHeader(cookie), true);
	assert.equal(await controller.revokeSessionFromCookieHeader(cookie), false, "already revoked");

	const expiringSetCookie = await controller.issueSessionCookieHeader();
	assert.ok(expiringSetCookie);
	const expiringCookie = expiringSetCookie.split(";")[0];
	const expiringSession = await controller.readSessionRecordFromCookieHeader(expiringCookie);
	assert.ok(expiringSession);
	const now = Math.floor(Date.now() / 1000);
	await sql("UPDATE owner_sessions SET expires_at = ? WHERE id_hash = ?", [now - 1, expiringSession.idHash]);
	assert.equal(await controller.readSessionRecordFromCookieHeader(expiringCookie), null);
	assert.equal(await controller.revokeSessionFromCookieHeader(expiringCookie), false, "expired");
	const signedOut = await store.readSession(LOOKUP, expiringSession.idHash, now, "sign_out");
	assert.ok(signedOut && signedOut.record.revokedAt !== null, "sign-out still revokes the expired session");
});
