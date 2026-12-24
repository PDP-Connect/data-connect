// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Upgrading an install that already has an owner:
 *
 * - the owner becomes person #1 and an admin, keeping their subject and
 *   password, and an upgrade that stops half way is rolled back and finishes
 *   on the next start;
 * - the install's owner is decided once: a later start under another subject,
 *   or after the owner is gone, is refused instead of making a second admin;
 * - the first-invite check lets the admin pick their sign-in name, confirms
 *   that everything on the install is theirs, and only then records that
 *   inviting is allowed, all in one transaction. Stopping part way leaves
 *   nothing behind;
 * - the server-side reset works for an admin and refuses everyone else.
 *
 * Run on SQLite and, when a PostgreSQL listener is given, on PostgreSQL. The
 * first-invite journey on a whole install is in `people-first-invite.test.ts`.
 */

import assert from "node:assert/strict";

import { closeDb, getDb, initDb } from "../server/db.ts";
import {
	createOwnerPasswordVerifier,
	verifyOwnerPassword,
} from "../server/owner-password-verifier.ts";
import {
	AdminResetRefusedError,
	resetAdminPassword,
} from "../server/people-admin-reset.ts";
import { runFirstInviteCheck } from "../server/people-upgrade.ts";
import {
	bootstrapPostgresSchema,
	isPostgresStorageBackend,
	postgresQuery,
} from "../server/postgres-storage.ts";
import {
	createOwnerPasswordVerifierStore,
	readPersonSignInState,
	setOwnerPassword,
} from "../server/stores/owner-password-verifier-store.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import {
	createPeopleStore,
	InstallOwnerMismatchError,
} from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

async function adminOf(people: ReturnType<typeof createPeopleStore>) {
	const admin = await people.findBySubject("owner_local");
	assert.ok(admin, "the install owner is a person");
	return admin;
}

async function exec(sql: string, params: unknown[] = []): Promise<void> {
	if (isPostgresStorageBackend()) {
		let index = 0;
		await postgresQuery(
			sql.replace(/\?/gu, () => `$${++index}`),
			params,
		);
		return;
	}
	getDb()
		.prepare(sql)
		.run(...params);
}

async function rows<T extends Record<string, unknown>>(
	sql: string,
): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

async function seedLegacyVerifier(): Promise<void> {
	const verifier = await createOwnerPasswordVerifier(
		"the password this owner already had",
	);
	await exec(
		"INSERT INTO owner_password_verifier(singleton, verifier_json, created_at, updated_at) VALUES(1, ?, 1, 1)",
		[JSON.stringify(verifier)],
	);
}

eachBackend(
	"the existing owner becomes person #1 and an admin, keeping their subject and password",
	async () => {
		await seedLegacyVerifier();
		const people = createPeopleStore();
		const owner = await people.adoptInstallOwner("my_existing_subject");
		assert.equal(owner.subjectId, "my_existing_subject");
		assert.equal(owner.isAdmin, true);
		assert.equal(owner.hasVerifier, true);
		assert.equal(await people.count(), 1);
		const stored = await createOwnerPasswordVerifierStore(
			"my_existing_subject",
		).read();
		assert.ok(stored);
		assert.equal(
			await verifyOwnerPassword("the password this owner already had", stored),
			true,
		);
		assert.deepEqual(await rows("SELECT * FROM owner_password_verifier"), []);
		// Doing it again changes nothing.
		const again = await people.adoptInstallOwner("my_existing_subject");
		assert.equal(again.personId, owner.personId);
		assert.equal(await people.count(), 1);
	},
);

eachBackend(
	"people from before known browsers were kept start at revision 0, and signing out raises it",
	async () => {
		const owner = await createPeopleStore().adoptInstallOwner("owner_local");
		const revision = async () => (await readPersonSignInState(owner)).knownBrowserRevision;
		await exec("ALTER TABLE people DROP COLUMN known_browser_revision");
		await assert.rejects(revision);
		for (const expected of [0, 1]) {
			if (isPostgresStorageBackend()) await bootstrapPostgresSchema();
			else {
				const [file] = await rows<{ file: string }>("SELECT file FROM pragma_database_list WHERE name = 'main'");
				assert.ok(file?.file);
				closeDb();
				initDb(file.file);
			}
			assert.equal(await revision(), expected, "a later start keeps it");
			await getOwnerSessionStore().revokeAllSessions("owner_local", 1);
			assert.equal(await revision(), expected + 1);
		}
	},
);

