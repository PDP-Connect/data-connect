// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The words of the "Forgot password?" page, and of the pages that say the same thing: the sign-in page (its
 * sentences for a password kept elsewhere) and My sign-in (what a reset does). Written once, here; this module
 * has no imports so the console can read it in the browser.
 */
/**
 * What a page calls the person who can help, in one place. The name where the page knows it (the person who invited
 * you, or the other person on a help link); otherwise "an admin", the word on the badge in People. `start` is for
 * the beginning of a sentence.
 */
export function adminName(name?: string | null, start = false): string {
	const known = name?.trim();
	if (known) return known;
	return start ? "An admin" : "an admin";
}

export const ADMIN_HELP_SETTING_LABEL = "Let an admin help me get back in";

export const FORGOT_PASSWORD_WORDS = {
	title: "Forgot password?",
	stillSignedIn: "A device that is still signed in keeps working. It can’t set a new password without the old one.",
	recoveryCode: "Use your recovery code",
	/** The recovery-code way, in order: this above the form, the new password's help under its field, the effect before the button. */
	recoverWithCode: "Enter your recovery code and choose a new password.",
	resetEffect:
		"This signs you out on every device and ends access for your scripts and tools. Apps you approved keep their access; you can end that under Apps.",
	/** The code way for a password kept in the server's settings: the code opens the sign-in page for this browser. */
	oneTimeCode: "Use a one-time code",
	signInWithCode: "Enter the one-time code from the computer this server runs on. You can then sign in with your password, also when there were too many attempts.",
	/** With several people, the page does not know whose password is kept where. */
	oneTimeCodeHere: "If your password is set where DataConnect was installed, enter the one-time code from there and leave the new password empty.",
	recoveryCodeFailed: "That recovery code did not work.",
	/** With one person, known to be able to replace their password after signing in with the service. */
	serviceThen: "Then open Settings, then My sign-in, and choose Set a new password.",
	/** With several people, the page does not know who forgot, so it says when the way works, not that it will. */
	serviceIfOffered: (service: string) =>
		`If you also sign in with ${service}, sign in with it, then open Settings, then My sign-in. Choose Set a new password if it is there.`,
	desktop: "Open DataConnect on this computer, then go to Settings and choose My sign-in.",
	/** With one person, whose password is set outside DataConnect (in the install's own settings). */
	environment: "Forgot it? The password is set where DataConnect was installed. Change it there.",
	/** On the sign-in page for one person whose password DataConnect keeps: the link to this page's ways back in. */
	forgotIt: "Forgot it?",
	seeWaysBackIn: "See the ways back in",
	/** On the sign-in page for several people: who to ask for an invitation. */
	needInvite: `Need an invite? Ask ${adminName()}.`,
	/** With one person, whose password DataConnect keeps on a server: that server can always set a new one. */
	runThisServer: "If you run this server",
	resetOnServer: "You can set a new password on the computer it runs on. Your records, connections and app approvals stay.",
	resetOnServerGuide: "See how in the server setup guide",
	resetOnServerGuideHref: "https://github.com/PDP-Connect/data-connect/blob/main/deploy/docker/README.md#lost-password",
	/** The same, for a password set in the server's settings. */
	codeOnServer: "On the computer it runs on, you can change the password in the server’s settings, or get a one-time code for this page. Your records, connections and app approvals stay.",
	cantGetBackIn: "If you can’t get back in",
	/** With several people: the server's guide has a way back for an admin, so this comes before what is lost. */
	askWhoRunsServer:
		"Ask the person who runs this server first. If you are an admin, they can set a new password for you there. Your records, connections and app approvals stay.",
	ifThatIsNotPossible: "If that is not possible:",
	whatIsLost:
		"Your records, connections and app approvals here can’t be reached again. Sources you connect again will bring back what those services still keep. Files you uploaded and history a service no longer keeps are gone.",
} as const;
