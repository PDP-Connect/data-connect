// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The server-side way back in for an admin who lost both their password and
 * their recovery code. It runs on the server's own command line, so it needs no
 * sign-in; it refuses anyone who is not an admin, so a person cannot use it to
 * take over another person's sign-in. It ends all of that admin's sessions and
 * owner tokens. It never reads or writes the provider's settings and makes no
 * network request, so it works while the provider is down; an admin with no
 * password yet gets their first one.
 */

import { createOwnerPasswordVerifier } from "./owner-password-verifier.ts";
import type { OwnerPasswordVerifierStore } from "./stores/owner-password-verifier-store.ts";
import type { PeopleStore, PersonRecord } from "./stores/people-store.ts";

export class AdminResetRefusedError extends Error {
	readonly reason: "not_admin" | "unknown_person";
	constructor(reason: "not_admin" | "unknown_person") {
		super(
			reason === "not_admin"
				? "That person is not an admin. Only an admin's sign-in can be reset from the server."
				: "No person with that sign-in name.",
		);
		this.reason = reason;
	}
}

export async function resetAdminPassword(input: {
	readonly installOwnerSubjectId: string;
	readonly newPassword: string;
	readonly passwordStore: OwnerPasswordVerifierStore;
	readonly people: PeopleStore;
	/** Omit to reset the install's first admin (the single-person case). */
	readonly signInName?: string | undefined;
}): Promise<PersonRecord> {
	const person = input.signInName
		? await input.people.findBySignInName(input.signInName.trim().toLowerCase())
		: await input.people.findBySubject(input.installOwnerSubjectId);
	if (!person || person.removedAt !== null || person.pausedAt !== null) throw new AdminResetRefusedError("unknown_person");
	if (!person.isAdmin) throw new AdminResetRefusedError("not_admin");
	// An admin who only ever signed in through the provider has no password yet; this gives them one,
	// which is the way back in while the provider is down. The install's first admin keeps the
	// environment or desktop password as its authority, so it is never given a second one here.
	const firstPassword = !person.hasVerifier && person.subjectId !== input.installOwnerSubjectId;
	const changed = await input.passwordStore.writeAndRevokeAccess(
		await createOwnerPasswordVerifier(input.newPassword),
		person.subjectId,
		null,
		undefined,
		firstPassword,
	);
	if (!changed) throw new Error("The password could not be changed.");
	return person;
}
