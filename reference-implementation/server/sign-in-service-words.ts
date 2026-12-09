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
