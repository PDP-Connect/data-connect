// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readHostedThemeChoiceFromCookieHeader, renderActionRow, renderHostedDocument, renderPageIntro } from "./hosted-ui.ts";
import { OWNER_CSRF_FIELD_NAME } from "./owner-csrf.ts";
import { isBlockedOwnerPassword } from "./owner-password-blocklist.ts";
import type { OwnerPasswordCheckResult } from "./owner-password-check.ts";
import { createOwnerPasswordVerifier, OWNER_PASSWORD_MIN_LENGTH, type OwnerPasswordVerifier } from "./owner-password-verifier.ts";
import type { PeopleRouteApp } from "./owner-people-routes.ts";
import { parseCookieHeader, type OwnerSessionProviderProof, type OwnerSessionRecord } from "./owner-session.ts";
import {
	type AdmissionRule,
	DEFAULT_GROUPS_CLAIM,
	didYouMean,
	MAX_RULE_GROUPS,
	previewRule,
	ruleGroupsFromInput,
} from "./people-admission.ts";
import { isOidcIssuer, newOidcSecret, type OidcIdentity, startOidc } from "./people-oidc.ts";
import { fenceGaveUp } from "./people-fence-retry.ts";
import { type ReadAuthority, readAuthorityMiddleware } from "./read-authority.ts";
import { CredentialEncryptionError } from "./stores/credential-encryption.ts";
import { isoNow, storedGroups, UPSERT_LAST_GROUPS_SQL } from "./stores/people-admission-sql.ts";
import {
	adminSeesGroups,
	allowAgain,
	decideServiceArrival,
	joiningReady,
	listNotLetBack,
	listTurnedAway,
	previewPeople,
	readAdmission,
	recordLastGroups,
	recordTurnedAway,
	saveAdmission,
	seenGroupNames,
} from "./stores/people-admission-store.ts";
import { FirstPasswordFenceError, SignInNameTakenError } from "./stores/owner-password-verifier-store.ts";
import {
	applyServiceProfile,
	beginOidcTest,
	disableOidc,
	enableOidc,
	findOidcLoginSubject,
	findOidcPersonSubject,
	hasActiveOidcLink,
	isOidcIdentityLinked,
	isPersonLinkedToActiveOidc,
	isPersonWaitingOnActiveOidc,
	linkOidcIdentity,
	listProviderOnlyNames,
	readOidcConfig,
	recordOidcTest,
	saveOidcDraft,
	unlinkOidcIdentity,
} from "./stores/people-oidc-store.ts";
import {
	isLiveAdmin,
	joinThroughService,
	type PeopleStore,
	type PersonRecord,
	previewPeopleInvite,
	SIGN_IN_NAME_PATTERN,
	sqlAll,
} from "./stores/people-store.ts";

const BASE = "/owner/provider";
const SETTINGS = "/settings/how-people-sign-in";
const MY_SIGN_IN = "/settings/sign-in";
const ATTEMPT_SECONDS = 600;
/** Confirming a first password is quicker than linking an account: the provider's fresh sign-in is only good this long. */
const PASSWORD_PROOF_SECONDS = 300;
const MAX_ATTEMPTS = 256;

type Purpose =
	| { kind: "test"; admin: OwnerSessionRecord; proofExpires: number }
	| { kind: "reauth"; admin: OwnerSessionRecord; draftRevision: string }
	| { kind: "invite"; token: string }
	/** `proofExpires`: when the typed password stops being proof, 600 s after it was checked, however long the rest takes. */
	| { kind: "link"; session: OwnerSessionRecord; proofExpires: number }
	/**
	 * A password set without the old one, held (as a verifier, never the text) until the provider confirms the same
	 * person with a fresh sign-in: a first password for someone who signs in only through the provider, or a new one
	 * for someone who forgot theirs. `signInName` is the name to give them, when they have none. `replacing` is the
	 * revision of the password being replaced, null for a first password; a password changed meanwhile is kept.
	 */
	| {
		kind: "password"; session: OwnerSessionRecord; verifier: OwnerPasswordVerifier; signInName: string | null;
		replacing: string | null; proofExpires: number;
	}
	| { kind: "login"; returnTo: string };

interface BoundAttempt {
	browser: string;
	purpose: Purpose;
	revision: string;
	expires: number;
}

type LoginFailure = "provider_invite_required" | "provider_person_unavailable" | "provider_login_incomplete";

type TestFailure =
	| "provider_admin_required"
	| "provider_existing_proof_required"
	| "provider_password_rate_limited"
	| "stale_provider_config"
	| "provider_discovery_failed"
	| "provider_busy"
	| "invalid_provider_attempt"
	| "provider_cancelled"
	| "invalid_provider_response"
	| "provider_verification_failed"
	| "provider_test_conflict";

/** What a signed-in person is told when adding the provider to their own sign-in fails. */
type LinkFailure =
	| "provider_session_required"
	| "provider_no_other_way_in"
	| "provider_link_password_required"
	| "provider_password_rate_limited"
	| "provider_disabled"
	| "provider_already_linked"
	| "provider_identity_already_linked"
	| "stale_provider_config"
	| "provider_discovery_failed"
	| "provider_busy"
	| "invalid_provider_attempt"
	| "provider_cancelled"
	| "invalid_provider_response"
	| "provider_verification_failed"
	| "provider_person_unavailable";

/** What a signed-in person is told when adding a first password, confirmed through the provider, fails. */
type PasswordFailure =
	| "provider_session_required"
	| "provider_disabled"
	| "provider_not_linked"
	| "provider_password_unavailable"
	| "provider_wrong_account"
	| "owner_password_changed"
	| "owner_password_too_short"
	| "owner_password_too_common"
	| "owner_password_mismatch"
	| "sign_in_name_invalid"
	| "sign_in_name_taken"
	| "stale_provider_config"
	| "provider_discovery_failed"
	| "provider_busy"
	| "invalid_provider_attempt"
	| "provider_cancelled"
	| "invalid_provider_response"
	| "provider_verification_failed";

const passwordFailures: ReadonlySet<string> = new Set<PasswordFailure>([
	"stale_provider_config", "provider_discovery_failed", "provider_busy", "invalid_provider_attempt",
	"provider_cancelled", "invalid_provider_response", "provider_verification_failed",
]);

const linkFailures: ReadonlySet<string> = new Set<LinkFailure>([
	"stale_provider_config", "provider_discovery_failed", "provider_busy", "invalid_provider_attempt",
	"provider_cancelled", "invalid_provider_response", "provider_verification_failed",
]);

type InvitePurpose = Extract<Purpose, { kind: "invite" }>;
type LoginPurpose = Extract<Purpose, { kind: "login" }>;

type Attempt = BoundAttempt & (
	| { stage: "authorization"; exchange: Awaited<ReturnType<typeof startOidc>>["exchange"] }
	| { stage: "confirmation"; purpose: InvitePurpose; identity: OidcIdentity }
	| { stage: "invite-retry"; purpose: InvitePurpose }
	/** A newcomer the rule admits, waiting for their Join. Who they are is held here, never sent back by the browser. */
	| { stage: "join"; purpose: LoginPurpose; identity: OidcIdentity }
);

