// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Routes for a person's own way back in, and for the admin's first-invite
 * check. Mounted by `createOwnerAuthPlaceholder`, which supplies the
 * sign-in, CSRF and throttle pieces so there is one place that decides who is
 * signed in.
 *
 *   GET  /owner/recover                    the "Forgot password?" page
 *   POST /owner/recover                    recovery code + new password; ends that person's sessions and tokens
 *   POST /owner/recovery-code              signed in + current password: make a new recovery code, shown once
 *   GET  /owner/me/name                    your own name, where it came from, and the sign-in service's name for you
 *   POST /owner/me/name                    signed in (or the only person, with sign-in off): change your own name; takes no person id
 *   POST /owner/me/name/use-service        go back to the sign-in service's name; takes no person id
 *   GET  /owner/people/first-invite        has the first-invite check passed?
 *   POST /owner/people/first-invite        pick the admin's sign-in name, run the check, record the result; with onlyIfUnnamed, the name is saved only while they have none
 *
 * Admin help getting back in (people-sign-in-help.ts), only for a person who turned it on:
 *   GET  /owner/sign-in-help                    the signed-in person's own choice and notice
 *   POST /owner/sign-in-help                    turn it on (current password) or off
 *   POST /owner/sign-in-help/notice/dismiss     dismiss the "reset your sign-in" notice
 *   GET  /owner/sign-in-help/activity           links the signed-in person made, or that were for them
 *   POST /owner/people/:personId/sign-in-help   admin: make a one-use link for that person
 *   POST /owner/sign-in-help/preview            is this link still usable?
 *   POST /owner/sign-in-help/use                link + new password; ends that person's sessions and tokens
 *   POST /owner/people/claim-unowned       "Make them mine": give the only person ever here what names no person, then check again
 */

import { createHash } from "node:crypto";
import { UNNAMED_ACCOUNT_LABEL } from "@pdpp/display";
import { DAY_COOKIE, personDate, personDateSettings, TIME_ZONE_COOKIE } from "@pdpp/display/date-words";
import { LINK_WAITING, NO_WAY_IN, removedPersonDateLine } from "./sign-in-service-words.ts";
import { NEW_PASSWORD_TOO_SHORT } from "@pdpp/display/new-password";
import {
	escapeHtml,
	readHostedThemeChoiceFromCookieHeader,
	renderHostedDocument,
	renderNewPasswordField,
	renderPageIntro,
} from "./hosted-ui.ts";
import { adminName, ADMIN_HELP_SETTING_LABEL, FORGOT_PASSWORD_WORDS } from "./forgot-password-words.ts";
import type { InstanceIdentity } from "./instance-identity.ts";
import { renderCsrfHiddenField } from "./owner-csrf.ts";
import { recoveryKitScope } from "./routes/owner-recovery-kit.ts";
import type { SignInLimiter } from "./owner-auth.ts";
import {
	isBlockedOwnerPassword,
	OWNER_PASSWORD_TOO_COMMON_MESSAGE,
} from "./owner-password-blocklist.ts";
import {
	createOwnerPasswordVerifier,
	OWNER_PASSWORD_MIN_LENGTH,
} from "./owner-password-verifier.ts";
import {
	generateRecoveryCode,
	hashRecoveryCode,
} from "./owner-recovery-code.ts";
import { type OwnerSessionPayload, parseCookieHeader } from "./owner-session.ts";
import { fenceGaveUp } from "./people-fence-retry.ts";
import {
	dismissSignInHelpNotice,
	issueSignInHelpLink,
	newSignInHelpDeviceSecret,
	type HelpBrowser,
	type NotThisBrowser,
	OTHER_BROWSER,
	listPeopleWhoCanBeHelped,
	listSignInHelpActivity,
	previewSignInHelpLink,
	readSignInHelp,
	setSignInHelp,
	useSignInHelpLink,
} from "./people-sign-in-help.ts";
import { claimUnassigned, runFirstInviteCheck } from "./people-upgrade.ts";
import { READS_THROUGH_READ_AUTHORITY, type ReadAuthority, type ReadAuthorityDeps, readAuthorityMiddleware } from "./read-authority.ts";
import { type PersonScope, personScopeFromCheckedSubject, systemScope } from "./person-scope.ts";
import { listPersonRetainedBytes, readPeopleStorageSnapshot } from "./retained-size-read-model.ts";
import { listJoinedByRule, markJoinsNoticed } from "./stores/people-admission-store.ts";
import { isPersonLinkedToActiveOidc, listActiveOidcSubjects, readLinkedServiceName, readOidcConfig, readServicePicture, useOwnServiceName } from "./stores/people-oidc-store.ts";
import {
	cancelPeopleInvite,
	changePersonAccess,
	createPeopleInvite,
	INVALID_PERSON_NAME_MESSAGE,
	canSignInWhenRestored,
	canSignInWithPassword,
	isActivePerson,
	INVITE_IDEMPOTENCY_KEY_PATTERN,
	listPeopleInvites,
	PERSON_REMOVAL_RETENTION_SECONDS,
	type PeopleStore,
	type PersonAccessAction,
	type PersonRecord,
	personDisplayName,
	personNameFromInput,
	previewPeopleInvite,
	redeemPeopleInvite,
	SIGN_IN_NAME_PATTERN,
	setPersonAdmin,
} from "./stores/people-store.ts";

interface Req {
	readonly body?: Record<string, unknown>;
	readonly headers: Record<string, string | undefined>;
	readonly params?: Record<string, string | undefined>;
	readonly query?: Record<string, unknown>;
	readAuthority?: ReadAuthority;
}
interface Res {
	end: () => void;
	json: (body: Record<string, unknown>) => Res;
	send: (body: string) => Res;
	sendNotFound: () => Res;
	setHeader: (name: string, value: string | string[]) => Res;
	status: (code: number) => Res;
}
interface Route<R, S> {
	(path: string, handler: (req: R, res: S) => unknown): void;
	(path: string, middleware: (req: R, res: S, next: () => void) => unknown, handler: (req: R, res: S) => unknown): void;
}

export interface PeopleRouteApp<R, S> {
	get: Route<R, S>;
	post: Route<R, S>;
}

/** Why a person cannot leave yet: not every permission they gave is ended. */
export interface LeaverRefusal {
	readonly code: string;
	readonly message: string;
	readonly status: number;
	/** The page body that asks a browser again; null when there is nothing to answer. */
	readonly question: ((options: { csrfField: string; date: (issuedAt: string) => string; notice: string }) => string) | null;
}

/**
 * Ends a leaver's permissions with the answers their request carries; null once all are ended. The server passes it in
 * (people-leave-access.ts), so these routes do not load the grant machinery.
 */
export type EndLeaverAccess = (
	scope: PersonScope,
	body: Record<string, unknown> | undefined,
	requestId: string | undefined,
) => Promise<LeaverRefusal | null>;

export interface PeopleRouteDeps<R extends Req, S extends Res> {
	readonly endLeaverAccess: EndLeaverAccess;
	readonly credentialSourceFor: (
		person: PersonRecord,
	) => "app" | "env" | "desktop" | "provider" | "disabled";
	readonly csrfAuthorized: (req: R, res: S) => boolean;
	readonly enabled: boolean;
	readonly ensureCsrfToken: (req: R, res: S) => string;
	readonly findPersonToSignIn: (
		signInName: string,
	) => Promise<PersonRecord | null>;
	readonly finishSignIn: (req: R, res: S, person: PersonRecord) => Promise<boolean>;
	readonly hasOutsideAddress: boolean;
	/**
	 * Where the invitation-link key comes from. Required: a server that cannot give one does not boot
	 * (see `startServer`), so no route has to answer "unavailable" to an admin.
	 */
	readonly instanceIdentity: () => InstanceIdentity;
	readonly loginRateLimiter: SignInLimiter;
	/** Counts a wrong recovery code, apart from sign-in attempts. Returns the seconds to wait once there were too many. */
	readonly countWrongRecoveryCode: (req: R) => number | null;
	/** Mark this browser as one the person signed in with, under the password they have now. */
	readonly markKnownBrowser: (req: R, res: S, person: PersonRecord) => Promise<void>;
	readonly passwordMatches: (
		person: PersonRecord,
		submitted: string,
	) => Promise<{ matched: boolean }>;
	/** The install owner's password lives outside the people table; their subject counts as having one. */
	readonly passwordBackedInstallOwner: () => string | null;
	readonly onPersonAccessChanged?: (subjectId: string, action: PersonAccessAction) => void;
	readonly onPersonAdminAccessLost?: (subjectId: string) => Promise<void>;
	readonly people: PeopleStore;
	readonly providerName: string;
	readonly readOpenAdministrator?: NonNullable<ReadAuthorityDeps["recheckOpenAdministrator"]>;
	/** The household sign-in service's name, when it is on and this address may use it; undefined otherwise. */
	readonly providerSignInLabel: (req: R) => Promise<string | undefined>;
	/** Set only when sign-in is off and the install allows that: the install's only active person, or null. */
	readonly readOpenPerson?: (req: R) => Promise<{ readonly sub: string } | null>;
	/** With no password: the owner gate's own decision, which refuses a request not proven to come from this computer. */
	readonly requireOpenServerRequest?: (req: R, res: S, next: () => void) => Promise<void>;
	readonly readSession: (req: R) => Promise<OwnerSessionPayload | null>;
	readonly requireSignedIn: (
		req: R,
		res: S,
	) => Promise<OwnerSessionPayload | null>;
	readonly resolvePublicOrigin?: ((req: R) => string) | undefined;
	/** Leave (a secret) or clear (null) the admin-help device cookie in this browser, Secure when the request is. */
	readonly setSignInHelpDevice: (req: R, res: S, person: PersonRecord, secret: string | null) => void;
	readonly signInNameRequired: () => Promise<boolean>;
}

