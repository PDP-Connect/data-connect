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
import type { PeopleStore, PersonRecord } from "./stores/people-store.ts";

interface Req {
	readonly body?: Record<string, unknown>;
	readonly headers: { readonly accept?: string; readonly cookie?: string };
}
interface Res {
	end: () => void;
	json: (body: Record<string, unknown>) => Res;
	send: (body: string) => Res;
	setHeader: (name: string, value: string | string[]) => Res;
	status: (code: number) => Res;
}
interface App<R, S> {
	get: (path: string, handler: (req: R, res: S) => unknown) => void;
	post: (path: string, handler: (req: R, res: S) => unknown) => void;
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
	readonly loginRateLimiter: OwnerLoginRateLimiter;
	readonly passwordMatches: (
		person: PersonRecord,
		submitted: string,
	) => Promise<{ matched: boolean }>;
	readonly people: PeopleStore;
	readonly providerName: string;
	readonly requireSignedIn: (
		req: R,
		res: S,
	) => Promise<OwnerSessionPayload | null>;
	readonly signInNameRequired: () => Promise<boolean>;
}

const SIGN_IN_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,31}$/u;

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

export function attachPeopleRoutes<R extends Req, S extends Res>(
	app: App<R, S>,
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
	): void {
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.status(status).send(
			renderHostedDocument({
				body: [
					renderPageIntro({ eyebrow: "Sign-in", lede, title }),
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

	async function requireAdmin(req: R, res: S): Promise<PersonRecord | null> {
		const current = await deps.requireSignedIn(req, res);
		if (!current) return null;
		const person = await deps.people.findBySubject(current.sub);
		if (!person?.isAdmin) {
			error(res, 403, "admin_required", "Only an admin can do this.");
			return null;
		}
		return person;
	}

	get("/owner/people/first-invite", async (req, res) => {
		const admin = await requireAdmin(req, res);
		if (!admin) return;
		res
			.status(200)
			.setHeader("Content-Type", "application/json")
			.json({
				invitingAllowed: (await deps.people.readInvitingAllowedAt()) !== null,
				object: "first_invite_check",
				signInName: admin.signInName,
			});
	});

	post("/owner/people/first-invite", async (req, res) => {
		if (!deps.csrfAuthorized(req, res)) return;
		const admin = await requireAdmin(req, res);
		if (!admin) return;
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
		const outcome = await runFirstInviteCheck(deps.people, admin, signInName);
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
}