eachBackend(
	"an install with no password yet still gets person #1, with no password",
	async () => {
		const owner = await createPeopleStore().adoptInstallOwner("owner_local");
		assert.equal(owner.isAdmin, true);
		assert.equal(owner.hasVerifier, false);
	},
);

eachBackend(
	"a restart under the same owner changes nothing; another subject, or a deleted owner, is refused",
	async () => {
		const people = createPeopleStore();
		const first = await people.adoptInstallOwner("owner_local");
		assert.equal(await people.readAdoptedSubject(), "owner_local");
		// Restart: same subject.
		assert.equal(
			(await people.adoptInstallOwner("owner_local")).personId,
			first.personId,
		);

		// Mismatch: the configuration now names someone else. No second admin.
		await assert.rejects(
			people.adoptInstallOwner("some_other_subject"),
			(error: unknown) =>
				error instanceof InstallOwnerMismatchError &&
				/owner_local/u.test(error.message) &&
				/some_other_subject/u.test(error.message) &&
				/reset-owner-password/u.test(error.message),
		);
		assert.equal(await people.count(), 1, "no second person was created");
		assert.equal(await people.findBySubject("some_other_subject"), null);

		// Deletion: the owner's person is gone. It is not quietly recreated.
		await exec("DELETE FROM people WHERE subject_id = ?", ["owner_local"]);
		await assert.rejects(
			people.adoptInstallOwner("owner_local"),
			InstallOwnerMismatchError,
		);
		assert.equal(await people.count(), 0, "the owner was not recreated");
	},
);

eachBackend(
	"a legacy install whose data belongs to one subject refuses a differently configured owner, and keeps its password",
	async () => {
		await seedLegacyVerifier();
		const people = createPeopleStore();
		await people.adoptInstallOwner("owner_local");
		await assert.rejects(
			people.adoptInstallOwner("owner_c"),
			InstallOwnerMismatchError,
		);
		const stored = await createOwnerPasswordVerifierStore("owner_local").read();
		assert.ok(stored, "the owner's password stayed with the owner");
		assert.equal(await createOwnerPasswordVerifierStore("owner_c").read(), null);
	},
);

eachBackend(
	"the admin reset finds the install owner by the adopted subject even when the configuration is wrong",
	async () => {
		const people = createPeopleStore();
		await people.adoptInstallOwner("owner_local");
		assert.equal(await people.readAdoptedSubject(), "owner_local");
	},
);

eachBackend(
	"an upgrade killed part way rolls back and the next start finishes it",
	async () => {
		await seedLegacyVerifier();
		const people = createPeopleStore();
		for (const step of [
			"person_inserted",
			"legacy_verifier_removed",
		] as const) {
			await assert.rejects(
				people.adoptInstallOwner("owner_local", {
					checkpoint(reached) {
						if (reached === step) throw new Error(`killed after ${step}`);
					},
				}),
				new RegExp(`killed after ${step}`, "u"),
			);
			assert.equal(
				await people.count(),
				0,
				`nobody was half-created (${step})`,
			);
			assert.equal(
				(await rows("SELECT singleton FROM owner_password_verifier")).length,
				1,
				`the old password was not lost (${step})`,
			);
		}
		const owner = await people.adoptInstallOwner("owner_local");
		assert.equal(owner.hasVerifier, true);
		assert.equal(
			(await rows("SELECT singleton FROM owner_password_verifier")).length,
			0,
		);
	},
);

eachBackend(
	"the first-invite check stops between steps and rolls everything back; running it again finishes",
	async () => {
		const people = createPeopleStore();
		const admin = await people.adoptInstallOwner("owner_local");
		for (const step of ["name_saved", "checked"] as const) {
			await assert.rejects(
				runFirstInviteCheck(people, admin, "ada", {
					checkpoint(reached) {
						if (reached === step) throw new Error(`killed after ${step}`);
					},
				}),
				new RegExp(`killed after ${step}`, "u"),
			);
			assert.equal(
				await people.readInvitingAllowedAt(),
				null,
				`inviting is not on after a stop at ${step}`,
			);
			assert.equal(
				(await people.findBySubject("owner_local"))?.signInName,
				null,
				`the name was rolled back too (${step})`,
			);
		}
		const resumed = await runFirstInviteCheck(
			people,
			await adminOf(people),
			"ada",
		);
		assert.equal(resumed.kind, "ok");
		assert.ok(
			await people.readInvitingAllowedAt(),
			"the finished run records it",
		);
		assert.equal(
			(await people.findBySubject("owner_local"))?.signInName,
			"ada",
		);
	},
);

