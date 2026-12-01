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
 */

import {
	escapeHtml,
	readHostedThemeChoiceFromCookieHeader,
	renderHostedDocument,
	renderPageIntro,
} from "./hosted-ui.ts";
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
import type { OwnerSessionPayload } from "./owner-session.ts";
import { runFirstInviteCheck } from "./people-upgrade.ts";
import { listPeopleRetainedBytes } from "./retained-size-read-model.ts";
import { type ReadAuthority, readAuthorityMiddleware } from "./read-authority.ts";
import {
	cancelPeopleInvite,
	changePersonAccess,
	createPeopleInvite,
	listPeopleInvites,
	type PeopleStore,
	PERSON_REMOVAL_RETENTION_SECONDS,
	type PersonAccessAction,
	type PersonRecord,
	previewPeopleInvite,
	redeemPeopleInvite,
	setPersonAdmin,
	SIGN_IN_NAME_PATTERN,
	sqlAll,
} from "./stores/people-store.ts";

interface Req {
	readonly body?: Record<string, unknown>;
	readonly headers: Record<string, string | undefined>;
	readonly params?: Record<string, string | undefined>;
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
	readonly loginRateLimiter: OwnerLoginRateLimiter;
	readonly passwordMatches: (
		person: PersonRecord,
		submitted: string,
	) => Promise<{ matched: boolean }>;
	readonly onPersonAccessChanged?: (subjectId: string, action: PersonAccessAction) => void;
	readonly people: PeopleStore;
	readonly providerName: string;
	readonly readSession: (req: R) => Promise<OwnerSessionPayload | null>;
	readonly requireSignedIn: (
		req: R,
		res: S,
	) => Promise<OwnerSessionPayload | null>;
	readonly resolvePublicOrigin?: ((req: R) => string) | undefined;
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

