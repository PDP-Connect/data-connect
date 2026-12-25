// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The server-side way back in for an admin who lost both their password and
 * their recovery code. It runs on the server's own command line, so it needs no
 * sign-in; it refuses anyone who is not an admin, so a person cannot use it to
 * take over another person's sign-in. It ends all of that admin's sessions and
 * owner tokens. It never reads or writes the provider's settings and makes no
 * network request, so it works while the provider is down; an admin with no
 * password yet gets their first one. An admin is found by sign-in name or, when
 * they have none (a person who joined through the provider and was made admin
 * has neither a name nor a password), by person id; they are then given a
 * sign-in name with the password, since the password page cannot find a person
 * without one once several people share the install.
 */

import { createOwnerPasswordVerifier } from "./owner-password-verifier.ts";
import { type OwnerPasswordVerifierStore, readPersonVerifierRevision } from "./stores/owner-password-verifier-store.ts";
import { type PeopleStore, type PersonRecord, SIGN_IN_NAME_PATTERN } from "./stores/people-store.ts";

type AdminResetRefusal =
	| "not_admin"
	| "unknown_person"
	| "sign_in_name_needed"
	| "sign_in_name_invalid"
	| "sign_in_name_taken"
	| "already_named"
	| "changed_meanwhile";

const REFUSALS: Record<AdminResetRefusal, string> = {
	not_admin: "That person is not an admin. Only an admin's sign-in can be reset from the server.",
	unknown_person: "No person with that sign-in name or person id.",
	sign_in_name_needed: "That admin has no sign-in name yet, and the sign-in page cannot find a person without one. Give one with --new-sign-in-name.",
	sign_in_name_invalid: "A sign-in name is 2 to 32 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.",
	sign_in_name_taken: "That sign-in name is taken.",
	already_named: "That person already has a sign-in name; a new one is only given to an admin who has none.",
	changed_meanwhile: "That person is no longer an active admin, or their password changed, while the reset ran. Nothing was written.",
};

export class AdminResetRefusedError extends Error {
	readonly reason: AdminResetRefusal;
	constructor(reason: AdminResetRefusal) {
		super(REFUSALS[reason]);
		this.reason = reason;
	}
}

/**
 * The way back in for the install's first admin while the server's environment holds their password: a recovery code
 * that lets one browser sign in, however many attempts others make. It leaves their password and sessions alone.
 */
export async function giveAdminRecoveryCode(people: PeopleStore, person: PersonRecord, recoveryCodeHash: string): Promise<void> {
	if (person.removedAt !== null || person.pausedAt !== null) throw new AdminResetRefusedError("unknown_person");
	if (!person.isAdmin) throw new AdminResetRefusedError("not_admin");
	await people.setRecoveryCodeHash(person.subjectId, recoveryCodeHash);
}

export async function resetAdminPassword(input: {
	readonly installOwnerSubjectId: string;
	readonly newPassword: string;
	readonly passwordStore: OwnerPasswordVerifierStore;
	readonly people: PeopleStore;
	/** Omit both to reset the install's first admin (the single-person case). */
	readonly signInName?: string | undefined;
	/** The admin the caller already found by person id, for an admin with no sign-in name. Wins over `signInName`. */
	readonly person?: PersonRecord | undefined;
	/** The sign-in name to give an admin who has none. Required then, refused otherwise. */
	readonly newSignInName?: string | undefined;
	/** The hash of a recovery code that replaces the person's own. */
	readonly newRecoveryCodeHash?: string | undefined;
}): Promise<PersonRecord> {
	const person = input.person
		? (await input.people.findBySubject(input.person.subjectId))
		: input.signInName
			? await input.people.findBySignInName(input.signInName.trim().toLowerCase())
			: await input.people.findBySubject(input.installOwnerSubjectId);
	if (!person || person.removedAt !== null || person.pausedAt !== null) throw new AdminResetRefusedError("unknown_person");
	// The password the reset is decided on: one the person changes meanwhile is theirs, and is not overwritten.
	const expectedRevision = await readPersonVerifierRevision(person.subjectId);
	if (!person.isAdmin) throw new AdminResetRefusedError("not_admin");
	const newSignInName = input.newSignInName?.trim().toLowerCase();
	if (newSignInName !== undefined) {
		if (person.signInName !== null) throw new AdminResetRefusedError("already_named");
		if (!SIGN_IN_NAME_PATTERN.test(newSignInName)) throw new AdminResetRefusedError("sign_in_name_invalid");
	}
	// An admin who only ever signed in through the provider has no password yet; this gives them one,
	// which is the way back in while the provider is down. The install's first admin keeps the
	// environment or desktop password as its authority, so it is never given a second one here.
	const firstPassword = !person.hasVerifier && person.subjectId !== input.installOwnerSubjectId;
	// An admin with no name is given one with the password. Once several people share the install the password
	// page finds nobody without one, so a password alone would be no use.
	if (person.signInName === null && newSignInName === undefined && (await input.people.count()) > 1) {
		throw new AdminResetRefusedError("sign_in_name_needed");
	}
	// The write checks again, in its own transaction, that the person is still an active admin with the same password:
	// a household that demoted, paused or removed them since they were chosen, or a password they changed, is not
	// overridden.
	const written = await input.passwordStore.resetAdminCredential({
		person,
		verifier: await createOwnerPasswordVerifier(input.newPassword),
		firstPassword,
		expectedRevision,
		signInName: newSignInName,
		recoveryCodeHash: input.newRecoveryCodeHash,
	});
	if (written === "sign_in_name_taken") throw new AdminResetRefusedError("sign_in_name_taken");
	if (written === "changed") throw new AdminResetRefusedError("changed_meanwhile");
	return person;
}