eachBackend(
	"the first-invite check refuses a sign-in name another person has, and a changed name after it passed",
	async () => {
		const people = createPeopleStore();
		const admin = await people.adoptInstallOwner("owner_local");
		await people.createPerson({
			isAdmin: false,
			name: "Other",
			signInName: "bea",
			subjectId: "owner_b",
			verifier: null,
		});
		assert.deepEqual(await runFirstInviteCheck(people, admin, "bea"), {
			kind: "name_taken",
		});
		assert.equal(await people.readInvitingAllowedAt(), null);
		const first = await runFirstInviteCheck(people, admin, "ada");
		assert.equal(first.kind, "ok");
		const fresh = await adminOf(people);
		assert.deepEqual(await runFirstInviteCheck(people, fresh, "someone-new"), {
			kind: "name_locked",
		});
	},
);

eachBackend(
	"the server reset works for an admin, ends their sessions, and refuses everyone else",
	async () => {
		const people = createPeopleStore();
		await people.adoptInstallOwner("owner_local");
		await setOwnerPassword(
			createOwnerPasswordVerifierStore("owner_local"),
			"the first admin's old password",
		);
		await people.setSignInName("owner_local", "ada");
		await people.createPerson({
			isAdmin: false,
			name: "B",
			signInName: "bea",
			subjectId: "owner_b",
			verifier: await createOwnerPasswordVerifier("bea has her own password"),
		});
		await people.createPerson({
			isAdmin: true,
			name: "Second admin",
			signInName: "cy",
			subjectId: "owner_c",
			verifier: await createOwnerPasswordVerifier("cy has his own password"),
		});
		const passwordStore = createOwnerPasswordVerifierStore("owner_local");
		const sessions = getOwnerSessionStore();
		const now = Math.floor(Date.now() / 1000);
		const session = (idHash: string, sub: string) => ({
			deviceKey: idHash,
			exp: now + 3600,
			iat: now,
			idHash,
			ipAddress: null,
			label: "x",
			lastSeenAt: now,
			publicId: `pub-${idHash}`,
			revokedAt: null,
			sub,
			userAgent: null,
		});
		await sessions.createSession(session("a1", "owner_local"));
		await sessions.createSession(session("b1", "owner_b"));

		const base = {
			installOwnerSubjectId: "owner_local",
			passwordStore,
			people,
		};
		await assert.rejects(
			resetAdminPassword({
				...base,
				newPassword: "a password chosen by a non-admin",
				signInName: "bea",
			}),
			(error: unknown) =>
				error instanceof AdminResetRefusedError && error.reason === "not_admin",
		);
		await assert.rejects(
			resetAdminPassword({
				...base,
				newPassword: "a password for a name nobody has",
				signInName: "nobody",
			}),
			(error: unknown) =>
				error instanceof AdminResetRefusedError &&
				error.reason === "unknown_person",
		);
		assert.equal(
			(await sessions.listSessions("owner_b", now)).length,
			1,
			"the refusal ended nothing",
		);
		const bStored = await createOwnerPasswordVerifierStore("owner_b").read();
		assert.ok(bStored);
		assert.equal(
			await verifyOwnerPassword("bea has her own password", bStored),
			true,
			"B's password is untouched",
		);

		// A named admin, then the first admin with no name.
		await resetAdminPassword({
			...base,
			newPassword: "cy chose this after the reset",
			signInName: "CY",
		});
		const cStored = await createOwnerPasswordVerifierStore("owner_c").read();
		assert.ok(cStored);
		assert.equal(
			await verifyOwnerPassword("cy chose this after the reset", cStored),
			true,
		);

		await resetAdminPassword({
			...base,
			newPassword: "the first admin chose this one",
		});
		const aStored = await passwordStore.read();
		assert.ok(aStored);
		assert.equal(
			await verifyOwnerPassword("the first admin chose this one", aStored),
			true,
		);
		assert.deepEqual(
			await sessions.listSessions("owner_local", now),
			[],
			"the admin's sessions ended",
		);
		assert.equal(
			(await sessions.listSessions("owner_b", now)).length,
			1,
			"B's session did not",
		);
	},
);

