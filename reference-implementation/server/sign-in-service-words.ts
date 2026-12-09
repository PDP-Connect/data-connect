// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The words on the sign-in page's button for the household sign-in service. The page draws the button from this,
 * and the console's pages that tell people what that button says read the same words. No imports, so the console
 * can read it in the browser.
 */
export function continueWithService(label: string): string {
	return `Continue with ${label}`;
}

/** Said of a sign-in service link that no sign-in has proven yet. */
const WAITING = "waiting for their next sign-in";

/** After a sign-in service link that no sign-in has proven yet: on People's sign-in method. */
export const LINK_WAITING = `(${WAITING})`;

/** A sign-in service before the admin has named it, as Settings calls it. */
const UNNAMED_SERVICE = "your sign-in service";

/** The method line for a person with neither a password they can use nor a link to the service. */
export const NO_WAY_IN = "No way to sign in";

/** Why a removed person in the restore window has no Bring back control. */
export const CANT_RESTORE_NO_WAY_IN = "Can’t be brought back: they would have no way to sign in.";

const UNTIL_THEN = "Until then you can bring them back.";

/**
 * A removed person past the restore deadline whose data is not deleted yet, including while a deletion retries: the
 * deadline closes restoration, it does not prove anything was deleted, so no date and no Bring back.
 */
export const REMOVED_WAITING_FOR_DELETION = "The time to bring them back has ended. Their data here is waiting to be deleted.";

function personDataDeleted(when: string): string {
	return `Their data here is deleted ${when}.`;
}

/** The Remove confirmation and the dated roster line describe the same deletion and restore window. */
export const REMOVE_PERSON_RETENTION_WORDS = `${personDataDeleted("in 7 days")} ${UNTIL_THEN}`;

export function removedPersonDateLine(date: string | null, { canRestore, cantRestoreReason, restoreDeadlinePassed }: {
	readonly canRestore: boolean;
	readonly cantRestoreReason?: "no_way_in" | undefined;
	readonly restoreDeadlinePassed?: boolean | undefined;
}): string {
	if (restoreDeadlinePassed === true) return REMOVED_WAITING_FOR_DELETION;
	const deadline = date !== null && restoreDeadlinePassed === false ? personDataDeleted(`on ${date}`) : "";
	const restore = cantRestoreReason === "no_way_in" ? CANT_RESTORE_NO_WAY_IN : canRestore && deadline !== "" ? UNTIL_THEN : "";
	return [deadline, restore].filter(Boolean).join(" ");
}

/** A person's ways in, as People's roster sends them: a password they can sign in with, and their link to the active service. */
export interface SignInWays {
	readonly password: boolean;
	readonly service: "proven" | "waiting" | null;
}

/**
 * The method line on a person's row in People: how they sign in, as one sentence. Only on a server with a sign-in
 * service set up (`service` is its name); where a password is the only way in, no row has one (null). A link no
 * sign-in has proven yet says so inside the sentence, in `waiting`, which follows `words`. The five ruled forms:
 *   Signs in with a password
 *   Signs in with <service>
 *   Signs in with a password or <service>
 *   Signs in with <service> (waiting for their next sign-in)
 *   Signs in with a password (<service> waiting for their next sign-in)
 */
export function signInWay(
	ways: SignInWays | undefined,
	service: string | null | undefined,
): { words: string; waiting: string | null } | null {
	if (service == null || !ways) return null;
	const name = service.trim() || UNNAMED_SERVICE;
	if (ways.password) {
		if (ways.service === "waiting") return { words: "Signs in with a password", waiting: `(${name} ${WAITING})` };
		return { words: ways.service ? `Signs in with a password or ${name}` : "Signs in with a password", waiting: null };
	}
	if (ways.service === "waiting") return { words: `Signs in with ${name}`, waiting: LINK_WAITING };
	if (ways.service) return { words: `Signs in with ${name}`, waiting: null };
	return { words: NO_WAY_IN, waiting: null };
}

/** The method line as one string: the sentence, then any waiting words. */
export function signInWayWords(ways: SignInWays | undefined, service: string | null | undefined): string | null {
	const way = signInWay(ways, service);
	return way ? [way.words, way.waiting].filter(Boolean).join(" ") : null;
}