/** A person's link to the active sign-in service: proven by a sign-in through it, waiting for one, or none. */
function linkState(link: { readonly proven: boolean } | undefined): "proven" | "waiting" | null {
	if (link === undefined) return null;
	return link.proven ? "proven" : "waiting";
}

/** A roster offer, not authority to restore. The write checks the same facts again inside its fence. */
function rosterRestoreOffer(
	person: PersonRecord,
	facts: Parameters<typeof canSignInWhenRestored>[1],
	now: number,
): { canRestore: boolean; cantRestoreReason?: "no_way_in"; deletesAt?: number; restoreDeadlinePassed?: boolean } {
	if (person.removedAt === null) return { canRestore: person.pausedAt !== null };
	const deletesAt = person.removedAt + PERSON_REMOVAL_RETENTION_SECONDS;
	const deadline = { deletesAt, restoreDeadlinePassed: deletesAt <= now };
	if (deadline.restoreDeadlinePassed) return { canRestore: false, ...deadline };
	return canSignInWhenRestored(person, facts)
		? { canRestore: true, ...deadline }
		: { canRestore: false, cantRestoreReason: "no_way_in", ...deadline };
}

/** The sign-in service as a way in: named once a sign-in has proven the link, and said to wait until then. */
function providerMethod(link: { readonly proven: boolean } | undefined, label: string | undefined): string | null {
	if (link === undefined || label === undefined) return null;
	return link.proven ? label : `${label} ${LINK_WAITING}`;
}

/**
 * THE RULE for setting a password without the old one: only a password DataConnect itself keeps can be replaced,
 * whether by a recovery code or after a fresh sign-in with the sign-in service. One kept elsewhere (the server's
 * environment, or the desktop app) is changed there.
 */
export function passwordKeptByDataConnect(
	credentialSource: "app" | "env" | "desktop" | "provider" | "disabled",
): boolean {
	return credentialSource === "app";
}
const canRecoverWithCode = passwordKeptByDataConnect;

function wantsHtml(req: Req): boolean {
	return (
		typeof req.headers.accept === "string" &&
		req.headers.accept.includes("text/html")
	);
}

function field(req: Req, name: string): string {
	const value = req.body?.[name];
	return typeof value === "string" ? value : "";
}

function error(res: Res, status: number, code: string, message: string): void {
	res
		.status(status)
		.setHeader("Content-Type", "application/json")
		.json({ error: { code, message } });
}

/** The origin of an http(s) address, or null. */
function originOf(value: string): string | null {
	const parsed = URL.parse(value);
	return parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") ? parsed.origin : null;
}

/** The address the browser sent this request from (its Origin header), or null. */
function requestOrigin(req: { readonly headers: Record<string, string | undefined> }): string | null {
	const origin = req.headers.origin;
	return typeof origin === "string" ? originOf(origin) : null;
}

/** What each action that waits on the people fence tells the person when the fence could not finish in time. */
const INVITATIONS_BUSY_MESSAGE = "Couldn’t turn on invitations. Try again.";
const PERSON_BUSY_MESSAGE = "Could not update this person. Try again.";
const SIGN_IN_HELP_BUSY_MESSAGE = "That change couldn’t be saved. Try again.";
const HELP_LINK_BUSY_MESSAGE = "Could not make a link for this person. Try again.";
const HELP_LINK_USE_BUSY_MESSAGE = "Couldn’t set your new password. Try again.";

/**
 * Run `action`; if the people fence could not finish before its deadline, answer 503 with
 * `Retry-After` and the action's own "try again" words, and return null. A "busy" answer means the
 * COMMIT never started; "outcome unknown" (a COMMIT that got no answer) says the same words, because
 * repeating the action is safe, and a program can tell them apart by the code.
 */
async function orBusy<T>(res: Res, words: string, action: () => Promise<T>): Promise<T | null> {
	try {
		return await action();
	} catch (cause) {
		const gaveUp = fenceGaveUp(cause);
		if (!gaveUp) throw cause;
		res.setHeader("Retry-After", gaveUp.retryAfter);
		// The words are the same when the outcome is unknown; the code tells a program which it was.
		error(res, 503, gaveUp.code, words);
		return null;
	}
}

/**
 * The only text an invite holder sees when a chosen sign-in name is taken.
 * It must not say whose name it is or whether that person is active: a live
 * invitation learns only that the name is unavailable (DESIGN §4.4).
 */
const SIGN_IN_NAME_TAKEN_MESSAGE = "That name is taken. Try another.";

/** An admin with no name of their own cannot invite: the invitation names who sent it. */
const YOUR_NAME_REQUIRED_MESSAGE = "Add your name in Settings, then My sign-in, before inviting someone. The invitation shows it.";

/** With several people, the admin-help way back in (people-sign-in-help.ts), listed after the other ways. */
const RECOVER_ADMIN_HELP_WAY = `<section class="hosted-ui-intro hosted-ui-recovery-intro">
<h2 class="pdpp-heading">Ask ${adminName()}</h2>
<p class="pdpp-body">If you turned on “${ADMIN_HELP_SETTING_LABEL}”, ask your admin for a link to choose a new password.</p>
</section>`;

function unavailableInvite(res: Res): void {
	error(res, 404, "invite_unavailable", "This invite can't be used any more.");
}