// An install that ran the first slice has its owner as a person but never wrote
// down who adopted the install. Make that state by hand.
async function forgetAdoption(): Promise<void> {
	await exec("UPDATE people_install_state SET adopted_subject_id = NULL");
	assert.equal(await createPeopleStore().readAdoptedSubject(), null);
}

eachBackend(
	"an install from before adoption was recorded: the owner stays person #1 and the adoption is written down",
	async () => {
		await seedLegacyVerifier();
		const people = createPeopleStore();
		const owner = await people.adoptInstallOwner("owner_local");
		await forgetAdoption();

		const again = await people.adoptInstallOwner("owner_local");
		assert.equal(again.personId, owner.personId, "same person, none added");
		assert.equal(await people.count(), 1);
		assert.equal(await people.readAdoptedSubject(), "owner_local");
		assert.equal(again.hasVerifier, true, "their password is untouched");
	},
);

eachBackend(
	"an install from before adoption was recorded: a start under a subject that is not one of the people is refused",
	async () => {
		const people = createPeopleStore();
		await people.adoptInstallOwner("owner_local");
		await forgetAdoption();

		await assert.rejects(
			people.adoptInstallOwner("someone_else"),
			InstallOwnerMismatchError,
		);
		assert.equal(await people.count(), 1, "no second admin was made");
		assert.equal(await people.readAdoptedSubject(), null, "nothing was recorded");
	},
);

// The install already holds data under one owner. A start under a different configured subject must not
// give the owner an empty install, move their password away, or lock the old subject out.
async function seedDataOf(subject: string): Promise<void> {
	await exec(
		"INSERT INTO owner_show_on_today_preferences(owner_subject_id, connection_id, stream, show_on_today) VALUES(?, 'conn_1', 'posts', ?)",
		[subject, isPostgresStorageBackend() ? true : 1],
	);
}

async function installRows() {
	return {
		people: await rows("SELECT * FROM people"),
		install: await rows("SELECT * FROM people_install_state"),
		verifier: await rows("SELECT * FROM owner_password_verifier"),
		data: await rows("SELECT * FROM owner_show_on_today_preferences"),
	};
}

eachBackend("an install whose data is under the configured subject is adopted as before", async () => {
	await seedLegacyVerifier();
	await seedDataOf("my_existing_subject");
	const owner = await createPeopleStore().adoptInstallOwner("my_existing_subject");
	assert.equal(owner.subjectId, "my_existing_subject");
	assert.equal(owner.hasVerifier, true, "their password moved with them");
	assert.deepEqual(await rows("SELECT * FROM owner_password_verifier"), []);
});

eachBackend("an install with no data under any subject is adopted under whatever subject is configured", async () => {
	await seedLegacyVerifier();
	const owner = await createPeopleStore().adoptInstallOwner("brand_new_subject");
	assert.equal(owner.subjectId, "brand_new_subject");
	assert.equal(owner.hasVerifier, true);
});

eachBackend(
	"data under a different subject is refused, naming both subjects, and every row is left as it was",
	async () => {
		await seedLegacyVerifier();
		await seedDataOf("the_real_owner");
		const before = await installRows();
		const people = createPeopleStore();

		await assert.rejects(
			people.adoptInstallOwner("a_changed_subject"),
			(error: unknown) =>
				error instanceof InstallOwnerMismatchError &&
				error.message.includes('"the_real_owner"') &&
				error.message.includes('"a_changed_subject"') &&
				error.message.includes("PDPP_OWNER_SUBJECT_ID"),
		);

		assert.deepEqual(await installRows(), before, "no person, no verifier move, no adoption record");
		assert.equal(await people.count(), 0);
		assert.equal(await people.readAdoptedSubject(), null);
	},
);

eachBackend("after a refused start, a start under the data's own subject adopts and keeps the password", async () => {
	await seedLegacyVerifier();
	await seedDataOf("the_real_owner");
	const people = createPeopleStore();
	await assert.rejects(people.adoptInstallOwner("a_changed_subject"), InstallOwnerMismatchError);

	const owner = await people.adoptInstallOwner("the_real_owner");
	assert.equal(owner.subjectId, "the_real_owner");
	assert.equal(owner.hasVerifier, true, "the old password was not lost to the refused start");
	assert.equal(await people.readAdoptedSubject(), "the_real_owner");
	assert.equal(await people.count(), 1);
});
