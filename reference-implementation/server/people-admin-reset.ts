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
import { type OwnerPasswordVerifierStore, SignInNameTakenError } from "./stores/owner-password-verifier-store.ts";
import { type PeopleStore, type PersonRecord, SIGN_IN_NAME_PATTERN } from "./stores/people-store.ts";

type AdminResetRefusal =
	| "not_admin"
	| "unknown_person"
	| "sign_in_name_needed"
	| "sign_in_name_invalid"
	| "sign_in_name_taken"
	| "already_named";

const REFUSALS: Record<AdminResetRefusal, string> = {
	not_admin: "That person is not an admin. Only an admin's sign-in can be reset from the server.",
	unknown_person: "No person with that sign-in name or person id.",
	sign_in_name_needed: "That admin has no sign-in name yet, and the sign-in page cannot find a person without one. Give one with --new-sign-in-name.",
	sign_in_name_invalid: "A sign-in name is 2 to 32 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.",
	sign_in_name_taken: "That sign-in name is taken.",
	already_named: "That person already has a sign-in name; a new one is only given to an admin who has none.",
};

export class AdminResetRefusedError extends Error {
	readonly reason: AdminResetRefusal;
	constructor(reason: AdminResetRefusal) {
		super(REFUSALS[reason]);
		this.reason = reason;
	}
}

export async function resetAdminPassword(input: {
	readonly installOwnerSubjectId: string;
	readonly newPassword: string;
	readonly passwordStore: OwnerPasswordVerifierStore;
	readonly people: PeopleStore;
	/** Omit both to reset the install's first admin (the single-person case). */
	readonly signInName?: string | undefined;
	/** The person's id, for an admin with no sign-in name. */
	readonly personId?: string | undefined;
	/** The sign-in name to give an admin who has none. Required then, refused otherwise. */
	readonly newSignInName?: string | undefined;
}): Promise<PersonRecord> {
	const personId = input.personId?.trim();
	const person = personId
		? (await input.people.list()).find((candidate) => candidate.personId === personId) ?? null
		: input.signInName
			? await input.people.findBySignInName(input.signInName.trim().toLowerCase())
			: await input.people.findBySubject(input.installOwnerSubjectId);
	if (!person || person.removedAt !== null || person.pausedAt !== null) throw new AdminResetRefusedError("unknown_person");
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
	if (newSignInName !== undefined && !firstPassword) throw new AdminResetRefusedError("already_named");
	// An admin with no password and no name is given both together. Without a name the password would be no use here.
	if (firstPassword && person.signInName === null && newSignInName === undefined && (await input.people.count()) > 1) {
		throw new AdminResetRefusedError("sign_in_name_needed");
	}
	const changed = await input.passwordStore.writeAndRevokeAccess(
		await createOwnerPasswordVerifier(input.newPassword),
		person.subjectId,
		null,
		undefined,
		firstPassword,
		firstPassword && person.signInName === null ? newSignInName : undefined,
	).catch((error: unknown) => {
		throw error instanceof SignInNameTakenError ? new AdminResetRefusedError("sign_in_name_taken") : error;
	});
	if (!changed) throw new Error("The password could not be changed.");
	return person;
}