	async function recoverForm(
		req: R,
		res: S,
		status: number,
		problem: string | null,
	): Promise<void> {
		const askName = await deps.signInNameRequired();
		const csrf = deps.ensureCsrfToken(req, res);
		page(
			req,
			res,
			status,
			"Forgot your password?",
			"Enter your recovery code and choose a new password. Signing in again will be needed on every device.",
			`<form class="hosted-ui-surface" method="POST" action="/owner/recover">
  <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}" />
  ${problem ? `<div class="hosted-ui-error" role="alert">${escapeHtml(problem)}</div>` : ""}
  ${askName ? '<div class="hosted-ui-field"><label for="r-name">Sign-in name</label><input id="r-name" name="signInName" autocapitalize="none" autocomplete="username" required /></div>' : ""}
  <div class="hosted-ui-field"><label for="r-code">Recovery code</label><input id="r-code" name="recoveryCode" autocomplete="off" required /></div>
  <div class="hosted-ui-field"><label for="r-pw">New password</label><input id="r-pw" type="password" name="newPassword" minlength="${OWNER_PASSWORD_MIN_LENGTH}" autocomplete="new-password" required /></div>
  <div class="hosted-ui-actions"><button type="submit" class="hosted-ui-button" data-variant="primary">Set new password</button></div>
</form>`,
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
			deps.credentialSourceFor(person) === "app" &&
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

	const requireAdmin = readAuthorityMiddleware<R, S>(
		{ people: deps.people, readSession: (req) => deps.readSession(req as R) },
		{ purpose: "server_page", refuse: (res, refusal) => {
			if (refusal.code === "not_admin") res.sendNotFound();
			else error(res, refusal.status, refusal.code, refusal.message);
		} },
	);
	function adminSubject(req: R): string {
		if (req.readAuthority?.access !== "server_pages_only") {
			throw new Error("People route requires server page authority.");
		}
		return req.readAuthority.reader.subjectId;
	}

	get("/owner/people", requireAdmin, async (req, res) => {
		const [people, totals, invites] = await Promise.all([
			deps.people.list(),
			listPeopleRetainedBytes(),
			listPeopleInvites(),
		]);
		const entries = people.filter((person) => person.purgedAt === null).map((person) => ({
			id: person.personId,
			name: person.name,
			signInName: person.signInName,
			signInMethod: "Password",
			lastSignedInAt: person.lastSignedInAt,
			isAdmin: person.isAdmin,
			removedAt: person.removedAt,
			pausedAt: person.pausedAt,
			storageBytes: totals.has(person.subjectId) ? totals.get(person.subjectId) : 0,
		}));
		res.setHeader("Cache-Control", "no-store");
		if (!wantsHtml(req)) {
			res.status(200).json({ people: entries, invites });
			return;
		}
		const actor = people.find((person) => person.subjectId === adminSubject(req));
		// The delivery worker records a send after it finishes, including when
		// removal happened while the request was in flight.
		const sends = await sqlAll<{ subject_id: string; attempted_at: string }>(
			`SELECT s.subject_id, a.attempted_at FROM client_event_attempts a
			 JOIN client_event_queue q ON q.queue_id = a.queue_id
			 JOIN client_event_subscriptions s ON s.subscription_id = q.subscription_id
			 JOIN people p ON p.subject_id = s.subject_id
			 WHERE p.removed_at IS NOT NULL ORDER BY a.attempted_at DESC`,
		);
		const csrf = escapeHtml(deps.ensureCsrfToken(req, res));
		const dates = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
		const numbers = new Intl.NumberFormat("en");
		const now = Math.floor(Date.now() / 1000);
		const rows = entries.map((person) => {
			const subject = people.find((candidate) => candidate.personId === person.id)?.subjectId;
			const removedAt = person.removedAt;
			const removedSends = removedAt === null ? [] : sends.filter((send) =>
				send.subject_id === subject && Date.parse(send.attempted_at) >= removedAt * 1000,
			);
			const role = person.isAdmin ? "person" : "admin";
			const action = person.isAdmin ? "Remove admin" : "Make admin";
			const self = person.id === actor?.personId;
			const inactive = person.removedAt !== null || person.pausedAt !== null;
			const roleForm = self || inactive ? "" :
				`<form method="POST" action="/owner/people/${encodeURIComponent(person.id)}/role">
					<input type="hidden" name="csrf_token" value="${csrf}" />
					<button type="submit" name="role" value="${role}" class="hosted-ui-button">${action}</button>
				</form>`;
			const accessForm = (action: PersonAccessAction, label: string) =>
				`<form method="POST" action="/owner/people/${encodeURIComponent(person.id)}/access">
					<input type="hidden" name="csrf_token" value="${csrf}" />
					<button type="submit" name="action" value="${action}" class="hosted-ui-button">${label}</button>
				</form>`;
			const canRestore = inactive &&
				(person.removedAt === null || person.removedAt + PERSON_REMOVAL_RETENTION_SECONDS > now);
			const inactiveActions = self ? "" : [
				canRestore ? accessForm("restore", person.removedAt === null ? "Let back in" : "Bring back") : "",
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
					<dt>Sign-in method</dt><dd>${person.signInMethod}</dd>
					<dt>Last signed in</dt><dd>${person.lastSignedInAt === null ? "Never" : dates.format(person.lastSignedInAt * 1000)}</dd>
					<dt>Space used</dt><dd>${person.storageBytes == null ? "Calculating" : `${numbers.format(person.storageBytes)} bytes`}</dd>
				</dl>
				${removedSends.length ? `<p>Webhook sends recorded at or after removal:</p><ul>${removedSends.map((send) => `<li><time datetime="${escapeHtml(send.attempted_at)}">${escapeHtml(send.attempted_at)}</time></li>`).join("")}</ul>` : ""}
				${roleForm}
				${inactiveActions}
			</section>`;
		});
		const pending = invites.map((invite) =>
			`<section class="hosted-ui-surface">
				<h2>${escapeHtml(invite.name)} · Invited</h2>
				<p>Expires ${dates.format(invite.expiresAt * 1000)}</p>
				<form method="POST" action="/owner/people/invites/${encodeURIComponent(invite.id)}/cancel">
					<input type="hidden" name="csrf_token" value="${csrf}" />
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
		switch (await setPersonAdmin(adminSubject(req), req.params?.personId ?? "", role === "admin")) {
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
				if (wantsHtml(req)) res.status(303).setHeader("Location", "/owner/people").end();
				else res.status(204).end();
		}
	});

	async function updateAccess(
		req: R,
		res: S,
		input: Parameters<typeof changePersonAccess>[0],
	): Promise<void> {
		const result = await changePersonAccess(input);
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
			case "changed":
				deps.onPersonAccessChanged?.(result.subjectId, input.action);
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

	get("/owner/people/first-invite", requireAdmin, async (req, res: S) => {
		const admin = await deps.people.findBySubject(adminSubject(req));
		res
			.status(200)
			.setHeader("Content-Type", "application/json")
			.json({
				hasOutsideAddress: deps.hasOutsideAddress,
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
		const outcome = await runFirstInviteCheck(deps.people, { subjectId: adminSubject(req) }, signInName);
		if (outcome.kind === "name_taken") {
			error(
				res,
				409,
				"sign_in_name_taken",
				"Someone already uses that sign-in name.",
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
				invitingAllowed: outcome.invitingAllowed,
				object: "first_invite_check",
				ownership: outcome.ownership as unknown as Record<
					string,
					unknown
				> | null,
				signInName: outcome.signInName,
			});
	});

	const resolvePublicOrigin = deps.resolvePublicOrigin;
	if (!resolvePublicOrigin) return;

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
		// S5 reads the fragment on the invite page and submits it in the request body.
		const link = new URL("/invite", resolvePublicOrigin(req));
		const invite = await createPeopleInvite(adminSubject(req), name);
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
			error(res, 409, "sign_in_name_taken", "Someone already uses that sign-in name.");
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
