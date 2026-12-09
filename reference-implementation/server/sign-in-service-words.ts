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

/** Beside a sign-in service link that no sign-in has proven yet: on People's sign-in method and beside the email. */
export const LINK_WAITING = "(waiting for their next sign-in)";

/** A sign-in service before the admin has named it, as Settings calls it. */
const UNNAMED_SERVICE = "your sign-in service";

/** The method line for a person with neither a password they can use nor a link to the service. Awaiting the design lead's words. */
export const NO_WAY_IN = "No way to sign in";

/** A person's ways in, as People's roster sends them: a password they can sign in with, and their link to the active service. */
export interface SignInWays {
	readonly password: boolean;
	readonly service: "proven" | "waiting" | null;
}

/**
 * The method line on a person's row in People: how they sign in, as one sentence. Only on a server with a sign-in
 * service set up (`service` is its name); where a password is the only way in, no row has one (null). A link no
 * sign-in has proven yet says so inside the sentence, after the service it waits on (`waiting`).
 */
export function signInWay(
	ways: SignInWays | undefined,
	service: string | null | undefined,
): { words: string; waiting: string | null } | null {
	if (service == null || !ways) return null;
	const options = [ways.password ? "a password" : null, ways.service ? service.trim() || UNNAMED_SERVICE : null]
		.filter((option): option is string => option !== null);
	if (options.length === 0) return { words: NO_WAY_IN, waiting: null };
	return { words: `Signs in with ${options.join(" or ")}`, waiting: ways.service === "waiting" ? LINK_WAITING : null };
}

/** The method line as one string: the sentence, then any waiting words. */
export function signInWayWords(ways: SignInWays | undefined, service: string | null | undefined): string | null {
	const way = signInWay(ways, service);
	return way ? [way.words, way.waiting].filter(Boolean).join(" ") : null;
}
