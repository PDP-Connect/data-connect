// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The words of the "Forgot password?" page, and of the pages that say the same thing: the sign-in page (its
 * sentences for a password kept elsewhere) and My sign-in (what a reset does). Written once, here; this module
 * has no imports so the console can read it in the browser.
 */
export const FORGOT_PASSWORD_WORDS = {
	title: "Forgot password?",
	stillSignedIn: "A device that is still signed in keeps working. It can’t set a new password without the old one.",
	recoveryCode: "Use your recovery code",
	/** The recovery-code way, in order: this above the form, the new password's help under its field, the effect before the button. */
	recoverWithCode: "Enter your recovery code and choose a new password.",
	newPasswordHelp: (minLength: number) => `At least ${minLength} characters.`,
	resetEffect:
		"This signs you out on every device and ends access for your scripts and tools. Apps you approved keep their access; you can end that under Apps.",
	recoveryCodeFailed: "That recovery code did not work.",
	/** With one person, known to be able to replace their password after signing in with the service. */
	serviceThen: "Then open Settings, then My sign-in, and choose Set a new password.",
	/** With several people, the page does not know who forgot, so it says when the way works, not that it will. */
	serviceIfOffered: (service: string) =>
		`If you also sign in with ${service}, sign in with it, then open Settings, then My sign-in. Choose Set a new password if it is there.`,
	desktop: "Open DataConnect on this computer, then go to Settings and choose My sign-in.",
	environment: "Forgot it? Ask whoever installed DataConnect to set a new one.",
	/** On the sign-in page for one person whose password DataConnect keeps: the link to this page's ways back in. */
	forgotIt: "Forgot it?",
	seeWaysBackIn: "See the ways back in",
	/** On the sign-in page for several people: who to ask for an invitation. */
	needInvite: "Need an invite? Ask the person who manages this DataConnect.",
	cantGetBackIn: "If you can’t get back in",
	whatIsLost:
		"Your records, connections and app approvals here can’t be reached again. Sources you connect again will bring back what those services still keep. Files you uploaded and history a service no longer keeps are gone.",
} as const;