interface Request {
	readonly body?: Record<string, unknown>;
	readonly headers: { readonly accept?: string; readonly cookie?: string };
	readonly query?: Record<string, unknown>;
	readAuthority?: ReadAuthority;
}

interface Response {
	end(): void;
	json(body: Record<string, unknown>): Response;
	send(body: string): Response;
	sendNotFound(): Response;
	setHeader(name: string, value: string): Response;
	status(code: number): Response;
}

function field(input: Record<string, unknown> | undefined, key: string): string {
	const value = input?.[key];
	return typeof value === "string" ? value : "";
}

function error(res: Response, status: number, code: string): void {
	res.status(status).json({ error: { code } });
}

function safeConfiguredOrigin(value: unknown): string | null {
	if (typeof value !== "string" || !/^https?:\/\//i.test(value)) {
		return null;
	}
	try {
		const url = new URL(value);
		if (url.username || url.password || url.href !== `${url.origin}/`) {
			return null;
		}
		return url.origin;
	} catch {
		return null;
	}
}

function isAdminTest(purpose: Purpose): boolean {
	return purpose.kind === "test" || purpose.kind === "reauth";
}

function returnsHtml(req: Request): boolean {
	return req.headers.accept?.includes("text/html") === true;
}

function returnToSettings(res: Response, outcome: "success" | TestFailure): void {
	res.status(303).setHeader("Location", `${SETTINGS}?test=${outcome}`).end();
}

function returnToMySignIn(res: Response, outcome: "success" | "unlinked" | LinkFailure): void {
	res.status(303).setHeader("Location", `${MY_SIGN_IN}?link=${outcome}`).end();
}

function replyPasswordFailure(req: Request, res: Response, status: number, failure: PasswordFailure): void {
	if (returnsHtml(req)) res.status(303).setHeader("Location", `${MY_SIGN_IN}?password=${failure}`).end();
	else error(res, status, failure);
}

function replyLinkFailure(req: Request, res: Response, status: number, failure: LinkFailure): void {
	if (returnsHtml(req)) returnToMySignIn(res, failure);
	else error(res, status, failure);
}

function replyTestFailure(req: Request, res: Response, status: number, failure: TestFailure): void {
	if (returnsHtml(req)) returnToSettings(res, failure);
	else error(res, status, failure);
}

function renderInviteSignIn(
	req: Request,
	res: Response,
	{ title, lede, csrf, proof, confirm = false }: {
		title: string; lede?: string; csrf: string; proof?: string; confirm?: boolean;
	},
): void {
	const hiddenCsrf = { name: OWNER_CSRF_FIELD_NAME, value: csrf };
	const actions = proof ? [
		...(confirm ? [{
			action: `${BASE}/confirm`, label: "Join DataConnect", variant: "primary",
			hidden: [hiddenCsrf, { name: "confirmation", value: proof }],
		}] : []),
		{
			action: `${BASE}/invite`, label: "Use a different sign-in", variant: "secondary",
			hidden: [hiddenCsrf, { name: "retry", value: proof }],
		},
	] : [];
	res.setHeader("Content-Type", "text/html; charset=utf-8").send(renderHostedDocument({
		title,
		providerName: "DataConnect",
		consoleStyle: true,
		themeChoice: readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
		body: renderPageIntro({ title, lede }) + renderActionRow(actions),
	}));
}

function replyInviteUnavailable(req: Request, res: Response): void {
	if (!returnsHtml(req)) return error(res, 404, "invite_unavailable");
	res.status(404);
	renderInviteSignIn(req, res, {
		title: "This invite can’t be used any more.",
		lede: "Ask the person who invited you for a new one.",
		csrf: "",
	});
}

/**
 * The join page for a newcomer the rule admits (R26 item 8): never a silent new account. The Join button carries only
 * the handle of this browser's attempt; who is joining comes from the service's signed answer the server holds.
 */
function renderJoinPage(
	req: Request,
	res: Response,
	{ csrf, handle, identity, label, returnTo }: { csrf: string; handle: string; identity: OidcIdentity; label: string; returnTo: string },
): void {
	const title = identity.name ? `Join DataConnect as ${identity.name}?` : "Join DataConnect?";
	const shownAs = identity.contact ?? identity.email;
	const hiddenCsrf = { name: OWNER_CSRF_FIELD_NAME, value: csrf };
	const passwordSignIn = `/owner/login?return_to=${encodeURIComponent(returnTo)}`;
	res.setHeader("Content-Type", "text/html; charset=utf-8").send(renderHostedDocument({
		title,
		providerName: "DataConnect",
		consoleStyle: true,
		themeChoice: readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
		body: [
			renderPageIntro({ title, lede: shownAs ? `You’re signed in to ${label} as ${shownAs}.` : `You’re signed in to ${label}.` }),
			renderActionRow([{ action: `${BASE}/join`, label: "Join", variant: "primary", hidden: [hiddenCsrf, { name: "join", value: handle }] }]),
			`<p class="pdpp-body">Already have a DataConnect here? <a href="${escapeAttribute(passwordSignIn)}">Sign in with your password</a>, then add ${escapeText(label)} in Settings.</p>`,
			renderActionRow([{
				action: `${BASE}/login`, label: "Use a different account", variant: "secondary",
				hidden: [hiddenCsrf, { name: "return_to", value: returnTo }, { name: "choose_account", value: "1" }],
			}]),
		].join("\n"),
	}));
}

function escapeText(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}
const escapeAttribute = escapeText;

function privateResponse(res: Response): void {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("Referrer-Policy", "no-referrer");
}

function statusOf(config: Awaited<ReturnType<typeof readOidcConfig>>, sessionHash?: string) {
	return config && {
		issuer: config.issuer,
		clientId: config.client_id,
		hasClientSecret: config.sealed_client_secret !== null,
		label: config.label,
		revision: config.revision,
		tested: sessionHash !== undefined && config.tested_session_id_hash === sessionHash &&
			config.tested_person_id !== null && Number(config.tested_until) > Date.now(),
	};
}