export function attachPeopleRoutes<R extends Req, S extends Res>(
	app: PeopleRouteApp<R, S>,
	deps: PeopleRouteDeps<R, S>,
): void {
	const get = app.get.bind(app);
	const post = app.post.bind(app);

	function page(
		req: R,
		res: S,
		status: number,
		title: string,
		lede: string,
		bodyHtml: string,
		eyebrow: string | null = "Sign-in",
	): void {
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.status(status).send(
			renderHostedDocument({
				body: [
					renderPageIntro({ ...(eyebrow ? { eyebrow } : {}), lede, title }),
					bodyHtml,
				].join("\n"),
				// No label above the heading means the DataConnect page style:
				// the app's logo mark, no "Secured by PDPP" footer.
				consoleStyle: eyebrow === null,
				providerName: deps.providerName,
				themeChoice: readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
				title: `${deps.providerName} — ${title}`,
			}),
		);
	}

	/** A stored code is a way back only while this person's password can be reset here. */
	function hasUsableRecoveryCode(person: PersonRecord | null): boolean {
		return person !== null && isActivePerson(person) && person.purgedAt === null && person.hasRecoveryCode &&
			canRecoverWithCode(deps.credentialSourceFor(person));
	}

	/**
	 * The ways back in this page offers, each only when it can work, by the one rule (`passwordKeptByDataConnect`)
	 * that the recovery-code form and the service's "Set a new password" also use. With one person, it is known who
	 * forgot: each way is offered only if it works for them, the service only when it is also linked to them. With
	 * several, the name is typed on the form, so the page cannot know who forgot: the service way says when it works,
	 * without saying who has a link. The code form follows only from where passwords are kept. Whether anyone has a
	 * code is not said, because anyone can open this page.
	 */
	async function waysBackIn(req: R): Promise<{
		/** Whose codes the form takes: of a password DataConnect keeps (a new one is set), of the server's settings, or both. */
		code: "app" | "env" | "both" | null;
		service: { label: string; known: boolean } | null;
		elsewhere: "desktop" | "env" | null;
		onServer: "app" | "env" | null;
	}> {
		const several = await deps.signInNameRequired();
		// With one person, the one who can sign in; none when that person is paused or removed. With several, every
		// person who can still sign in, since any of them may be the one who forgot.
		const sole = several ? null : await deps.findPersonToSignIn("");
		const candidates = several
			? (await deps.people.list()).filter((person) => person.removedAt === null && person.pausedAt === null && person.purgedAt === null)
			: sole ? [sole] : [];
		// The one rule decides each offer: a way is shown only if it can work for the person, or, with several, for
		// someone. With several, the page says neither who nor how many.
		const replaceable = candidates.filter((person) => canRecoverWithCode(deps.credentialSourceFor(person)));
		const fromEnvironment = candidates.some((person) => deps.credentialSourceFor(person) === "env");
		const label = replaceable.length > 0 ? await deps.providerSignInLabel(req) : undefined;
		let service: { label: string; known: boolean } | null = null;
		if (label !== undefined) {
			const active = await readOidcConfig("active");
			for (const person of replaceable) {
				if (active !== null && (await isPersonLinkedToActiveOidc(active.revision, person))) {
					service = { label, known: !several };
					break;
				}
			}
		}
		const soleSource = sole ? deps.credentialSourceFor(sole) : null;
		return {
			code: replaceable.length === 0 ? (fromEnvironment ? "env" : null) : fromEnvironment ? "both" : "app",
			service,
			elsewhere: soleSource === "desktop" || soleSource === "env" ? soleSource : null,
			// The `reset-owner-password` command replaces a password DataConnect keeps, and gives a one-time code for one in
			// the server's settings, so nothing is lost with either.
			onServer: soleSource === "app" ? "app" : fromEnvironment ? "env" : null,
		};
	}

	async function recoverForm(
		req: R,
		res: S,
		status: number,
		problem: string | null,
	): Promise<void> {
		const askName = await deps.signInNameRequired();
		const csrf = deps.ensureCsrfToken(req, res);
		const ways = await waysBackIn(req);
		const words = FORGOT_PASSWORD_WORDS;
		const codeWay = ways.code
			? `<form class="hosted-ui-surface" method="POST" action="/owner/recover">
  <div class="hosted-ui-intro hosted-ui-recovery-intro">
    <h2 class="pdpp-heading">${ways.code === "env" ? words.oneTimeCode : words.recoveryCode}</h2>
    <p class="pdpp-body">${ways.code === "env" ? words.signInWithCode : words.recoverWithCode}</p>${ways.code === "both" ? `
    <p class="pdpp-body">${words.oneTimeCodeHere}</p>` : ""}
  </div>
  ${renderCsrfHiddenField(csrf)}
  ${problem ? `<div class="hosted-ui-error" role="alert">${escapeHtml(problem)}</div>` : ""}
  ${askName ? '<div class="hosted-ui-field"><label for="r-name">Sign-in name</label><input id="r-name" name="signInName" autocapitalize="none" autocomplete="username" required /></div>' : ""}
  <div class="hosted-ui-field"><label for="r-code">${ways.code === "env" ? "One-time code" : "Recovery code"}</label><input id="r-code" name="recoveryCode" autocomplete="off" required /></div>
  ${ways.code === "env" ? `<div class="hosted-ui-actions"><button type="submit" class="hosted-ui-button" data-variant="primary">Use code</button></div>` : `${renderNewPasswordField({ id: "r-pw", label: "New password", name: "newPassword", required: ways.code === "app" })}
  <p id="r-effect" class="pdpp-body">${words.resetEffect}</p>
  <div class="hosted-ui-actions"><button type="submit" class="hosted-ui-button" data-variant="primary" aria-describedby="r-effect">${ways.code === "both" ? "Continue" : "Set new password"}</button></div>`}
</form>`
			: problem
				? `<div class="hosted-ui-error" role="alert">${escapeHtml(problem)}</div>`
				: "";
		const serviceWay = ways.service
			? `<form class="hosted-ui-surface" method="POST" action="/owner/provider/login">
  <div class="hosted-ui-intro hosted-ui-recovery-intro">
    <h2 class="pdpp-heading">Sign in with ${escapeHtml(ways.service.label)}</h2>
    <p class="pdpp-body">${ways.service.known ? words.serviceThen : escapeHtml(words.serviceIfOffered(ways.service.label))}</p>
  </div>
  ${renderCsrfHiddenField(csrf)}
  <input type="hidden" name="return_to" value="/settings/sign-in" />
  <div class="hosted-ui-actions"><button type="submit" class="hosted-ui-button" data-variant="${ways.code ? "ghost" : "primary"}">Sign in with ${escapeHtml(ways.service.label)}</button></div>
</form>`
			: "";
		const elsewhere = ways.elsewhere ? `<p class="pdpp-body">${words[ways.elsewhere === "desktop" ? "desktop" : "environment"]}</p>` : "";
		const lastWay = ways.onServer
			? `<section class="hosted-ui-intro hosted-ui-recovery-intro">
<h2 class="pdpp-heading">${words.runThisServer}</h2>
<p class="pdpp-body">${ways.onServer === "env" ? words.codeOnServer : words.resetOnServer} <a href="${words.resetOnServerGuideHref}" rel="noreferrer" target="_blank">${words.resetOnServerGuide}</a>.</p>
</section>`
			: `<details class="hosted-ui-details"><summary>${words.cantGetBackIn}</summary>${
				askName ? `<p class="pdpp-body">${words.askWhoRunsServer}</p><p class="pdpp-body">${words.ifThatIsNotPossible} ` : '<p class="pdpp-body">'
			}${words.whatIsLost}</p></details>`;
		page(
			req,
			res,
			status,
			words.title,
			words.stillSignedIn,
			`${codeWay}
${serviceWay}
${askName ? RECOVER_ADMIN_HELP_WAY : ""}
${elsewhere}
${lastWay}`,
			null,
		);
	}

	function showNewCode(req: R, res: S, code: string): void {
		res.setHeader("Cache-Control", "no-store");
		if (!wantsHtml(req)) {
			res
				.status(200)
				.setHeader("Content-Type", "application/json")
				.json({ object: "owner_recovery_code", recoveryCode: code });
			return;
		}
		page(
			req,
			res,
			200,
			"Save your new recovery code",
			"This is the only time it is shown. If you forget your password again, it is the only way back in.",
			`<p><code>${escapeHtml(code)}</code></p><p><a href="/owner/login">Sign in</a></p>`,
			null,
		);
	}

	get("/owner/recover", async (req, res) => {
		if (!deps.enabled) {
			error(res, 404, "owner_auth_disabled", "Owner sign-in is disabled.");
			return;
		}
		await recoverForm(req, res, 200, null);
	});

	post("/owner/recover", async (req, res) => {
		if (!deps.enabled) {
			error(res, 404, "owner_auth_disabled", "Owner sign-in is disabled.");
			return;
		}
		if (!deps.csrfAuthorized(req, res)) return;
		const askName = await deps.signInNameRequired();
		const signInName = askName ? field(req, "signInName").trim() : "";
		const newPassword = field(req, "newPassword");
		// An empty one is judged after the code: someone whose password is in the server's settings sends none.
		if (newPassword && Array.from(newPassword).length < OWNER_PASSWORD_MIN_LENGTH) {
			error(res, 400, "owner_password_too_short", NEW_PASSWORD_TOO_SHORT);
			return;
		}
		if (isBlockedOwnerPassword(newPassword)) {
			error(
				res,
				400,
				"owner_password_too_common",
				OWNER_PASSWORD_TOO_COMMON_MESSAGE,
			);
			return;
		}
		// The code decides first. It has 100 random bits, so a right one is always accepted, however many wrong ones the
		// server was sent: this stays a way in while sign-in is limited. Wrong ones are counted, and only a right one
		// costs the work of a new password. The code is looked up for an unknown name too, so both take the same time.
		const person = await deps.findPersonToSignIn(signInName);
		const recoveryCodeHash = hashRecoveryCode(field(req, "recoveryCode"));
		const isRight = await deps.people.holdsRecoveryCode(person, recoveryCodeHash);
		if (isRight && person !== null && deps.credentialSourceFor(person) === "env" && (await deps.people.spendRecoveryCode(person, recoveryCodeHash))) {
			// The server's settings hold this password, so there is none to set. The code gives this browser its own
			// sign-in attempts; it signs nobody in.
			await deps.markKnownBrowser(req, res, person);
			res.setHeader("Cache-Control", "no-store");
			if (wantsHtml(req)) {
				res.setHeader("Location", "/owner/login");
				res.status(303).end();
				return;
			}
			res.status(200).setHeader("Content-Type", "application/json").json({ object: "owner_recovery_sign_in" });
			return;
		}
		if (isRight && person !== null && canRecoverWithCode(deps.credentialSourceFor(person)) && !newPassword) {
			if (wantsHtml(req)) await recoverForm(req, res, 400, NEW_PASSWORD_TOO_SHORT);
			else error(res, 400, "owner_password_too_short", NEW_PASSWORD_TOO_SHORT);
			return;
		}
		const newCode = generateRecoveryCode();
		const recovered =
			isRight &&
			person !== null &&
			canRecoverWithCode(deps.credentialSourceFor(person)) &&
			(await deps.people.recoverPassword({
				newRecoveryCodeHash: hashRecoveryCode(newCode),
				newVerifier: await createOwnerPasswordVerifier(newPassword),
				personId: person.personId,
				recoveryCodeHash,
			}));
		if (!recovered) {
			const retryAfter = deps.countWrongRecoveryCode(req);
			if (retryAfter !== null) res.setHeader("Retry-After", String(retryAfter));
			const status = retryAfter === null ? 401 : 429;
			if (wantsHtml(req)) {
				await recoverForm(req, res, status, FORGOT_PASSWORD_WORDS.recoveryCodeFailed);
				return;
			}
			if (retryAfter === null) {
				error(res, status, "owner_recovery_invalid", FORGOT_PASSWORD_WORDS.recoveryCodeFailed);
				return;
			}
			error(res, status, "owner_login_rate_limited", "Too many attempts. Retry after the indicated delay.");
			return;
		}
		await deps.markKnownBrowser(req, res, person);
		showNewCode(req, res, newCode);
	});

	// A person names themself. The session decides whose name changes: nothing in the request can name anyone
	// else, so there is no person id to check. With sign-in off, the person is the one the account view already
	// shows: the install's only active person, and nobody when there are none or several. A paused or removed
	// person has no live session, and the store refuses them too, for a request that was already on its way.
	// Who "your own name" is, for the three routes below: the session, or with sign-in off the install's only
	// active person. Null when the refusal has already been sent.
	async function ownNameSubject(req: R, res: S): Promise<{ readonly sub: string } | null> {
		if (deps.readOpenPerson) {
			// With no password, the owner gate's own decision runs first: a request not proven to come from this
			// computer gets the shared refusal, and no open person is chosen for it.
			if (deps.requireOpenServerRequest) {
				let admitted = false;
				await deps.requireOpenServerRequest(req, res, () => {
					admitted = true;
				});
				if (!admitted) return null;
			}
			const current = await deps.readOpenPerson(req);
			if (!current) {
				error(res, 403, "person_unavailable", "Turn on sign-in to change your name.");
				return null;
			}
			return current;
		}
		return await deps.requireSignedIn(req, res);
	}

	/** The scope of the person a request acts as, decided by the session (or, with sign-in off, the open person). */
	function ownScope(current: { readonly sub: string }) {
		return personScopeFromCheckedSubject(current.sub, deps.readOpenPerson ? "read_authority" : "owner_session");
	}

	get("/owner/me/name", async (req, res) => {
		const current = await ownNameSubject(req, res);
		if (!current) return;
		const person = await deps.people.findBySubject(current.sub);
		if (!person || !isActivePerson(person) || person.purgedAt !== null) {
			error(res, 403, "person_unavailable", deps.readOpenPerson ? "Turn on sign-in to change your name." : "Sign in again to change your name.");
			return;
		}
		const service = await readLinkedServiceName(ownScope(current));
		res
			.status(200)
			.setHeader("Cache-Control", "no-store")
			.setHeader("Content-Type", "application/json")
			.json({
				name: personDisplayName(person),
				nameSource: person.nameSource,
				object: "own_name",
				serviceLabel: service?.label ?? null,
				serviceName: service?.name ?? null,
			});
	});

	post("/owner/me/name", async (req, res) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const current = await ownNameSubject(req, res);
		if (!current) return;
		const name = personNameFromInput(field(req, "name"));
		if (name === null) {
			error(res, 400, "invalid_name", INVALID_PERSON_NAME_MESSAGE);
			return;
		}
		if (!(await deps.people.setOwnName(ownScope(current), name, { onlyWhileSoleActivePerson: Boolean(deps.readOpenPerson) }))) {
			error(res, 403, "person_unavailable", deps.readOpenPerson ? "Turn on sign-in to change your name." : "Sign in again to change your name.");
			return;
		}
		res.setHeader("Cache-Control", "no-store");
		res.status(204).end();
	});

	// Go back to the service's name. Like naming yourself, the session decides whose name changes and the
	// request names nobody, so another person's name cannot be reached from here.
	post("/owner/me/name/use-service", async (req, res) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const current = await ownNameSubject(req, res);
		if (!current) return;
		const outcome = await useOwnServiceName(ownScope(current), { onlyWhileSoleActivePerson: Boolean(deps.readOpenPerson) });
		if (outcome === "no_service_name") {
			error(res, 409, "no_service_name", "Your sign-in service has not given a name to use.");
			return;
		}
		if (outcome !== "ok") {
			error(res, 403, "person_unavailable", deps.readOpenPerson ? "Turn on sign-in to change your name." : "Sign in again to change your name.");
			return;
		}
		res.setHeader("Cache-Control", "no-store");
		res.status(204).end();
	});

	post("/owner/recovery-code", async (req, res) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const current = await deps.requireSignedIn(req, res);
		if (!current) return;
		const person = await deps.people.findBySubject(current.sub);
		if (!person || !canRecoverWithCode(deps.credentialSourceFor(person))) {
			error(
				res,
				409,
				"owner_recovery_unavailable",
				"This password is managed outside the app, so it has no recovery code.",
			);
			return;
		}
		const retryAfter = await deps.loginRateLimiter.check(req as never, { person });
		if (retryAfter !== null) {
			res.setHeader("Retry-After", String(retryAfter));
			error(
				res,
				429,
				"owner_login_rate_limited",
				"Too many attempts. Retry after the indicated delay.",
			);
			return;
		}
		if (
			!(await deps.passwordMatches(person, field(req, "currentPassword")))
				.matched
		) {
			error(
				res,
				401,
				"owner_password_invalid",
				"Current password is incorrect.",
			);
			return;
		}
		await deps.loginRateLimiter.recordSuccess(req as never, { person });
		const code = generateRecoveryCode();
		await deps.people.setRecoveryCodeHash(
			person.subjectId,
			hashRecoveryCode(code),
		);
		showNewCode(req, res, code);
	});

	const adminGuard = (
		readSession: (req: R) => Promise<{ readonly sub: string } | null>,
		recheckOpenAdministrator?: NonNullable<ReadAuthorityDeps["recheckOpenAdministrator"]>,
	) =>
		readAuthorityMiddleware<R, S>(
			{
				people: deps.people,
				readSession: (req) => readSession(req as R),
				...(recheckOpenAdministrator ? { recheckOpenAdministrator } : {}),
			},
			{ purpose: "server_page", refuse: (res, refusal) => {
				if (refusal.code === "not_admin") res.sendNotFound();
				else error(res, refusal.status, refusal.code, refusal.message);
			} },
		);
	const requireAdmin = adminGuard(deps.readSession);
	const requirePageAdmin = deps.readOpenAdministrator
		? adminGuard(deps.readOpenAdministrator, deps.readOpenAdministrator)
		: requireAdmin;
	// With no password, the owner gate's own decision runs first, so a refused request gets the same words as on
	// every other owner route. The wrapper still resolves the read authority, so it keeps that route marker.
	const requireOpenServerRequest = deps.requireOpenServerRequest;
	const pageAdmin = requireOpenServerRequest
		? Object.assign(
				async (req: R, res: S, next: () => void) => {
					if (await openServerAdmits(req, res)) await requirePageAdmin(req, res, next);
				},
				{ [READS_THROUGH_READ_AUTHORITY]: true as const },
			)
		: requirePageAdmin;
	/** With no password, the owner gate's own decision, run before a route reads anything of the request. */
	async function openServerAdmits(req: R, res: S): Promise<boolean> {
		if (!requireOpenServerRequest) return true;
		let admitted = false;
		await requireOpenServerRequest(req, res, () => {
			admitted = true;
		});
		return admitted;
	}
	function adminSubject(req: R): string {
		if (req.readAuthority?.access !== "server_pages_only") {
			throw new Error("People route requires server page authority.");
		}
		return req.readAuthority.reader.subjectId;
	}

	// A person's picture from their sign-in service, stored on sign-in (never hotlinked). A person sees their own;
	// an admin sees everyone's for People. With sign-in off, the same open-person gate as naming yourself.
	get("/owner/people/:personId/picture", async (req, res) => {
		let current: { readonly sub: string } | null;
		if (deps.readOpenPerson) {
			if (deps.requireOpenServerRequest) {
				let admitted = false;
				await deps.requireOpenServerRequest(req, res, () => { admitted = true; });
				if (!admitted) return;
			}
			current = await deps.readOpenPerson(req);
			if (!current) {
				error(res, 403, "person_unavailable", "Turn on sign-in to see pictures.");
				return;
			}
		} else {
			current = await deps.requireSignedIn(req, res);
			if (!current) return;
		}
		// Your own picture, or anyone's for an admin; any other person's answers as if they had none.
		const picture = await readServicePicture(ownScope(current), req.params?.personId ?? "");
		if (!picture) {
			error(res, 404, "picture_unavailable", "This person has no picture.");
			return;
		}
		const etag = `"${createHash("sha256").update(picture.bytes).digest("hex")}"`;
		res.setHeader("ETag", etag);
		res.setHeader("Cache-Control", "private, max-age=300, must-revalidate");
		res.setHeader("X-Content-Type-Options", "nosniff");
		if (req.headers["if-none-match"] === etag) {
			res.status(304).end();
			return;
		}
		res.setHeader("Content-Type", picture.contentType);
		// Express sends a Buffer as bytes; the shared response type names only the string form other routes use.
		(res.status(200) as unknown as { send: (body: Buffer) => unknown }).send(picture.bytes);
	});

	get("/owner/people", pageAdmin, async (req, res) => {
		const subjectId = adminSubject(req);
		const rosterScope = deps.enabled
			? systemScope("signed-in administrator's People roster")
			: personScopeFromCheckedSubject(subjectId, "read_authority");
		const [people, { totals, measuredAt, serverStorage }, invites, activeProvider, canBeHelped, peopleCount] = await Promise.all([
			rosterScope.kind === "system"
				? deps.people.list()
				: deps.people.findBySubject(rosterScope.personId).then((person) => person ? [person] : []),
			// Only the signed-in roster gets the install-wide total, on the same snapshot as its people figures.
			rosterScope.kind === "system"
				? readPeopleStorageSnapshot(rosterScope)
				: listPersonRetainedBytes(rosterScope).then((totals) => ({ totals, measuredAt: undefined, serverStorage: undefined })),
			rosterScope.kind === "system" ? listPeopleInvites() : [],
			readOidcConfig("active"),
			// With sign-in off the roster is the administrator's own row, and nobody can be helped.
			rosterScope.kind === "system" ? listPeopleWhoCanBeHelped() : new Set<string>(),
			// Whether the password page can find someone depends on how many people the server has, everyone counted.
			deps.people.count(),
		]);
		const installOwner = deps.passwordBackedInstallOwner();
		// History is available only on the authorized full roster, even if there is no active sign-in service.
		// Restricted People mode still reads only the administrator's own row.
		const [providerContacts, joinedByRule] = await Promise.all([
			activeProvider ? listActiveOidcSubjects(activeProvider.revision, rosterScope) : new Map<string, { contact: string | null; proven: boolean; hasPicture: boolean }>(),
			rosterScope.kind === "system" ? listJoinedByRule(rosterScope, activeProvider) : [],
		]);
		const joins = new Map(joinedByRule.map((join) => [join.subjectId, join]));
		const actor = people.find((person) => person.subjectId === subjectId);
		const now = Math.floor(Date.now() / 1000);
		const entries = people.filter((person) => person.purgedAt === null).map((person) => ({
			id: person.personId,
			current: person.personId === actor?.personId,
			// The person turned on admin help, has their own password and is active; never the admin's own row.
			canHelpSignIn: person.personId !== actor?.personId && canBeHelped.has(person.personId) && deps.credentialSourceFor(person) === "app",
			...rosterRestoreOffer(person, {
				peopleCount,
				// Same active issuer/client link (including the legacy link still waiting for sign-in) as the restore fence.
				serviceLinked: providerContacts.has(person.subjectId),
				passwordBackedInstallOwner: installOwner,
			}, now),
			// Someone the rule let in with no name from the service keeps the person words they joined with ("New person")
			// until the service sends one; nobody else with no chosen name changes.
			name: personDisplayName(person) ?? (joins.has(person.subjectId) ? person.name : UNNAMED_ACCOUNT_LABEL),
			signInName: person.signInName,
			// The service's email (else username): the line under the name for a person who signs in through it.
			// A link waiting for its next sign-in still shows it; the sign-in method line marks the wait.
			signInContact: providerContacts.get(person.subjectId)?.contact ?? null,
			hasPicture: providerContacts.get(person.subjectId)?.hasPicture ?? false,
			signInMethod: [
				["disabled", "provider"].includes(deps.credentialSourceFor(person)) ? null : "Password",
				providerMethod(providerContacts.get(person.subjectId), activeProvider?.label),
			].filter((method): method is string => method !== null).join(" and ") || "Unavailable",
			// The same two facts, for People to say in its own words: a password of their own, and the service link.
			signInWays: {
				// A password the person can sign in with now: the rule the password page and the turn-off check both use.
				// The install owner's own password (environment, desktop or app) counts as the turn-off check counts it.
				password: person.subjectId === installOwner || canSignInWithPassword(person, peopleCount),
				service: linkState(providerContacts.get(person.subjectId)),
			},
			isAdmin: person.isAdmin,
			removedAt: person.removedAt,
			pausedAt: person.pausedAt,
			storageBytes: totals.get(person.subjectId) ?? null,
			storageMeasuredAt: measuredAt?.get(person.subjectId),
			join: joins.get(person.subjectId) ?? null,
			signInService: providerContacts.has(person.subjectId) ? activeProvider?.label ?? null : null,
		}));
		res.setHeader("Cache-Control", "no-store");
		if (!wantsHtml(req)) {
			const management = req.query?.view === "management";
			// Opening People is how an admin sees that someone joined through the service; Home stops saying so.
			if (management) await markJoinsNoticed(adminSubject(req));
			res.status(200).json({
				people: entries.map((person) => ({
					...(management ? {
						id: person.id, current: person.current, canRestore: person.canRestore, canHelpSignIn: person.canHelpSignIn,
						...(person.cantRestoreReason ? { cantRestoreReason: person.cantRestoreReason } : {}),
						...(person.deletesAt === undefined ? {} : { deletesAt: person.deletesAt, restoreDeadlinePassed: person.restoreDeadlinePassed }),
						// R26 items 7 and 12: joined through the service by the rule, and whether their last groups still match it.
						// The name of the sign-in service this person signs in through, if any.
						signInService: person.signInService,
						signInWays: person.signInWays,
						joinedThroughService: person.join ? { service: person.join.service, at: person.join.joinedAt } : null,
						noLongerIn: person.join?.noLongerMatchingSince
							? { groups: person.join.ruleGroups, since: person.join.noLongerMatchingSince } : null,
					} : {}),
					name: person.name,
					signInName: person.signInName,
					signInContact: person.signInContact,
					hasPicture: person.hasPicture,
					signInMethod: person.signInMethod,
					role: person.isAdmin ? "admin" : "person",
					state: person.removedAt !== null ? "being removed" : person.pausedAt !== null ? "paused" : "active",
					storageBytes: person.storageBytes,
					storageMeasuredAt: person.storageMeasuredAt,
				})),
				invites: invites.map((invite) => ({
					...(management ? { id: invite.id, expiresAt: invite.expiresAt } : {}),
					name: invite.name,
					signInName: null,
					signInMethod: null,
					role: "person",
					state: "invited",
					storageBytes: 0,
				})),
				...serverStorage,
				// The sign-in service people can use here, by name; null when a password is the only way in. With sign-in off
				// (open mode) nobody signs in at all, so the response carries no sign-in fact, as it carries no server total.
				...(management && deps.enabled ? { activeSignInService: activeProvider ? activeProvider.label : null } : {}),
			});
			return;
		}
		const csrf = deps.ensureCsrfToken(req, res);
		const numbers = new Intl.NumberFormat("en");
		const cookies = parseCookieHeader(req.headers.cookie);
		const { language, zone } = personDateSettings(req.headers["accept-language"], cookies[DAY_COOKIE], cookies[TIME_ZONE_COOKIE]);
		const rows = entries.map((person) => {
			const role = person.isAdmin ? "person" : "admin";
			const action = person.isAdmin ? "Remove admin" : "Make admin";
			const self = person.current;
			const inactive = person.removedAt !== null || person.pausedAt !== null;
			const roleForm = self || inactive ? "" :
				`<form method="POST" action="/owner/people/${encodeURIComponent(person.id)}/role">
					${renderCsrfHiddenField(csrf)}
					<button type="submit" name="role" value="${role}" class="hosted-ui-button">${action}</button>
				</form>`;
			const accessForm = (action: PersonAccessAction, label: string) =>
				`<form method="POST" action="/owner/people/${encodeURIComponent(person.id)}/access">
					${renderCsrfHiddenField(csrf)}
					<button type="submit" name="action" value="${action}" class="hosted-ui-button">${label}</button>
				</form>`;
			const restoreAction = person.canRestore && person.restoreDeadlinePassed !== true
				? accessForm("restore", person.removedAt === null ? "Let back in" : "Bring back")
				: "";
			const removalLine = person.deletesAt === undefined ? "" : removedPersonDateLine(
				personDate(person.deletesAt * 1000, zone, language, now * 1000), person,
			);
			const inactiveActions = self ? "" : [
				restoreAction,
				inactive ? "" :
					`<details><summary>Pause</summary><p>They lose access now. Nothing is deleted.</p>${accessForm("pause", "Pause access")}</details>`,
				person.removedAt === null ?
					`<details><summary>Remove</summary><p>Access stops now and queued events are dropped. Webhook sends already under way may still be sent. You can bring them back for seven days. Backups and apps may still hold copies.</p>${accessForm("remove", "Remove person")}</details>` : "",
			].join("");
			const status = person.removedAt !== null ? " · Removed" : person.pausedAt !== null ? " · Paused" : "";
			return `<section class="hosted-ui-surface">
				<h2>${escapeHtml(person.name)}${person.isAdmin ? " · Admin" : ""}${status}</h2>
				<dl>
					<dt>Sign-in name</dt><dd>${escapeHtml(person.signInName ?? "Not set")}</dd>
					${person.signInContact ? `<dt>${person.signInContact.includes("@") ? "Email" : "Username"}</dt><dd>${escapeHtml(person.signInContact)}</dd>` : ""}
					<dt>Sign-in method</dt><dd>${person.cantRestoreReason === "no_way_in" ? NO_WAY_IN : person.signInMethod}${removalLine ? `<p>${escapeHtml(removalLine)}</p>` : ""}</dd>
					<dt>Space used</dt><dd>${person.storageBytes == null ? "Calculating" : `${numbers.format(person.storageBytes)} bytes`}</dd>
				</dl>
				${roleForm}
				${inactiveActions}
			</section>`;
		});
		const pending = invites.map((invite) =>
			`<section class="hosted-ui-surface">
				<h2>${escapeHtml(invite.name)} · Invited</h2>
				<form method="POST" action="/owner/people/invites/${encodeURIComponent(invite.id)}/cancel">
					${renderCsrfHiddenField(csrf)}
					<button type="submit" class="hosted-ui-button">Cancel invite</button>
				</form>
			</section>`,
		);
		// With sign-in off the list holds only the administrator, even when paused or removed people exist, so it
		// cannot say that nobody else is here.
		const justYou = !deps.readOpenAdministrator && entries.length === 1 && invites.length === 0;
		page(req, res, 200, "People", justYou ? "Just you so far." : "",
			["<p><a href=\"/settings\">Back to Settings</a></p>", ...rows, ...pending].join("\n"), "Server");
	});

	post("/owner/people/:personId/role", requireAdmin, async (req, res) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const role = field(req, "role");
		if (role !== "admin" && role !== "person") {
			error(res, 400, "invalid_role", "Choose whether this person can manage the server.");
			return;
		}
		const result = await orBusy(res, PERSON_BUSY_MESSAGE, () =>
			setPersonAdmin(adminSubject(req), req.params?.personId ?? "", role === "admin"),
		);
		if (!result) return;
		switch (result.kind) {
			case "forbidden":
				error(res, 403, "not_admin", "Only an admin can change roles.");
				return;
			case "not_found":
				error(res, 404, "person_not_found", "This person could not be found.");
				return;
			case "last_admin":
				error(res, 409, "last_admin", "At least one admin must be able to manage this server.");
				return;
			case "changed":
				if (role === "person") await deps.onPersonAdminAccessLost?.(result.subjectId);
				if (wantsHtml(req)) res.status(303).setHeader("Location", "/owner/people").end();
				else res.status(204).end();
		}
	});

	async function updateAccess(
		req: R,
		res: S,
		input: Parameters<typeof changePersonAccess>[0],
	): Promise<void> {
		const result = await orBusy(res, PERSON_BUSY_MESSAGE, () =>
			changePersonAccess({ ...input, passwordBackedInstallOwner: deps.passwordBackedInstallOwner() }));
		if (result) await answerAccessChange(req, res, input, result);
	}

	async function answerAccessChange(
		req: R,
		res: S,
		input: Parameters<typeof changePersonAccess>[0],
		result: Awaited<ReturnType<typeof changePersonAccess>>,
	): Promise<void> {
		switch (result.kind) {
			case "forbidden":
				error(res, 403, "access_change_forbidden", "This sign-in cannot change the person's access.");
				return;
			case "not_found":
				error(res, 404, "person_not_found", "This person could not be found.");
				return;
			case "last_admin":
				error(res, 409, "last_admin", "At least one admin must be able to manage this server.");
				return;
			case "invalid_state":
				error(res, 409, "invalid_person_state", "This action is unavailable for this person.");
				return;
			case "no_way_in":
				error(
					res,
					409,
					"person_has_no_way_in",
					"This person could not sign in if restored: they have no password, and the sign-in service they used is no longer set up here.",
				);
				return;
			// "already": a repeat of a change whose answer was lost. Its follow-up runs again; that is safe.
			case "already":
			case "changed":
				deps.onPersonAccessChanged?.(result.subjectId, input.action);
				if (input.action !== "restore") await deps.onPersonAdminAccessLost?.(result.subjectId);
				if (wantsHtml(req)) {
					res.status(303).setHeader("Location", input.targetPersonId ? "/owner/people" : "/owner/login").end();
				} else {
					res.status(204).end();
				}
		}
	}

	post("/owner/people/:personId/access", requireAdmin, async (req, res) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const action = field(req, "action");
		if (action !== "pause" && action !== "remove" && action !== "restore") {
			error(res, 400, "invalid_action", "Choose how to change this person's access.");
			return;
		}
		await updateAccess(req, res, {
			action,
			actorSubject: adminSubject(req),
			targetPersonId: req.params?.personId ?? "",
		});
	});

	post("/owner/people/leave", async (req, res) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const current = await deps.requireSignedIn(req, res);
		if (!current) return;
		const input = { action: "remove" as const, actorSubject: current.sub };
		// Every refusal is decided first: nothing ends for a person who cannot leave. Should the server stop between
		// the endings and the removal, the person is still here and asking again finishes it.
		const check = await orBusy(res, PERSON_BUSY_MESSAGE, () =>
			changePersonAccess({ ...input, checkOnly: true, passwordBackedInstallOwner: deps.passwordBackedInstallOwner() }));
		if (!check) return;
		if (check.kind !== "changed") {
			await answerAccessChange(req, res, input, check);
			return;
		}
		if (!(await endAccessBeforeLeaving(req, res, ownScope(current)))) return;
		await updateAccess(req, res, input);
	});

	/** Ends the leaver's permissions with their answers. False when the response is already written. */
	async function endAccessBeforeLeaving(req: R, res: S, scope: PersonScope): Promise<boolean> {
		const refusal = await deps.endLeaverAccess(scope, req.body, req.headers["x-request-id"]);
		if (!refusal) return true;
		if (refusal.status === 503) res.setHeader("Retry-After", "60");
		if (!(refusal.question && wantsHtml(req))) {
			error(res, refusal.status, refusal.code, refusal.message);
			return false;
		}
		const csrf = deps.ensureCsrfToken(req, res);
		const cookies = parseCookieHeader(req.headers.cookie);
		const { language, zone } = personDateSettings(req.headers["accept-language"], cookies[DAY_COOKIE], cookies[TIME_ZONE_COOKIE]);
		page(req, res, refusal.status, "Leave this server", "Choose what happens to the data each app already has, then leave.",
			refusal.question({
				csrfField: renderCsrfHiddenField(csrf),
				date: (issuedAt) => personDate(Date.parse(issuedAt), zone, language, Date.now()),
				notice: refusal.code === "access_changed" ? refusal.message : "",
			}), null);
		return false;
	}

	get("/owner/people/first-invite", pageAdmin, async (req, res: S) => {
		const admin = await deps.people.findBySubject(adminSubject(req));
		const service = admin ? await readLinkedServiceName(ownScope({ sub: admin.subjectId })) : null;
		res
			.status(200)
			.setHeader("Content-Type", "application/json")
			.json({
				hasOutsideAddress: deps.hasOutsideAddress,
				// Only the placeholder the first person starts with is withheld; a chosen name, even "Admin", is theirs.
				displayName: admin ? personDisplayName(admin) : null,
				invitingAllowed: (await deps.people.readInvitingAllowedAt()) !== null,
				object: "first_invite_check",
				// The service's name for the admin, to prefill the name field while they have none of their own.
				serviceName: service?.name ?? null,
				signInName: admin?.signInName ?? null,
			});
	});

	post("/owner/people/first-invite", requireAdmin, async (req, res: S) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const signInName = field(req, "signInName").trim().toLowerCase();
		if (!SIGN_IN_NAME_PATTERN.test(signInName)) {
			error(
				res,
				400,
				"invalid_sign_in_name",
				"Use 2 to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit.",
			);
			return;
		}
		const displayName = field(req, "name").trim();
		if (displayName.length > 100) {
			error(res, 400, "invalid_name", "Use a name of 100 characters or fewer.");
			return;
		}
		const outcome = await orBusy(res, INVITATIONS_BUSY_MESSAGE, () =>
			runFirstInviteCheck(deps.people, { subjectId: adminSubject(req) }, signInName, {
				...(displayName ? { displayName } : {}),
				// The page showed no name: a name chosen since, in another tab, stays (people-upgrade.ts).
				onlyIfUnnamed: req.body?.onlyIfUnnamed === true,
			}),
		);
		if (!outcome) return;
		if (outcome.kind === "name_taken") {
			error(
				res,
				409,
				"sign_in_name_taken",
				SIGN_IN_NAME_TAKEN_MESSAGE,
			);
			return;
		}
		if (outcome.kind === "name_locked") {
			error(
				res,
				409,
				"sign_in_name_locked",
				"Your sign-in name was fixed when the check passed.",
			);
			return;
		}
		res
			.status(200)
			.setHeader("Content-Type", "application/json")
			.json({
				claimOffered: outcome.claimOffered,
				// What "Make them mine" would move, counted by kind; null when it is not offered.
				claimPlan: outcome.claimPlan,
				// What the check made the admin's on its own (a server that has only ever had them): rows with no
				// owner, and a recovered fragment for each removed data source whose records remain.
				claimed: outcome.claimed,
				displayName: outcome.displayName,
				invitingAllowed: outcome.invitingAllowed,
				object: "first_invite_check",
				ownership: outcome.ownership as unknown as Record<
					string,
					unknown
				> | null,
				signInName: outcome.signInName,
			});
	});

	// Admin help getting back in (people-sign-in-help.ts). Each person's own choice; the admin only makes a link.

	/** The signed-in person, when their password is the app's own (a link could reset nothing else). */
	async function signedInWithAppPassword(req: R, res: S): Promise<PersonRecord | null> {
		const current = await deps.requireSignedIn(req, res);
		if (!current) return null;
		const person = await deps.people.findBySubject(current.sub);
		if (!person || deps.credentialSourceFor(person) !== "app") {
			error(res, 409, "sign_in_help_unavailable", "Sign-in help is only for people who sign in with a password here.");
			return null;
		}
		return person;
	}

	get("/owner/sign-in-help", async (req, res) => {
		const current = await deps.requireSignedIn(req, res);
		if (!current) return;
		const person = await deps.people.findBySubject(current.sub);
		const state = person ? await readSignInHelp(person) : null;
		res.setHeader("Cache-Control", "no-store").status(200).json({
			object: "sign_in_help",
			available: Boolean(person && state?.available && deps.credentialSourceFor(person) === "app"),
			on: state?.on ?? false,
			// Whether to send the person to their recovery code: only once they have one.
			hasRecoveryCode: Boolean(person?.hasRecoveryCode),
			notice: state?.notice ?? null,
		});
	});

	post("/owner/sign-in-help", async (req, res) => {
		if (!(await openServerAdmits(req, res))) return;
		if (!deps.csrfAuthorized(req, res)) return;
		// The session gate comes before the body is read, as on every owner write.
		const person = await signedInWithAppPassword(req, res);
		if (!person) return;
		const on = req.body?.on;
		if (typeof on !== "boolean") {
			error(res, 400, "invalid_sign_in_help", "Say whether sign-in help is on.");
			return;
		}
		// Turning help on gives an admin a way in, so it takes the person's password, as a new recovery code does.
		// Turning it off only takes that way away, so a signed-in session is enough.
		if (on) {
			const retryAfter = await deps.loginRateLimiter.check(req as never, { person });
			if (retryAfter !== null) {
				res.setHeader("Retry-After", String(retryAfter));
				error(res, 429, "owner_login_rate_limited", "Too many attempts. Retry after the indicated delay.");
				return;
			}
			if (!(await deps.passwordMatches(person, field(req, "currentPassword"))).matched) {
				error(res, 401, "owner_password_invalid", "Current password is incorrect.");
				return;
			}
			await deps.loginRateLimiter.recordSuccess(req as never, { person });
		}
		// A link will work only in this browser: it keeps the secret, the server keeps its hash and the address the
		// browser used (its Origin), so a link is made where that secret is sent.
		const deviceSecret = on ? newSignInHelpDeviceSecret() : null;
		const changed = await orBusy(res, SIGN_IN_HELP_BUSY_MESSAGE, () =>
			setSignInHelp(person, deviceSecret ? { on: true, deviceSecret, origin: requestOrigin(req) } : { on: false }));
		if (changed === null) return;
		if (changed === "unavailable") {
			error(res, 409, "sign_in_help_unavailable", "Sign-in help is only for people who sign in with a password here.");
			return;
		}
		deps.setSignInHelpDevice(req, res, person, deviceSecret);
		res.status(204).end();
	});

	post("/owner/sign-in-help/notice/dismiss", async (req, res) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const current = await deps.requireSignedIn(req, res);
		if (!current) return;
		const person = await deps.people.findBySubject(current.sub);
		if (person && (await orBusy(res, SIGN_IN_HELP_BUSY_MESSAGE, async () => { await dismissSignInHelpNotice(person); return true; })) === null) return;
		res.status(204).end();
	});

	get("/owner/sign-in-help/activity", async (req, res) => {
		const current = await deps.requireSignedIn(req, res);
		if (!current) return;
		const person = await deps.people.findBySubject(current.sub);
		res.setHeader("Cache-Control", "no-store").status(200).json({
			object: "sign_in_help_activity",
			events: (person ? await listSignInHelpActivity(person) : []) as unknown as Record<string, unknown>[],
		} as Record<string, unknown>);
	});

	/** A link is used signed out, like an invitation: nobody's session is in the browser that sets the password. */
	async function mayUseHelpLink(req: R, res: S): Promise<boolean> {
		res.setHeader("Cache-Control", "no-store");
		if (!(await openServerAdmits(req, res))) return false;
		if (!deps.enabled) {
			error(res, 404, "owner_auth_disabled", "Owner sign-in is disabled.");
			return false;
		}
		if (!deps.csrfAuthorized(req, res)) return false;
		if (!(await deps.readSession(req))) return true;
		error(res, 409, "already_signed_in", "Sign out to use this link.");
		return false;
	}

	async function unavailableHelpLink(res: S, link: NotThisBrowser | null): Promise<void> {
		if (link) {
			// The matched link names the person internally. Use the recovery form's current eligibility check,
			// and do not send the person’s identity or credential source to the other browser.
			const person = await deps.people.findBySubject(link.subjectId);
			const [code, message] = link.refused === OTHER_BROWSER
				? ["sign_in_help_other_browser", "Only the browser where sign-in help was turned on can use this link."]
				: ["sign_in_help_address_changed", "This server's address is not the one sign-in help was turned on at."];
			res.status(403).setHeader("Content-Type", "application/json").json({ error: { code, message }, hasRecoveryCode: hasUsableRecoveryCode(person) });
			return;
		}
		error(res, 404, "sign_in_help_link_unavailable", "This link can't be used any more. Ask for a new one.");
	}

	function helpBrowser(req: R): HelpBrowser {
		return { cookies: parseCookieHeader(req.headers.cookie), origin: requestOrigin(req) };
	}

	/** The link's person, only while the link can be used in this browser and their password is the app's own. */
	async function usableHelpLink(req: R, token: string) {
		const link = await previewSignInHelpLink(token, helpBrowser(req));
		if (link === null || "refused" in link) return link;
		const person = await deps.people.findBySubject(link.subjectId);
		return person && deps.credentialSourceFor(person) === "app" ? link : null;
	}

	post("/owner/sign-in-help/preview", async (req, res) => {
		if (!(await mayUseHelpLink(req, res))) return;
		const link = await usableHelpLink(req, field(req, "token"));
		if (link === null || "refused" in link) {
			await unavailableHelpLink(res, link);
			return;
		}
		res.status(200).json({ object: "sign_in_help_link", helperName: link.helperName, signInName: link.signInName });
	});

	post("/owner/sign-in-help/use", async (req, res) => {
		if (!(await mayUseHelpLink(req, res))) return;
		const token = field(req, "token");
		const link = await usableHelpLink(req, token);
		if (link === null || "refused" in link) {
			await unavailableHelpLink(res, link);
			return;
		}
		const newPassword = field(req, "newPassword");
		if (Array.from(newPassword).length < OWNER_PASSWORD_MIN_LENGTH) {
			error(res, 400, "owner_password_too_short", `New passwords must be at least ${OWNER_PASSWORD_MIN_LENGTH} characters long.`);
			return;
		}
		if (isBlockedOwnerPassword(newPassword)) {
			error(res, 400, "owner_password_too_common", OWNER_PASSWORD_TOO_COMMON_MESSAGE);
			return;
		}
		// The fenced write checks the link again: it may have been used, cancelled or taken away meanwhile.
		const newVerifier = await createOwnerPasswordVerifier(newPassword);
		const outcome = await orBusy(res, HELP_LINK_USE_BUSY_MESSAGE, async () => ({
			used: await useSignInHelpLink({ token, browser: helpBrowser(req), newVerifier }),
		}));
		if (outcome === null) return;
		const { used } = outcome;
		if (used === null || "refused" in used) {
			await unavailableHelpLink(res, used);
			return;
		}
		// No session is made here, for anyone: the person signs in with the password they just chose. The new password
		// ended the marks of their browsers, so this one, the only browser the link works in, gets a new one.
		const person = await deps.people.findBySubject(link.subjectId);
		if (person) await deps.markKnownBrowser(req, res, person);
		res.status(200).json({ object: "sign_in_help_used", signInName: used.signInName });
	});

	// "Make them mine": give the admin the rows that have no owner, then run the check again.
	post("/owner/people/claim-unowned", requireAdmin, async (req, res: S) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const subjectId = adminSubject(req);
		// The names the page last had checked, as the check route normalises them. Absent names match nothing the
		// server holds, so a caller that sends none is told to check again.
		const checked = { displayName: field(req, "name").trim(), signInName: field(req, "signInName").trim().toLowerCase() };
		const claim = await orBusy(res, INVITATIONS_BUSY_MESSAGE, () => claimUnassigned(deps.people, subjectId, checked));
		if (!claim) return;
		if (claim.kind === "check_required") {
			error(res, 409, "first_invite_check_required", "Run the ownership check first.");
			return;
		}
		if (claim.kind === "forbidden") {
			error(res, 403, "not_admin", "Only an admin can do this.");
			return;
		}
		if (claim.kind === "names_changed") {
			// The stored pair rides along so the page can show what the server holds before asking for a new check.
			res
				.status(409)
				.setHeader("Content-Type", "application/json")
				.json({
					error: { code: "names_changed", message: "Your name or sign-in name changed since you checked. Check again." },
					displayName: claim.displayName,
					signInName: claim.signInName,
				});
			return;
		}
		if (claim.kind === "several_people") {
			error(res, 409, "several_people", "This is only possible while you are the only person here.");
			return;
		}
		if (claim.kind === "not_first_owner") {
			error(res, 409, "not_first_owner", "This is only possible on a server that has only ever had you.");
			return;
		}
		res
			.status(200)
			.setHeader("Content-Type", "application/json")
			.json({
				claimed: claim.claimed,
				claimOffered: claim.claimOffered,
				claimPlan: claim.claimPlan,
				displayName: claim.displayName,
				invitingAllowed: claim.invitingAllowed,
				object: "first_invite_check",
				ownership: claim.ownership as unknown as Record<string, unknown> | null,
				signInName: claim.signInName,
			});
	});

	const resolvePublicOrigin = deps.resolvePublicOrigin;
	if (!resolvePublicOrigin) return;

	post("/owner/people/:personId/sign-in-help", requireAdmin, async (req, res: S) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const personId = req.params?.personId ?? "";
		const people = await deps.people.list();
		const target = people.find((person) => person.personId === personId);
		const helper = people.find((person) => person.subjectId === adminSubject(req));
		// The same answer for "no such person" and "did not turn help on": the route exists only for those who did.
		if (!target || !helper || deps.credentialSourceFor(target) !== "app") {
			res.sendNotFound();
			return;
		}
		// The fenced write checks again that the reader is an active admin and the person still has help on.
		const answersAt = Array.isArray(req.body?.answersAt)
			? req.body.answersAt.flatMap((value) => (typeof value === "string" && originOf(value) ? [originOf(value) as string] : []))
			: undefined;
		const issued = await orBusy(res, HELP_LINK_BUSY_MESSAGE, () => issueSignInHelpLink(helper, target, answersAt));
		if (issued === null) return;
		if (issued.kind === "address_gone") {
			error(res, 409, "sign_in_help_address_gone", "This person turned on sign-in help at an address this server no longer uses, so a link would not work. They can find other ways back in on the Forgot password page.");
			return;
		}
		if (issued.kind === "no_address") {
			error(res, 409, "sign_in_help_no_address", "There is no address another device can open.");
			return;
		}
		if (issued.kind !== "issued") {
			res.sendNotFound();
			return;
		}
		// Like an invitation, the token travels in the fragment, so it never reaches a server log.
		const link = new URL("/sign-in-help", issued.origin ?? resolvePublicOrigin(req));
		link.hash = new URLSearchParams({ token: issued.token }).toString();
		res.setHeader("Cache-Control", "no-store").status(201).json({
			object: "sign_in_help_link",
			expiresAt: issued.expiresAt,
			link: link.href,
			name: issued.name,
			// True when the link is on the address the person's browser used, which the console must keep.
			onPersonsAddress: issued.origin !== null,
		});
	});

	get("/owner/people/invites", requireAdmin, async (_req, res: S) => {
		res.setHeader("Cache-Control", "no-store").status(200).json({ invites: await listPeopleInvites() });
	});

	post("/owner/people/invites", requireAdmin, async (req, res: S) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const name = personNameFromInput(field(req, "name"));
		if (name === null) {
			error(res, 400, "invalid_name", INVALID_PERSON_NAME_MESSAGE);
			return;
		}
		// An invitation shows who sent it, so it waits for the admin's own name (personDisplayName: not the placeholder).
		// A chosen name cannot go back to none, so nothing can change between this read and the insert.
		const inviter = await deps.people.findBySubject(adminSubject(req));
		if (inviter && personDisplayName(inviter) === null) {
			error(res, 409, "your_name_required", YOUR_NAME_REQUIRED_MESSAGE);
			return;
		}
		const idempotencyKey = field(req, "idempotencyKey");
		if (idempotencyKey && !INVITE_IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
			error(res, 400, "invalid_idempotency_key", "Use 32 to 64 letters, digits, dashes or underscores.");
			return;
		}
		// S5 reads the fragment on the invite page and submits it in the request body.
		const link = new URL("/invite", resolvePublicOrigin(req));
		const attempt = idempotencyKey
			? { key: idempotencyKey, linkKey: deps.instanceIdentity().peopleInviteKey() }
			: undefined;
		const invite = await createPeopleInvite(adminSubject(req), name, attempt);
		if (invite && "reused" in invite) {
			error(res, 409, "idempotency_key_reused", "That key was used for a different invitation.");
			return;
		}
		if (invite && "closed" in invite) {
			error(res, 409, "invitation_closed", "That invitation was cancelled or has been used. Make a new one if you still want to invite them.");
			return;
		}
		if (!invite) {
			error(res, 409, "first_invite_check_required", "Complete the ownership check before inviting someone.");
			return;
		}
		const { token, ...details } = invite;
		link.hash = new URLSearchParams({ token }).toString();
		res.setHeader("Cache-Control", "no-store").status(201).json({
			...details,
			hasOutsideAddress: deps.hasOutsideAddress,
			link: link.href,
		});
	});

	post("/owner/people/invites/:inviteId/cancel", requireAdmin, async (req, res: S) => {
		if (!deps.csrfAuthorized(req, res)) return;
		if (!(await cancelPeopleInvite(adminSubject(req), req.params?.inviteId ?? ""))) {
			unavailableInvite(res);
			return;
		}
		if (wantsHtml(req)) res.status(303).setHeader("Location", "/owner/people").end();
		else res.status(204).end();
	});

	/**
	 * With `heldToken`, a browser that is signed in here also learns whether that invite is still open, and
	 * nothing else about it: the invite page keeps a saved invite it can still use after signing out, and
	 * forgets one that was used, cancelled or has expired.
	 */
	async function mayAcceptInvite(req: R, res: S, heldToken?: string): Promise<boolean> {
		res.setHeader("Cache-Control", "no-store");
		if (!deps.enabled) {
			error(res, 404, "owner_auth_disabled", "Owner sign-in is disabled.");
			return false;
		}
		if (!deps.csrfAuthorized(req, res)) return false;
		if (!(await deps.readSession(req))) return true;
		const message = "Sign out to accept this invite.";
		if (heldToken === undefined) {
			error(res, 409, "already_signed_in", message);
			return false;
		}
		const invite = (await previewPeopleInvite(heldToken)) ? "open" : "ended";
		res.status(409).setHeader("Content-Type", "application/json").json({ error: { code: "already_signed_in", message, invite } });
		return false;
	}

	post("/owner/invite/preview", async (req, res) => {
		if (!(await mayAcceptInvite(req, res, field(req, "token")))) return;
		const invite = await previewPeopleInvite(field(req, "token"));
		if (!invite) {
			unavailableInvite(res);
			return;
		}
		// What the server's recovery kit could unlock: nothing, the saved sign-ins, or those and the stored data.
		// The invite page words what the admin's backup key can do from this; a scope name, never a key.
		res.status(200).json({ ...invite, recoveryKit: recoveryKitScope() });
	});

	post("/owner/invite/accept", async (req, res) => {
		if (!(await mayAcceptInvite(req, res))) return;
		const token = field(req, "token");
		if (!(await previewPeopleInvite(token))) {
			unavailableInvite(res);
			return;
		}
		// Left empty, the invitation's name is kept; typed, it follows the name rule.
		const typedName = field(req, "name").trim();
		const name = typedName === "" ? "" : personNameFromInput(typedName);
		const signInName = field(req, "signInName").trim().toLowerCase();
		const password = field(req, "password");
		if (name === null || !SIGN_IN_NAME_PATTERN.test(signInName)) {
			error(res, 400, "invalid_invite_profile", "Enter a valid name and sign-in name.");
			return;
		}
		if (Array.from(password).length < OWNER_PASSWORD_MIN_LENGTH) {
			error(res, 400, "owner_password_too_short", NEW_PASSWORD_TOO_SHORT);
			return;
		}
		if (isBlockedOwnerPassword(password)) {
			error(res, 400, "owner_password_too_common", OWNER_PASSWORD_TOO_COMMON_MESSAGE);
			return;
		}
		const recoveryCode = generateRecoveryCode();
		const accepted = await redeemPeopleInvite({
			token,
			name,
			recoveryCodeHash: hashRecoveryCode(recoveryCode),
			signInName,
			verifier: await createOwnerPasswordVerifier(password),
		});
		if (accepted.kind === "name_taken") {
			error(res, 409, "sign_in_name_taken", SIGN_IN_NAME_TAKEN_MESSAGE);
			return;
		}
		if (accepted.kind !== "joined") {
			unavailableInvite(res);
			return;
		}
		const signedIn = await deps.finishSignIn(req, res, accepted.person);
		res.status(201).json({ recoveryCode, signedIn, signInName });
	});
}
