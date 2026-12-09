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
 *   GET  /owner/people/first-invite        has the first-invite check passed?
 *   POST /owner/people/first-invite        pick the admin's sign-in name, run the check, record the result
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

import { UNNAMED_ACCOUNT_LABEL } from "@pdpp/display";
import {
	escapeHtml,
	readHostedThemeChoiceFromCookieHeader,
	renderHostedDocument,
	renderPageIntro,
} from "./hosted-ui.ts";
import type { InstanceIdentity } from "./instance-identity.ts";
import { renderCsrfHiddenField } from "./owner-csrf.ts";
import type { OwnerLoginRateLimiter } from "./owner-login-rate-limit.ts";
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
import { personScopeFromCheckedSubject, systemScope } from "./person-scope.ts";
import { listPeopleRetainedBytes, listPersonRetainedBytes } from "./retained-size-read-model.ts";
import { listActiveOidcSubjects, readOidcConfig } from "./stores/people-oidc-store.ts";
import {
	cancelPeopleInvite,
	changePersonAccess,
	createPeopleInvite,
	INVITE_IDEMPOTENCY_KEY_PATTERN,
	listPeopleInvites,
	PERSON_REMOVAL_RETENTION_SECONDS,
	type PeopleStore,
	type PersonAccessAction,
	type PersonRecord,
	personDisplayName,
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

export interface PeopleRouteDeps<R extends Req, S extends Res> {
	readonly credentialSourceFor: (
		person: PersonRecord,
	) => "app" | "env" | "desktop" | "disabled";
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
	readonly loginRateLimiter: OwnerLoginRateLimiter;
	readonly passwordMatches: (
		person: PersonRecord,
		submitted: string,
	) => Promise<{ matched: boolean }>;
	readonly onPersonAccessChanged?: (subjectId: string, action: PersonAccessAction) => void;
	readonly onPersonAdminAccessLost?: (subjectId: string) => Promise<void>;
	readonly people: PeopleStore;
	readonly providerName: string;
	readonly readOpenAdministrator?: NonNullable<ReadAuthorityDeps["recheckOpenAdministrator"]>;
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
const INVITATIONS_BUSY_MESSAGE = "Couldn't turn on invitations. Try again.";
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

/** The design lead's ruled sentence for the recovery code; both versions of the page say it, word for word. */
const RECOVER_WITH_CODE = "Enter your recovery code and choose a new password. You will need to sign in again on every device.";

/** The lede of the "Forgot password?" page of a server with several people (the same sentence as #1404's page). */
const SIGNED_IN_DEVICE_CANNOT_RESET = "A device that is still signed in keeps working. It can’t set a new password without the old one.";

/** The last two ways on the "Forgot password?" page of a server with several people. Names nobody. */
const RECOVER_OTHER_WAYS = `
<section class="hosted-ui-surface">
  <h2>Ask the person who manages this DataConnect</h2>
  <p>If you turned on help, ask them for a link to choose a new password.</p>
</section>
<section class="hosted-ui-surface">
  <h2>If you can’t get back in</h2>
  <p>Your records, connections and app approvals here can't be reached again. Sources you connect again will bring back what those services still keep. Files you uploaded and history a service no longer keeps are gone.</p>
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
		eyebrow = "Sign-in",
	): void {
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.status(status).send(
			renderHostedDocument({
				body: [
					renderPageIntro({ eyebrow, lede, title }),
					bodyHtml,
				].join("\n"),
				providerName: deps.providerName,
				themeChoice: readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
				title: `${deps.providerName} — ${title}`,
			}),
		);
	}

	/** Who the recovery form can let back in: someone who may sign in, with the app's own password and a stored code. */
	function mayRecoverWithCode(person: PersonRecord): boolean {
		return person.hasRecoveryCode && person.removedAt === null && person.pausedAt === null && deps.credentialSourceFor(person) === "app";
	}

	async function recoverForm(
		req: R,
		res: S,
		status: number,
		problem: string | null,
	): Promise<void> {
		const askName = await deps.signInNameRequired();
		const csrf = deps.ensureCsrfToken(req, res);
		// With several people the page lists the ways back in that work without the old password, in order. Change
		// password asks for the old one, so a signed-in device is not one of them. The code way is offered only while
		// someone has a code. One person alone keeps today's page.
		// Offered while someone could use it: the same rule the form's answer applies (signed-in person, the app's own
		// password, a stored code). The page does not know who is asking, so it says nothing about any one person.
		const codeWay = !askName || (await deps.people.list()).some(mayRecoverWithCode);
		page(
			req,
			res,
			status,
			"Forgot your password?",
			askName ? SIGNED_IN_DEVICE_CANNOT_RESET : RECOVER_WITH_CODE,
			`${codeWay ? `<form class="hosted-ui-surface" method="POST" action="/owner/recover">
  ${renderCsrfHiddenField(csrf)}
  ${problem ? `<div class="hosted-ui-error" role="alert">${escapeHtml(problem)}</div>` : ""}
  ${askName ? '<div class="hosted-ui-field"><label for="r-name">Sign-in name</label><input id="r-name" name="signInName" autocapitalize="none" autocomplete="username" required /></div>' : ""}
  <div class="hosted-ui-field"><label for="r-code">Recovery code</label><input id="r-code" name="recoveryCode" autocomplete="off" required /></div>
  <div class="hosted-ui-field"><label for="r-pw">New password</label><input id="r-pw" type="password" name="newPassword" minlength="${OWNER_PASSWORD_MIN_LENGTH}" autocomplete="new-password" required /></div>
  ${askName ? `<p>${RECOVER_WITH_CODE}</p>` : ""}
  <div class="hosted-ui-actions"><button type="submit" class="hosted-ui-button" data-variant="primary">Set new password</button></div>
</form>` : ""}${askName ? RECOVER_OTHER_WAYS : ""}`,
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
		// Same throttle as sign-in, by address and by name: a recovery code is guessed like a password.
		const retryAfter = deps.loginRateLimiter.check(
			req as never,
			signInName || undefined,
		);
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
		const newPassword = field(req, "newPassword");
		if (Array.from(newPassword).length < OWNER_PASSWORD_MIN_LENGTH) {
			error(
				res,
				400,
				"owner_password_too_short",
				`New passwords must be at least ${OWNER_PASSWORD_MIN_LENGTH} characters long.`,
			);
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
		// The new verifier costs the same for every request, so a wrong name, a
		// wrong code and a right code take the same time.
		const newVerifier = await createOwnerPasswordVerifier(newPassword);
		const person = await deps.findPersonToSignIn(signInName);
		const newCode = generateRecoveryCode();
		const recovered =
			person !== null &&
			mayRecoverWithCode(person) &&
			(await deps.people.recoverPassword({
				newRecoveryCodeHash: hashRecoveryCode(newCode),
				newVerifier,
				personId: person.personId,
				recoveryCodeHash: hashRecoveryCode(field(req, "recoveryCode")),
			}));
		if (!recovered) {
			if (wantsHtml(req)) {
				await recoverForm(req, res, 401, "That recovery code did not work.");
				return;
			}
			error(
				res,
				401,
				"owner_recovery_invalid",
				"That recovery code did not work.",
			);
			return;
		}
		deps.loginRateLimiter.recordSuccess(req as never, signInName || undefined);
		showNewCode(req, res, newCode);
	});

	post("/owner/recovery-code", async (req, res) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const current = await deps.requireSignedIn(req, res);
		if (!current) return;
		const person = await deps.people.findBySubject(current.sub);
		if (!person || deps.credentialSourceFor(person) !== "app") {
			error(
				res,
				409,
				"owner_recovery_unavailable",
				"This password is managed outside the app, so it has no recovery code.",
			);
			return;
		}
		const retryAfter = deps.loginRateLimiter.check(req as never);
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
		deps.loginRateLimiter.recordSuccess(req as never);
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

	get("/owner/people", pageAdmin, async (req, res) => {
		const subjectId = adminSubject(req);
		const rosterScope = deps.enabled
			? systemScope("signed-in administrator's People roster")
			: personScopeFromCheckedSubject(subjectId, "read_authority");
		const [people, totals, invites, activeProvider, canBeHelped] = await Promise.all([
			rosterScope.kind === "system"
				? deps.people.list()
				: deps.people.findBySubject(rosterScope.personId).then((person) => person ? [person] : []),
			rosterScope.kind === "system" ? listPeopleRetainedBytes(rosterScope) : listPersonRetainedBytes(rosterScope),
			rosterScope.kind === "system" ? listPeopleInvites() : [],
			readOidcConfig("active"),
			// With sign-in off the roster is the administrator's own row, and nobody can be helped.
			rosterScope.kind === "system" ? listPeopleWhoCanBeHelped() : new Set<string>(),
		]);
		const providerContacts = activeProvider
			? await listActiveOidcSubjects(activeProvider.revision, rosterScope)
			: new Map<string, string | null>();
		const actor = people.find((person) => person.subjectId === subjectId);
		const now = Math.floor(Date.now() / 1000);
		const entries = people.filter((person) => person.purgedAt === null).map((person) => ({
			id: person.personId,
			current: person.personId === actor?.personId,
			// The person turned on admin help, has their own password and is active; never the admin's own row.
			canHelpSignIn: person.personId !== actor?.personId && canBeHelped.has(person.personId) && deps.credentialSourceFor(person) === "app",
			canRestore: person.removedAt === null
				? person.pausedAt !== null
				: person.removedAt + PERSON_REMOVAL_RETENTION_SECONDS > now,
			name: personDisplayName(person) ?? UNNAMED_ACCOUNT_LABEL,
			signInName: person.signInName,
			// The service's email (else username): the line under the name for a person who signs in through it.
			signInContact: providerContacts.get(person.subjectId) ?? null,
			signInMethod: [
				deps.credentialSourceFor(person) === "disabled" ? null : "Password",
				providerContacts.has(person.subjectId) ? activeProvider?.label ?? null : null,
			].filter((method): method is string => method !== null).join(" and ") || "Unavailable",
			isAdmin: person.isAdmin,
			removedAt: person.removedAt,
			pausedAt: person.pausedAt,
			storageBytes: totals.get(person.subjectId) ?? null,
		}));
		res.setHeader("Cache-Control", "no-store");
		if (!wantsHtml(req)) {
			const management = req.query?.view === "management";
			res.status(200).json({
				people: entries.map((person) => ({
					...(management ? { id: person.id, current: person.current, canRestore: person.canRestore, canHelpSignIn: person.canHelpSignIn } : {}),
					name: person.name,
					signInName: person.signInName,
					signInContact: person.signInContact,
					signInMethod: person.signInMethod,
					role: person.isAdmin ? "admin" : "person",
					state: person.removedAt !== null ? "being removed" : person.pausedAt !== null ? "paused" : "active",
					storageBytes: person.storageBytes,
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
			});
			return;
		}
		const csrf = deps.ensureCsrfToken(req, res);
		const numbers = new Intl.NumberFormat("en");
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
			const inactiveActions = self ? "" : [
				person.canRestore ? accessForm("restore", person.removedAt === null ? "Let back in" : "Bring back") : "",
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
					<dt>Sign-in method</dt><dd>${person.signInMethod}</dd>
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
		page(req, res, 200, "People", entries.length === 1 && invites.length === 0 ? "Just you so far." : "",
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
		const result = await orBusy(res, PERSON_BUSY_MESSAGE, () => changePersonAccess(input));
		if (!result) return;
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
		await updateAccess(req, res, { action: "remove", actorSubject: current.sub });
	});

	get("/owner/people/first-invite", pageAdmin, async (req, res: S) => {
		const admin = await deps.people.findBySubject(adminSubject(req));
		res
			.status(200)
			.setHeader("Content-Type", "application/json")
			.json({
				hasOutsideAddress: deps.hasOutsideAddress,
				// Only the placeholder the first person starts with is withheld; a chosen name, even "Admin", is theirs.
				displayName: admin && admin.nameSource !== "default" ? admin.name : null,
				invitingAllowed: (await deps.people.readInvitingAllowedAt()) !== null,
				object: "first_invite_check",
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
			error(res, 409, "sign_in_help_unavailable", "Admin help is only for people who sign in with a password here.");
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
		// The session gate comes before the body, as for every other owner write.
		const person = await signedInWithAppPassword(req, res);
		if (!person) return;
		const on = req.body?.on;
		if (typeof on !== "boolean") {
			error(res, 400, "invalid_sign_in_help", "Say whether admin help is on.");
			return;
		}
		// Turning help on gives an admin a way in, so it takes the person's password, as a new recovery code does.
		// Turning it off only takes that way away, so a signed-in session is enough.
		if (on) {
			const retryAfter = deps.loginRateLimiter.check(req as never);
			if (retryAfter !== null) {
				res.setHeader("Retry-After", String(retryAfter));
				error(res, 429, "owner_login_rate_limited", "Too many attempts. Retry after the indicated delay.");
				return;
			}
			if (!(await deps.passwordMatches(person, field(req, "currentPassword"))).matched) {
				error(res, 401, "owner_password_invalid", "Current password is incorrect.");
				return;
			}
			deps.loginRateLimiter.recordSuccess(req as never);
		}
		// A link will work only in this browser: it keeps the secret, the server keeps its hash and the address the
		// browser used (its Origin), so a link is made where that secret is sent.
		const deviceSecret = on ? newSignInHelpDeviceSecret() : null;
		const changed = await orBusy(res, SIGN_IN_HELP_BUSY_MESSAGE, () =>
			setSignInHelp(person, deviceSecret ? { on: true, deviceSecret, origin: requestOrigin(req) } : { on: false }));
		if (changed === null) return;
		if (changed === "unavailable") {
			error(res, 409, "sign_in_help_unavailable", "Admin help is only for people who sign in with a password here.");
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

	function unavailableHelpLink(res: S, link: NotThisBrowser | null): void {
		if (link) {
			// Only the browser where the person turned help on, at the address it used, can use the link. The page
			// sends the person to their recovery code only when they have one.
			const [code, message] = link.refused === OTHER_BROWSER
				? ["sign_in_help_other_browser", "Only the browser where sign-in help was turned on can use this link."]
				: ["sign_in_help_address_changed", "This server's address is not the one sign-in help was turned on at."];
			res.status(403).setHeader("Content-Type", "application/json").json({ error: { code, message }, hasRecoveryCode: link.hasRecoveryCode });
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
			unavailableHelpLink(res, link);
			return;
		}
		res.status(200).json({ object: "sign_in_help_link", helperName: link.helperName, signInName: link.signInName });
	});

	post("/owner/sign-in-help/use", async (req, res) => {
		if (!(await mayUseHelpLink(req, res))) return;
		const token = field(req, "token");
		const link = await usableHelpLink(req, token);
		if (link === null || "refused" in link) {
			unavailableHelpLink(res, link);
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
			unavailableHelpLink(res, used);
			return;
		}
		// No session is made here, for anyone: the person signs in with the password they just chose.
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
			error(res, 409, "sign_in_help_address_gone", "This person turned on admin help at an address this server is no longer set up to use, so a link would not work. They can find the ways back in on the Forgot password page.");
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
		const name = field(req, "name").trim();
		if (!name || name.length > 100) {
			error(res, 400, "invalid_name", "Enter a name of 1 to 100 characters.");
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

	async function mayAcceptInvite(req: R, res: S): Promise<boolean> {
		res.setHeader("Cache-Control", "no-store");
		if (!deps.enabled) {
			error(res, 404, "owner_auth_disabled", "Owner sign-in is disabled.");
			return false;
		}
		if (!deps.csrfAuthorized(req, res)) return false;
		if (!(await deps.readSession(req))) return true;
		error(res, 409, "already_signed_in", "Sign out to accept this invite.");
		return false;
	}

	post("/owner/invite/preview", async (req, res) => {
		if (!(await mayAcceptInvite(req, res))) return;
		const invite = await previewPeopleInvite(field(req, "token"));
		if (!invite) {
			unavailableInvite(res);
			return;
		}
		res.status(200).json(invite);
	});

	post("/owner/invite/accept", async (req, res) => {
		if (!(await mayAcceptInvite(req, res))) return;
		const token = field(req, "token");
		if (!(await previewPeopleInvite(token))) {
			unavailableInvite(res);
			return;
		}
		const name = field(req, "name").trim();
		const signInName = field(req, "signInName").trim().toLowerCase();
		const password = field(req, "password");
		if (name.length > 100 || !SIGN_IN_NAME_PATTERN.test(signInName)) {
			error(res, 400, "invalid_invite_profile", "Enter a valid name and sign-in name.");
			return;
		}
		if (Array.from(password).length < OWNER_PASSWORD_MIN_LENGTH) {
			error(res, 400, "owner_password_too_short", `New passwords must be at least ${OWNER_PASSWORD_MIN_LENGTH} characters long.`);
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