export function attachOwnerProviderRoutes<R extends Request, S extends Response>(app: PeopleRouteApp<R, S>, deps: {
	people: PeopleStore;
	origin: string | null;
	requestOrigin(req: R): string | undefined;
	readSession(req: R): Promise<OwnerSessionRecord | null>;
	csrfAuthorized(req: R, res: S): boolean;
	ensureCsrfToken(req: R, res: S): string;
	finishSignIn(req: R, res: S, person: PersonRecord, proof?: OwnerSessionProviderProof): Promise<boolean>;
	appendCookie(res: S, cookie: string): void;
	returnTo(input: string): string;
	renderLoginFailure(req: R, res: S, failure: { error: LoginFailure; returnTo: string; status: number }): Promise<void>;
	passwordBackedInstallOwner(): string | null;
	/**
	 * Whether a fresh sign-in with the provider may set this person's password without the old one: "first" for someone
	 * with no password of their own, "replace" for someone whose password DataConnect keeps (they forgot it), null for
	 * a password kept elsewhere (the server's environment, or the desktop app). The one rule, asked when the request
	 * starts and again when the provider answers.
	 */
	passwordThroughProvider(person: PersonRecord): "first" | "replace" | null;
	/** The revision of the person's password now; null when they have none. */
	passwordRevision(subjectId: string): Promise<string | null>;
	/**
	 * The one writer of a password set through the provider: sets it, with the sign-in name when one is given, in one
	 * step, and ends the person's tokens for scripts and tools. A first password (`replacing` null) keeps the session
	 * `sessionIdHash` signed in and signs out the others; false when they already have a password. A replacement signs
	 * out every session, that one too, as the reset words say; false when their password is no longer that revision.
	 * Throws `SignInNameTakenError` and writes nothing when the name is taken. The proof's deadline, the provider's
	 * revision and the session are checked inside the write itself.
	 */
	setPasswordThroughProvider(
		person: PersonRecord,
		verifier: OwnerPasswordVerifier,
		sessionIdHash: string,
		signInName: string | undefined,
		/** What the write rests on, re-checked inside it: a failure throws `FirstPasswordFenceError` and writes nothing. */
		proof: { revision: string; identity: OidcIdentity; deadline: number },
		replacing: string | null,
	): Promise<boolean>;
	verifyCurrentPassword(req: R, person: PersonRecord, password: string): Promise<OwnerPasswordCheckResult>;
	resumeApproval(challengeId: string, person: PersonRecord): Promise<string | null>;
	endSession(req: R, res: S): Promise<void>;
}): void {
	const callback = `${deps.origin}${BASE}/callback`;
	const secure = deps.origin?.startsWith("https:") === true;
	const cookieName = secure ? "__Host-pdpp_people_oidc" : "pdpp_people_oidc";
	const cookiePath = secure ? "/" : BASE;
	const attempts = new Map<string, Attempt>();
	const requireAdmin = readAuthorityMiddleware<R, S>(
		{ people: deps.people, readSession: (req) => deps.readSession(req as R) },
		{ purpose: "server_page", refuse: (res, refusal) => {
			if (refusal.code === "not_admin") res.sendNotFound();
			else error(res, refusal.status, refusal.code);
		} },
	);

	function onOrigin(req: R, res: S): boolean {
		privateResponse(res);
		if (!deps.origin) {
			error(res, 404, "provider_origin_unconfigured");
			return false;
		}
		if (deps.requestOrigin(req) === deps.origin) return true;
		const configuredOrigin = safeConfiguredOrigin(deps.origin);
		if (configuredOrigin) {
			res.status(400).json({ error: { code: "provider_origin_mismatch", configured_origin: configuredOrigin } });
		} else {
			error(res, 400, "provider_origin_mismatch");
		}
		return false;
	}

	function browserCookie(res: S, value: string, age: number): void {
		deps.appendCookie(res, `${cookieName}=${value}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`);
	}

	async function bindingMatches(req: R, purpose: Purpose): Promise<boolean> {
		const current = await deps.readSession(req);
		if (purpose.kind === "link" || purpose.kind === "password") {
			return current?.idHash === purpose.session.idHash && current.sub === purpose.session.sub;
		}
		return purpose.kind === "test" || purpose.kind === "reauth"
			? current?.idHash === purpose.admin.idHash && current.sub === purpose.admin.sub
			: current === null;
	}

	/** The attempt this browser started for `state`, spent on first use, and whether its time is still running. */
	function spendAttempt(req: R, state: string, stage: Attempt["stage"]): { attempt: Attempt; live: boolean } | undefined {
		const attempt = attempts.get(state);
		if (!attempt || attempt.stage !== stage || attempt.browser !== parseCookieHeader(req.headers.cookie)[cookieName]) {
			return undefined;
		}
		attempts.delete(state);
		return { attempt, live: attempt.expires > Date.now() };
	}

	function takeAttempt(req: R, state: string, stage: Attempt["stage"]): Attempt | undefined {
		const spent = spendAttempt(req, state, stage);
		return spent?.live ? spent.attempt : undefined;
	}

	/**
	 * A browser back from the service with an attempt this server cannot use: it ran out of time (a slow second step at
	 * the service is enough), was already used, or began in another browser. A signed-in person goes back to their
	 * sign-in settings; anyone else gets the sign-in page, with the password form and the way to try the service again.
	 */
	async function replyUnknownAttempt(req: R, res: S): Promise<void> {
		if (!returnsHtml(req)) return error(res, 400, "invalid_provider_attempt");
		if (await deps.readSession(req)) return returnToMySignIn(res, "invalid_provider_attempt");
		await deps.renderLoginFailure(req, res, { error: "provider_login_incomplete", returnTo: "/", status: 400 });
	}

	async function replyAttemptError(req: R, res: S, purpose: Purpose, status: number, code: TestFailure): Promise<void> {
		if (isAdminTest(purpose)) {
			replyTestFailure(req, res, status, code);
		} else if (purpose.kind === "link") {
			// A refusal only a test can make never reaches a link attempt.
			replyLinkFailure(req, res, status, linkFailures.has(code) ? code as LinkFailure : "invalid_provider_attempt");
		} else if (purpose.kind === "password") {
			replyPasswordFailure(req, res, status, passwordFailures.has(code) ? code as PasswordFailure : "invalid_provider_attempt");
		} else if (purpose.kind === "login" && returnsHtml(req)) {
			await deps.renderLoginFailure(req, res, { error: "provider_login_incomplete", returnTo: purpose.returnTo, status });
		} else {
			error(res, status, code);
		}
	}

	async function begin(
		req: R,
		res: S,
		purpose: Purpose,
		config: NonNullable<Awaited<ReturnType<typeof readOidcConfig>>>,
		chooseAccount = false,
	): Promise<void> {
		const state = newOidcSecret();
		const browser = newOidcSecret();
		let oidc: Awaited<ReturnType<typeof startOidc>>;
		try {
			// A first password, like an admin's change of provider, needs a sign-in made now, not one the provider remembers.
			const signIn = purpose.kind === "reauth" || purpose.kind === "password" ? "reauthenticate"
				: chooseAccount || purpose.kind === "link" ? "choose-account" : "default";
			oidc = await startOidc(config, callback, state, signIn, (await readAdmission(config.issuer)).groupsClaim);
		} catch {
			if (purpose.kind === "invite" && returnsHtml(req)) {
				res.status(502);
				renderInviteSignIn(req, res, {
					title: "Couldn’t start sign-in.",
					lede: "Open your invitation again to try another way.",
					csrf: "",
				});
			} else {
				await replyAttemptError(req, res, purpose, 502, "provider_discovery_failed");
			}
			return;
		}
		const now = Date.now();
		for (const [key, attempt] of attempts) {
			if (attempt.expires <= now) attempts.delete(key);
		}
		if (attempts.size >= MAX_ATTEMPTS) {
			await replyAttemptError(req, res, purpose, 503, "provider_busy");
			return;
		}
		attempts.set(state, {
			stage: "authorization", browser, purpose, revision: config.revision,
			// Slow discovery must not stretch a link attempt past the password check's own 600 s.
			expires: Math.min(now + ATTEMPT_SECONDS * 1000, purpose.kind === "link" || purpose.kind === "password" ? purpose.proofExpires : Number.POSITIVE_INFINITY),
			exchange: oidc.exchange,
		});
		browserCookie(res, browser, ATTEMPT_SECONDS);
		res.status(303).setHeader("Location", oidc.authorization).end();
	}

	app.get(BASE, async (req, res) => {
		if (!onOrigin(req, res)) return;
		const active = await readOidcConfig("active");
		if (!active) {
			res.json({ provider: null, csrfToken: deps.ensureCsrfToken(req, res) });
			return;
		}
		// A signed-in person also learns whether the provider is already part of their sign-in.
		const session = await deps.readSession(req);
		const person = session ? await deps.people.findBySubject(session.sub) : null;
		res.json({
			provider: { label: active.label },
			csrfToken: deps.ensureCsrfToken(req, res),
			...(session ? {
				linked: person ? await isPersonLinkedToActiveOidc(active.revision, person) : false,
				waiting: person ? await isPersonWaitingOnActiveOidc(active.revision, person) : false,
				hasPassword: session.sub === deps.passwordBackedInstallOwner() || person?.hasVerifier === true,
			} : {}),
		});
	});

	app.get(`${BASE}/config`, requireAdmin, async (req, res) => {
		if (!onOrigin(req, res)) return;
		const [active, draft, session] = await Promise.all([
			readOidcConfig("active"), readOidcConfig("draft"), deps.readSession(req),
		]);
		if (!session) return error(res, 401, "provider_admin_required");
		const csrfToken = deps.ensureCsrfToken(req, res);
		const [providerOnlyPeople, canConfirmWithProvider] = active
			? await Promise.all([
				listProviderOnlyNames(active, deps.passwordBackedInstallOwner()),
				hasActiveOidcLink(active.revision, session.sub),
			])
			: [[], false];
		res.json({ callback, active: statusOf(active), draft: statusOf(draft, session.idHash), csrfToken, providerOnlyPeople, canConfirmWithProvider });
	});

	app.post(`${BASE}/config`, requireAdmin, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		if (req.readAuthority?.access !== "server_pages_only") return;
		const issuer = field(req.body, "issuer");
		const clientId = field(req.body, "clientId");
		const clientSecret = field(req.body, "clientSecret");
		const label = field(req.body, "label").trim();
		if (!isOidcIssuer(issuer) || !clientId || clientId.length > 512 || clientSecret.length > 4096 || !label || label.length > 100) {
			return error(res, 400, "invalid_provider_config");
		}
		try {
			const revision = await saveOidcDraft(req.readAuthority.reader.subjectId, { issuer, clientId, clientSecret, label });
			if (!revision) return error(res, 403, "provider_admin_required");
			res.status(201).json({ revision });
		} catch (cause) {
			if (!(cause instanceof CredentialEncryptionError)) throw cause;
			error(res, 409, cause.code);
		}
	});

	app.post(`${BASE}/test`, requireAdmin, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		const admin = await deps.readSession(req);
		if (!admin) return replyTestFailure(req, res, 401, "provider_admin_required");
		const revision = field(req.body, "revision");
		const person = await deps.people.findBySubject(admin.sub);
		if (!person || !isLiveAdmin(person)) return replyTestFailure(req, res, 403, "provider_admin_required");
		if (field(req.body, "proofMethod") === "provider") {
			const active = await readOidcConfig("active");
			if (!active) return replyTestFailure(req, res, 401, "provider_existing_proof_required");
			const draft = await beginOidcTest(revision);
			if (!draft) return replyTestFailure(req, res, 409, "stale_provider_config");
			await begin(req, res, { kind: "reauth", admin, draftRevision: draft.revision }, active);
			return;
		}
		const password = await deps.verifyCurrentPassword(req, person, field(req.body, "currentPassword"));
		if (password.status === "rate_limited") {
			res.setHeader("Retry-After", String(password.retryAfterSeconds));
			return replyTestFailure(req, res, 429, "provider_password_rate_limited");
		}
		if (password.status !== "ok") return replyTestFailure(req, res, 401, "provider_existing_proof_required");
		const draft = await beginOidcTest(revision);
		if (!draft) return replyTestFailure(req, res, 409, "stale_provider_config");
		await begin(req, res, { kind: "test", admin, proofExpires: Date.now() + ATTEMPT_SECONDS * 1000 }, draft);
	});

	app.post(`${BASE}/enable`, requireAdmin, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		if (req.readAuthority?.access !== "server_pages_only") return;
		const session = await deps.readSession(req);
		if (!session) return error(res, 401, "provider_admin_required");
		const person = await deps.people.findBySubject(session.sub);
		if (!person) return error(res, 403, "provider_admin_required");
		let result: Awaited<ReturnType<typeof enableOidc>>;
		try {
			result = await enableOidc(deps.people, {
				revision: field(req.body, "revision"), personId: person.personId,
				sessionHash: session.idHash, passwordBackedInstallOwner: deps.passwordBackedInstallOwner(),
			});
		} catch (cause) {
			const gaveUp = fenceGaveUp(cause);
			if (!gaveUp) throw cause;
			// The page has its own "try again" words for either code.
			res.setHeader("Retry-After", gaveUp.retryAfter);
			return error(res, 503, gaveUp.code);
		}
		if (result !== "enabled") return error(res, 409, result);
		res.status(204).end();
	});

	// Turn the provider off. Passwords stay the way in; the store refuses while anyone has only the provider.
	app.post(`${BASE}/disable`, requireAdmin, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		if (req.readAuthority?.access !== "server_pages_only") return;
		// Turning the service off changes how everyone signs in, so a stolen admin session is not enough: the admin
		// types their password again, as for linking. (An admin with no password is refused by the store anyway.)
		const session = await deps.readSession(req);
		if (!session) return error(res, 401, "provider_admin_required");
		const admin = await deps.people.findBySubject(session.sub);
		if (!admin || !isLiveAdmin(admin)) return error(res, 403, "provider_admin_required");
		const password = await deps.verifyCurrentPassword(req, admin, field(req.body, "currentPassword"));
		if (password.status === "rate_limited") {
			res.setHeader("Retry-After", String(password.retryAfterSeconds));
			return error(res, 429, "provider_password_rate_limited");
		}
		if (password.status !== "ok") return error(res, 401, "provider_link_password_required");
		const result = await disableOidc(deps.people, {
			revision: field(req.body, "revision"), admin, sessionHash: session.idHash,
			passwordBackedInstallOwner: deps.passwordBackedInstallOwner(),
		});
		if (result === "admin_required") return error(res, 403, "provider_admin_required");
		if (result !== "disabled") return error(res, 409, result);
		res.status(204).end();
	});

	// "Not you?" on an approval: end this browser's sign-in here, then start again as someone else, back at
	// the same request. Nothing the first person chose carries over, because the new person's approval of
	// the request begins from the app's own request, not from the first person's pending one.
	app.post(`${BASE}/switch`, async (req, res) => {
		privateResponse(res);
		if (!deps.csrfAuthorized(req, res)) return;
		const session = await deps.readSession(req);
		if (!session) return error(res, 401, "provider_session_required");
		const person = await deps.people.findBySubject(session.sub);
		if (!person || person.removedAt !== null || person.pausedAt !== null) return error(res, 401, "provider_session_required");
		const resume = await deps.resumeApproval(field(req.body, "challenge"), person);
		if (!resume) return error(res, 404, "approval_unavailable");
		const returnTo = deps.returnTo(resume);
		const active = await readOidcConfig("active");
		if (active && !onOrigin(req, res)) return;
		await deps.endSession(req, res);
		if (!active) {
			res.status(303).setHeader("Location", `/owner/login?return_to=${encodeURIComponent(returnTo)}`).end();
			return;
		}
		await begin(req, res, { kind: "login", returnTo }, active, true);
	});

	// Take the provider out of the signed-in person's own sign-in. The store refuses when it is their only way in.
	app.post(`${BASE}/unlink`, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		const session = await deps.readSession(req);
		if (!session) return replyLinkFailure(req, res, 401, "provider_session_required");
		const active = await readOidcConfig("active");
		if (!active) return replyLinkFailure(req, res, 404, "provider_disabled");
		// As for linking: a stolen session alone must not be able to take away someone's way in.
		const person = await deps.people.findBySubject(session.sub);
		if (!person || person.removedAt !== null || person.pausedAt !== null) {
			return replyLinkFailure(req, res, 401, "provider_session_required");
		}
		const password = await deps.verifyCurrentPassword(req, person, field(req.body, "currentPassword"));
		if (password.status === "rate_limited") {
			res.setHeader("Retry-After", String(password.retryAfterSeconds));
			return replyLinkFailure(req, res, 429, "provider_password_rate_limited");
		}
		if (password.status !== "ok") return replyLinkFailure(req, res, 401, "provider_link_password_required");
		const result = await unlinkOidcIdentity(deps.people, {
			revision: active.revision, person, sessionHash: session.idHash, passwordBackedInstallOwner: deps.passwordBackedInstallOwner(),
		});
		if (result === "session_ended") return replyLinkFailure(req, res, 401, "provider_session_required");
		if (result === "no_other_way_in") return replyLinkFailure(req, res, 409, "provider_no_other_way_in");
		if (result !== "unlinked") return replyLinkFailure(req, res, 409, "stale_provider_config");
		if (returnsHtml(req)) res.status(303).setHeader("Location", `${MY_SIGN_IN}?link=unlinked`).end();
		else res.status(204).end();
	});

	// Add the provider to the signed-in person's own sign-in. A password typed
	// for this attempt is the proof, because a stolen session alone must not be
	// able to attach someone else's provider account. The attempt expires with
	// the others, so the password is good for ATTEMPT_SECONDS and one return.
	app.post(`${BASE}/link`, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		const session = await deps.readSession(req);
		if (!session) return replyLinkFailure(req, res, 401, "provider_session_required");
		const person = await deps.people.findBySubject(session.sub);
		if (!person || person.removedAt !== null || person.pausedAt !== null) {
			return replyLinkFailure(req, res, 401, "provider_session_required");
		}
		const active = await readOidcConfig("active");
		if (!active) return replyLinkFailure(req, res, 404, "provider_disabled");
		if (await isPersonLinkedToActiveOidc(active.revision, person)) {
			return replyLinkFailure(req, res, 409, "provider_already_linked");
		}
		const password = await deps.verifyCurrentPassword(req, person, field(req.body, "currentPassword"));
		if (password.status === "rate_limited") {
			res.setHeader("Retry-After", String(password.retryAfterSeconds));
			return replyLinkFailure(req, res, 429, "provider_password_rate_limited");
		}
		if (password.status !== "ok") return replyLinkFailure(req, res, 401, "provider_link_password_required");
		await begin(req, res, { kind: "link", session, proofExpires: Date.now() + ATTEMPT_SECONDS * 1000 }, active);
	});

	// Set the signed-in person's password without the old one: a first password when the provider is the only way they
	// have in, or a new one when they forgot theirs. A session alone is not proof (it may be an old device, or stolen), so
	// the provider confirms it is them with a sign-in made now (prompt=login, max_age=0, auth_time checked, same subject).
	// The new password waits here, as a verifier, for that answer; the request is spent on first use and ends
	// PASSWORD_PROOF_SECONDS after it was made.
	app.post(`${BASE}/password`, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		const session = await deps.readSession(req);
		if (!session) return replyPasswordFailure(req, res, 401, "provider_session_required");
		const person = await deps.people.findBySubject(session.sub);
		if (!person || person.removedAt !== null || person.pausedAt !== null) {
			return replyPasswordFailure(req, res, 401, "provider_session_required");
		}
		const active = await readOidcConfig("active");
		if (!active) return replyPasswordFailure(req, res, 404, "provider_disabled");
		const mode = deps.passwordThroughProvider(person);
		if (mode === null) return replyPasswordFailure(req, res, 409, "provider_password_unavailable");
		const replacing = mode === "replace" ? await deps.passwordRevision(person.subjectId) : null;
		if (mode === "replace" && replacing === null) return replyPasswordFailure(req, res, 409, "provider_password_unavailable");
		if (!(await isPersonLinkedToActiveOidc(active.revision, person))) {
			return replyPasswordFailure(req, res, 409, "provider_not_linked");
		}
		const newPassword = field(req.body, "newPassword");
		if (Array.from(newPassword).length < OWNER_PASSWORD_MIN_LENGTH) return replyPasswordFailure(req, res, 400, "owner_password_too_short");
		if (isBlockedOwnerPassword(newPassword)) return replyPasswordFailure(req, res, 400, "owner_password_too_common");
		if (field(req.body, "confirmPassword") !== newPassword) return replyPasswordFailure(req, res, 400, "owner_password_mismatch");
		// Someone who joined through the provider has no sign-in name, and the password page cannot find a person without one.
		let signInName: string | null = null;
		if (mode === "first" && person.signInName === null) {
			signInName = field(req.body, "signInName").trim().toLowerCase();
			if (!SIGN_IN_NAME_PATTERN.test(signInName)) return replyPasswordFailure(req, res, 400, "sign_in_name_invalid");
			if (await deps.people.findBySignInName(signInName)) return replyPasswordFailure(req, res, 409, "sign_in_name_taken");
		}
		const verifier = await createOwnerPasswordVerifier(newPassword);
		await begin(req, res, {
			kind: "password", session, verifier, signInName, replacing, proofExpires: Date.now() + PASSWORD_PROOF_SECONDS * 1000,
		}, active);
	});

	for (const kind of ["login", "invite"] as const) {
		app.post(`${BASE}/${kind}`, async (req, res) => {
			if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
			if (await deps.readSession(req)) return error(res, 409, "already_signed_in");
			const active = await readOidcConfig("active");
			if (!active) return error(res, 404, "provider_disabled");
			if (kind === "login") {
				const returnTo = deps.returnTo(field(req.body, "return_to") || "/");
				const chooseAccount = field(req.body, "choose_account") === "1";
				await begin(req, res, { kind, returnTo }, active, chooseAccount);
				return;
			}
			const retry = field(req.body, "retry");
			const previous = retry ? takeAttempt(req, retry, "invite-retry") ?? takeAttempt(req, retry, "confirmation") : undefined;
			if (retry && (previous?.purpose.kind !== "invite" || previous.revision !== active.revision)) {
				return error(res, 400, "invalid_provider_attempt");
			}
			const token = previous?.purpose.kind === "invite" ? previous.purpose.token : field(req.body, "token");
			if (!(await previewPeopleInvite(token))) return replyInviteUnavailable(req, res);
			await begin(req, res, { kind, token }, active, Boolean(previous));
		});
	}

	function renderInviteRetry(
		req: R, res: S, attempt: BoundAttempt & { purpose: InvitePurpose }, title: string, lede?: string,
	): void {
		if (attempts.size >= MAX_ATTEMPTS) return error(res, 503, "provider_busy");
		const proof = newOidcSecret();
		attempts.set(proof, {
			stage: "invite-retry", browser: attempt.browser, expires: attempt.expires,
			purpose: attempt.purpose, revision: attempt.revision,
		});
		renderInviteSignIn(req, res, { title, ...(lede === undefined ? {} : { lede }), csrf: deps.ensureCsrfToken(req, res), proof });
	}

	app.get(`${BASE}/callback`, async (req, res) => {
		if (!onOrigin(req, res)) return;
		const state = field(req.query, "state");
		const spent = spendAttempt(req, state, "authorization");
		if (!spent || spent.attempt.stage !== "authorization") return replyUnknownAttempt(req, res);
		const { attempt } = spent;
		const { purpose, revision } = attempt;
		if (!spent.live) return replyAttemptError(req, res, purpose, 400, "invalid_provider_attempt");
		const slot = purpose.kind === "test" ? "draft" : "active";
		if (!(await bindingMatches(req, purpose))) return replyAttemptError(req, res, purpose, 400, "invalid_provider_attempt");
		const config = await readOidcConfig(slot);
		if (!config || config.revision !== revision) return replyAttemptError(req, res, purpose, 409, "stale_provider_config");
		if (req.query?.error !== undefined) {
			if (purpose.kind === "invite" && returnsHtml(req)) {
				if (!(await previewPeopleInvite(purpose.token))) return replyInviteUnavailable(req, res);
				res.status(400);
				return renderInviteRetry(req, res, { ...attempt, purpose }, "Sign-in didn’t finish.", "You can still use this invitation.");
			}
			return replyAttemptError(req, res, purpose, 400, "provider_cancelled");
		}
		const code = field(req.query, "code");
		if (!code || code.length > 8192 || (req.query?.iss !== undefined && typeof req.query.iss !== "string")) {
			return replyAttemptError(req, res, purpose, 400, "invalid_provider_response");
		}

		let identity: OidcIdentity;
		try {
			identity = await attempt.exchange(code, typeof req.query?.iss === "string" ? req.query.iss : undefined, attempt.expires);
		} catch {
			return replyAttemptError(req, res, purpose, 400, "provider_verification_failed");
		}
		// The attempt was live when the callback arrived, but the exchange takes time.
		if (attempt.expires <= Date.now()) return replyAttemptError(req, res, purpose, 400, "invalid_provider_attempt");
		if (!(await bindingMatches(req, purpose))) return replyAttemptError(req, res, purpose, 400, "invalid_provider_attempt");
		if ((await readOidcConfig(slot))?.revision !== revision) return replyAttemptError(req, res, purpose, 409, "stale_provider_config");

		if (purpose.kind === "reauth") {
			const subject = await findOidcPersonSubject(identity, revision);
			const admin = subject === purpose.admin.sub && await deps.people.findBySubject(purpose.admin.sub);
			if (!admin || !isLiveAdmin(admin)) return replyAttemptError(req, res, purpose, 401, "provider_existing_proof_required");
			const draft = await readOidcConfig("draft");
			if (!draft || draft.revision !== purpose.draftRevision) return replyAttemptError(req, res, purpose, 409, "stale_provider_config");
			await begin(req, res, { kind: "test", admin: purpose.admin, proofExpires: attempt.expires }, draft);
			return;
		}
		if (purpose.kind === "test") {
			const admin = await deps.people.findBySubject(purpose.admin.sub);
			if (purpose.proofExpires <= Date.now() || !admin || !await recordOidcTest({
				revision, identity, personId: admin.personId, sessionHash: purpose.admin.idHash, testedUntil: purpose.proofExpires,
			})) {
				return replyAttemptError(req, res, purpose, 409, "provider_test_conflict");
			}
			// What the test sign-in carried tells "Who can join" whether this service sends groups at all (R26 item 3).
			if (identity.groups) {
				await sqlAll(`${UPSERT_LAST_GROUPS_SQL} RETURNING person_id`, [admin.personId, identity.issuer, storedGroups(identity.groups), isoNow()])
					.catch(() => console.warn("[people] could not keep the groups a sign-in service sent"));
			}
			browserCookie(res, "", 0);
			if (returnsHtml(req)) returnToSettings(res, "success");
			else res.json({ tested: true, revision, subject: identity.subject, email: identity.email });
			return;
		}
		if (purpose.kind === "login") {
			const subject = await findOidcLoginSubject(identity, revision);
			const person = subject && await deps.people.findBySubject(subject);
			if (!person) {
				// Someone with no DataConnect here: the rule for who can join decides (R26).
				const { decision, rule } = await decideServiceArrival(identity, revision);
				if (decision.kind === "join") {
					if (attempts.size >= MAX_ATTEMPTS) return error(res, 503, "provider_busy");
					const handle = newOidcSecret();
					attempts.set(handle, { stage: "join", browser: attempt.browser, expires: attempt.expires, purpose, revision, identity });
					const csrf = deps.ensureCsrfToken(req, res);
					if (returnsHtml(req)) return renderJoinPage(req, res, { csrf, handle, identity, label: config.label, returnTo: purpose.returnTo });
					res.json({ join: handle, name: identity.name, contact: identity.contact ?? identity.email });
					return;
				}
				if (decision.kind === "turned_away") {
					await recordTurnedAway(identity, decision.reason, rule).catch(() => console.warn("[people] could not note a sign-in that was turned away"));
				}
			}
			if (!person || !await deps.finishSignIn(req, res, person, { issuer: identity.issuer, subject: identity.subject, revision })) {
				if (returnsHtml(req)) {
					const needsInvitation = !subject && !(await isOidcIdentityLinked(identity))
						&& (await readOidcConfig("active"))?.revision === revision;
					return deps.renderLoginFailure(req, res, {
						error: needsInvitation ? "provider_invite_required" : "provider_person_unavailable",
						returnTo: purpose.returnTo, status: 403,
					});
				}
				return error(res, 403, "provider_person_unavailable");
			}
			// A name from the service follows it on every sign-in, through the link this sign-in proved: should the link
			// have moved since, nobody changes. Its groups are kept with the link. A failure here never blocks the sign-in.
			await applyServiceProfile(identity, person, revision).catch(() => console.warn("[people] could not update a person from their sign-in service"));
			await recordLastGroups(identity).catch(() => console.warn("[people] could not keep the groups a sign-in service sent"));
			browserCookie(res, "", 0);
			res.status(303).setHeader("Location", purpose.returnTo).end();
			return;
		}

		if (purpose.kind === "password") {
			// The provider must have signed in the person this request was made for, and nobody else.
			const subject = await findOidcPersonSubject(identity, revision);
			if (subject !== purpose.session.sub) return replyPasswordFailure(req, res, 403, "provider_wrong_account");
			const person = await deps.people.findBySubject(purpose.session.sub);
			if (!person || person.removedAt !== null || person.pausedAt !== null) {
				return replyPasswordFailure(req, res, 401, "provider_session_required");
			}
			// Asked again: a person who was given a password meanwhile, or whose password moved elsewhere, is not changed.
			const mode = deps.passwordThroughProvider(person);
			if (mode !== (purpose.replacing === null ? "first" : "replace")) {
				return replyPasswordFailure(req, res, 409, purpose.replacing === null ? "provider_password_unavailable" : "owner_password_changed");
			}
			// A name given at the start is used only if they still have none: they cannot end with a password nobody can find.
			const signInName = mode === "first" && person.signInName === null ? purpose.signInName : null;
			if (mode === "first" && person.signInName === null && signInName === null) return replyPasswordFailure(req, res, 400, "sign_in_name_invalid");
			let written: boolean;
			try {
				written = await deps.setPasswordThroughProvider(person, purpose.verifier, purpose.session.idHash, signInName ?? undefined, {
					revision, identity, deadline: attempt.expires,
				}, purpose.replacing);
			} catch (cause) {
				if (cause instanceof SignInNameTakenError) return replyPasswordFailure(req, res, 409, "sign_in_name_taken");
				if (cause instanceof FirstPasswordFenceError) {
					browserCookie(res, "", 0);
					if (cause.reason === "expired") return replyPasswordFailure(req, res, 400, "invalid_provider_attempt");
					if (cause.reason === "stale") return replyPasswordFailure(req, res, 409, "stale_provider_config");
					if (cause.reason === "not_linked") return replyPasswordFailure(req, res, 409, "provider_not_linked");
					return replyPasswordFailure(req, res, 401, "provider_session_required");
				}
				throw cause;
			}
			if (!written) {
				return replyPasswordFailure(req, res, 409, mode === "replace" ? "owner_password_changed" : "provider_password_unavailable");
			}
			browserCookie(res, "", 0);
			if (mode === "replace") {
				// Signed out here too: they sign in again with the new password and land back on My sign-in.
				await deps.endSession(req, res);
				if (returnsHtml(req)) {
					res.status(303).setHeader("Location", `/owner/login?return_to=${encodeURIComponent(`${MY_SIGN_IN}?password=replaced`)}`).end();
				} else res.json({ replaced: true });
				return;
			}
			if (returnsHtml(req)) res.status(303).setHeader("Location", `${MY_SIGN_IN}?password=added`).end();
			else res.json({ added: true });
			return;
		}
		if (purpose.kind === "link") {
			const outcome = await linkOidcIdentity(deps.people, {
				revision, identity, subjectId: purpose.session.sub, sessionHash: purpose.session.idHash,
				deadline: attempt.expires,
			});
			browserCookie(res, "", 0);
			if (outcome === "linked") {
				await recordLastGroups(identity).catch(() => console.warn("[people] could not keep the groups a sign-in service sent"));
				if (returnsHtml(req)) returnToMySignIn(res, "success");
				else res.json({ linked: true });
				return;
			}
			const failure: LinkFailure = outcome === "identity_taken" ? "provider_identity_already_linked"
				: outcome === "already_linked" ? "provider_already_linked"
				: outcome === "stale" ? "stale_provider_config"
				: outcome === "expired" ? "invalid_provider_attempt" : "provider_person_unavailable";
			return replyLinkFailure(req, res, outcome === "expired" ? 400 : 409, failure);
		}

		const invite = await previewPeopleInvite(purpose.token);
		if (!invite) return replyInviteUnavailable(req, res);
		if (await isOidcIdentityLinked(identity)) {
			if (returnsHtml(req)) {
				res.status(409);
				return renderInviteRetry(req, res, { ...attempt, purpose }, `That ${config.label} sign-in already has a DataConnect here.`);
			}
			return error(res, 409, "provider_identity_already_linked");
		}
		if (attempts.size >= MAX_ATTEMPTS) return error(res, 503, "provider_busy");
		const confirmation = newOidcSecret();
		attempts.set(confirmation, {
			stage: "confirmation", browser: attempt.browser, expires: attempt.expires, purpose, revision, identity,
		});
		if (returnsHtml(req)) {
			renderInviteSignIn(req, res, {
				title: `Join as ${identity.email ?? identity.subject} from ${config.label}?`,
				csrf: deps.ensureCsrfToken(req, res), proof: confirmation, confirm: true,
			});
		} else {
			deps.ensureCsrfToken(req, res);
			res.json({ confirmation, name: invite.name, email: identity.email });
		}
	});

	app.post(`${BASE}/confirm`, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		const attempt = takeAttempt(req, field(req.body, "confirmation"), "confirmation");
		if (!attempt || attempt.stage !== "confirmation" || attempt.purpose.kind !== "invite" ||
			!(await bindingMatches(req, attempt.purpose))) return error(res, 400, "invalid_provider_attempt");
		const result = await joinThroughService({
			proof: { kind: "invite", token: attempt.purpose.token },
			provider: { ...attempt.identity, revision: attempt.revision },
		});
		if (result.kind === "identity_taken" && returnsHtml(req)) {
			const config = await readOidcConfig("active");
			if (config?.revision === attempt.revision) {
				res.status(409);
				return renderInviteRetry(req, res, attempt, `That ${config.label} sign-in already has a DataConnect here.`);
			}
		}
		browserCookie(res, "", 0);
		if (result.kind === "identity_taken") return error(res, 409, "provider_identity_already_linked");
		if (result.kind === "stale_provider") return error(res, 409, "stale_provider_config");
		if (result.kind !== "joined") return replyInviteUnavailable(req, res);
		if (!await deps.finishSignIn(req, res, result.person)) return error(res, 409, "provider_person_unavailable");
		res.status(303).setHeader("Location", "/").end();
	});

	// Join through the service by the rule (R26). The browser sends only its attempt's handle (and CSRF); who joins
	// is the identity the service signed, held with the attempt, and the attempt is bound to the browser that began it.
	app.post(`${BASE}/join`, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		const attempt = takeAttempt(req, field(req.body, "join"), "join");
		if (!attempt || attempt.stage !== "join" || !(await bindingMatches(req, attempt.purpose))) {
			return error(res, 400, "invalid_provider_attempt");
		}
		const { identity, purpose, revision } = attempt;
		const result = await joinThroughService({ proof: { kind: "rule" }, provider: { ...identity, revision } });
		browserCookie(res, "", 0);
		if (result.kind === "not_admitted") {
			// The rule changed, or they were removed, between the sign-in and the Join: today's page, unchanged.
			if (returnsHtml(req)) return deps.renderLoginFailure(req, res, { error: "provider_invite_required", returnTo: purpose.returnTo, status: 403 });
			return error(res, 403, "provider_invite_required");
		}
		if (result.kind === "identity_taken") return error(res, 409, "provider_identity_already_linked");
		if (result.kind === "stale_provider") return error(res, 409, "stale_provider_config");
		if (result.kind !== "joined") return error(res, 409, "provider_person_unavailable");
		if (!await deps.finishSignIn(req, res, result.person, { issuer: identity.issuer, subject: identity.subject, revision })) {
			return error(res, 409, "provider_person_unavailable");
		}
		res.status(303).setHeader("Location", purpose.returnTo).end();
	});

	/** The rule an admin sent: its kind and, for groups, the names as typed. Null when it is not one of the three. */
	function ruleFromBody(body: Record<string, unknown> | undefined): AdmissionRule | null {
		const kind = field(body, "rule");
		if (kind === "invite" || kind === "anyone") return { kind };
		if (kind !== "groups") return null;
		const typed = Array.isArray(body?.groups) ? body.groups : [];
		if (typed.length > MAX_RULE_GROUPS * 4 || !typed.every((item) => typeof item === "string")) return null;
		const groups = ruleGroupsFromInput(typed as string[]);
		return groups?.length ? { kind: "groups", groups } : null;
	}

	function claimFromBody(body: Record<string, unknown> | undefined): string | null {
		const claim = field(body, "groupsClaim").trim() || DEFAULT_GROUPS_CLAIM;
		const printable = Array.from(claim).every((character) => {
			const code = character.codePointAt(0) ?? 0;
			return code >= 0x20 && code !== 0x7f;
		});
		return claim.length <= 200 && printable ? claim : null;
	}

	// "Who can join": the rule, whether the service sends groups, the names it has sent, who was turned away
	// recently and who is not let back in.
	app.get(`${BASE}/admission`, requireAdmin, async (req, res) => {
		if (!onOrigin(req, res)) return;
		if (req.readAuthority?.access !== "server_pages_only") return;
		const active = await readOidcConfig("active");
		if (!active) return error(res, 404, "provider_disabled");
		const admin = req.readAuthority.reader.subjectId;
		const { rule, groupsClaim } = await readAdmission(active.issuer);
		const [groupsSent, seenGroups, turnedAway, notLetBack, ready] = await Promise.all([
			adminSeesGroups(active.revision, admin, groupsClaim), seenGroupNames(active.revision, groupsClaim),
			listTurnedAway(active.issuer), listNotLetBack(active.issuer), joiningReady(),
		]);
		res.json({
			revision: active.revision, label: active.label, rule, groupsClaim, groupsSent, seenGroups, turnedAway, joiningReady: ready,
			notLetBack: notLetBack.map(({ subject, name, removedAt }) => ({ id: subject, name, removedAt })),
			csrfToken: deps.ensureCsrfToken(req, res),
		});
	});

	// The preview before saving, from facts already held. It runs the decision a real sign-in runs.
	app.post(`${BASE}/admission/preview`, requireAdmin, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		if (req.readAuthority?.access !== "server_pages_only") return;
		const active = await readOidcConfig("active");
		if (!active) return error(res, 404, "provider_disabled");
		const rule = ruleFromBody(req.body);
		// The groups read under the claim name the page proposes; read under another, they are not known.
		const claim = claimFromBody(req.body);
		if (!rule || claim === null) return error(res, 400, "invalid_admission_rule");
		const admin = req.readAuthority.reader.subjectId;
		const [people, seen] = await Promise.all([previewPeople(active.revision, admin, claim), seenGroupNames(active.revision, claim)]);
		res.json({ preview: previewRule(rule, people), suggestions: rule.kind === "groups" ? didYouMean(rule.groups, seen) : [] });
	});

	app.post(`${BASE}/admission`, requireAdmin, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		if (req.readAuthority?.access !== "server_pages_only") return;
		const rule = ruleFromBody(req.body);
		const groupsClaim = claimFromBody(req.body);
		if (!rule || groupsClaim === null) return error(res, 400, "invalid_admission_rule");
		// "Anyone {service} lets in" is saved only with the second press that says so.
		if (rule.kind === "anyone" && req.body?.confirmAnyone !== true && field(req.body, "confirmAnyone") !== "1") {
			return error(res, 409, "admission_confirm_required");
		}
		const active = await readOidcConfig("active");
		const revision = field(req.body, "revision");
		if (!active || active.revision !== revision) return error(res, 409, "stale_provider_config");
		const admin = req.readAuthority.reader.subjectId;
		// Nobody joins without an invitation until the owner's check under People has passed; the join needs it.
		if (rule.kind !== "invite" && !(await joiningReady())) return error(res, 409, "joining_not_ready");
		// A group rule only where the admin's own sign-in showed the service sends groups under this claim (R26 item 3).
		if (rule.kind === "groups" && (await adminSeesGroups(active.revision, admin, groupsClaim)) !== "sent") {
			return error(res, 409, "provider_sends_no_groups");
		}
		if (!(await saveAdmission(admin, { revision, rule, groupsClaim }))) return error(res, 409, "stale_provider_config");
		res.status(204).end();
	});

	// "Allow again": the rule may admit this removed person's service identity once more.
	app.post(`${BASE}/admission/allow-again`, requireAdmin, async (req, res) => {
		if (!onOrigin(req, res) || !deps.csrfAuthorized(req, res)) return;
		if (req.readAuthority?.access !== "server_pages_only") return;
		// Bound to the service the page showed, here and in the write: a page left open across a change of service
		// allows nobody.
		const active = await readOidcConfig("active");
		if (!active) return error(res, 404, "provider_disabled");
		const revision = field(req.body, "revision");
		if (active.revision !== revision) return error(res, 409, "stale_provider_config");
		const allowed = await allowAgain(req.readAuthority.reader.subjectId, revision, field(req.body, "id"));
		if (!allowed) return error(res, 404, "not_found");
		res.status(204).end();
	});
}
