// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Admin help getting back in, for a person who chose it (DESIGN-DRAFT3 §B).
 *
 * Off unless the person turns it on. With it on, an active admin can make a one-use link, valid for one hour,
 * that lets that person choose a new password. The admin never sees or sets the password, and making the link
 * gives the admin no session and nothing of the person's. Using the link does what the recovery code does
 * (`passwordResetEndStatements`): every session of the person ends, and so do their tokens for scripts and
 * tools. It leaves a notice for the person until they dismiss it. It does not replace the recovery code: if
 * someone else used the link, the person's own code still gets them back in.
 *
 * A link is stored only as the SHA-256 of its token and is bound to the person and to the revision of their
 * choice. Making a link and using it each run in one fenced write (`withPeopleWriteFence` on `people` and the
 * link table, the same `people` fence pause, removal and role changes take), so neither can pass a check that
 * a turn-off, pause, removal or demotion has already undone. Those write the link's end too, so both people's
 * Activity says why it stopped working.
 *
 * Only for a person with their own password. A person who signs in only through a sign-in service gets back in
 * through that service; a link here would add a password the admin could set, so the server refuses it.
 *
 * The link alone is not enough. The admin who made it holds it too, so a link works only in the browser where the
 * person turned help on: turning it on leaves a secret there (an HttpOnly cookie scoped to these routes) and keeps
 * only its SHA-256. Opened anywhere else, including the admin's own browser, a link sets nothing. The cookie
 * belongs to the address that browser used, so the server keeps that address too and makes links on it; when
 * the server no longer answers there, no link is made and the person's recovery code is the way back.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { OwnerPasswordVerifier, } from "./owner-password-verifier.ts";
import { parseOwnerPasswordVerifier } from "./owner-password-verifier.ts";
import type {
	FenceTransaction,
	PersonRecord,
} from "./stores/people-store.ts";
import {
	activeAdminWhere,
	activePersonWhere,
	createPeopleStore,
	LIVE_HELP_LINK,
	passwordResetEndStatements,
	sqlAll,
} from "./stores/people-store.ts";

export const SIGN_IN_HELP_LINK_SECONDS = 60 * 60;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const LOCKED_TABLES = ["people", "people_sign_in_help_links"] as const;
/** A person whose own choice and standing allow a link: active, with their own password, and help on. */
/** A person who may have help on: active, with a password of their own here. `table` is the alias in a join. */
function mayHaveHelp(table = ""): string {
	return `${table ? `${table}.` : ""}verifier_json IS NOT NULL AND ${activePersonWhere(table)}`;
}
const CAN_BE_HELPED = `${mayHaveHelp("p")} AND p.sign_in_help_on = 1`;
const ACTIVE_ADMIN = activeAdminWhere("h");

const nowSeconds = () => Math.floor(Date.now() / 1000);

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** Whose browser mark a cookie is: any person record, or a link's person. */
export interface HelpPersonKey {
	readonly personId: string;
}

/**
 * The cookie that marks the browser where this person turned help on. Each person has their own, so in a
 * browser two people share, one person turning their help on or off leaves the other's mark alone. The name
 * carries a hash of the person's id, not the id. Sent only to the help routes.
 */
export function signInHelpDeviceCookieName(person: HelpPersonKey): string {
	return `pdpp_sign_in_help_device_${createHash("sha256").update(person.personId).digest("hex").slice(0, 16)}`;
}
const DEVICE_COOKIE_SECONDS = 400 * 24 * 60 * 60;

/** A new secret for the browser that turns help on. */
export function newSignInHelpDeviceSecret(): string {
	return randomBytes(32).toString("base64url");
}

/** Set (a secret) or clear (null) the person's device cookie. HttpOnly, sent only to `/owner/sign-in-help` routes, same site only. */
export function signInHelpDeviceCookie(person: HelpPersonKey, secret: string | null, { secure }: { readonly secure: boolean }): string {
	return [
		`${signInHelpDeviceCookieName(person)}=${secret ?? ""}`,
		"HttpOnly",
		"SameSite=Strict",
		"Path=/owner/sign-in-help",
		...(secure ? ["Secure"] : []),
		`Max-Age=${secret ? DEVICE_COOKIE_SECONDS : 0}`,
	].join("; ");
}

function isTheDevice(storedHash: string | null, secret: string | undefined): boolean {
	if (!storedHash || !secret || !TOKEN_PATTERN.test(secret)) { return false; }
	const presented = Buffer.from(hashToken(secret), "hex");
	const stored = Buffer.from(storedHash, "hex");
	return presented.length === stored.length && timingSafeEqual(presented, stored);
}

function fence<T>(body: (tx: FenceTransaction) => Promise<T>): Promise<T> {
	return createPeopleStore().withPeopleWriteFence(LOCKED_TABLES, body);
}

export interface SignInHelpState {
	/** The person has a password of their own and is active, so help can be turned on. */
	readonly available: boolean;
	readonly on: boolean;
	/** A link was used and the person has not dismissed the notice yet. */
	readonly notice: { readonly helperName: string; readonly usedAt: number } | null;
}

interface StateRow {
	available: number | boolean;
	on: number | string;
	helper_name: string | null;
	used_at: number | string | null;
}

/** The signed-in person's own choice and notice. Reads only their row and the link their notice names. */
export async function readSignInHelp(person: PersonRecord): Promise<SignInHelpState | null> {
	const [row] = await sqlAll<StateRow>(
		`SELECT (${mayHaveHelp("p")}) AS available,
		   p.sign_in_help_on AS "on", h.name AS helper_name, l.used_at
		 FROM people p
		 LEFT JOIN people_sign_in_help_links l ON l.link_id = p.sign_in_help_notice_link_id AND l.person_id = p.person_id
		 LEFT JOIN people h ON h.person_id = l.helper_id
		 WHERE p.person_id = ?`,
		[person.personId],
	);
	if (!row) { return null; }
	return {
		available: Boolean(row.available),
		on: Number(row.on) === 1,
		notice: row.used_at === null ? null : { helperName: row.helper_name ?? "", usedAt: Number(row.used_at) },
	};
}

export type SetSignInHelpResult = "changed" | "unchanged" | "unavailable";

/**
 * Turn the person's own help on or off. Turning it off ends any unused link at once; either change moves the
 * revision on, so a link made before cannot be used after. Turning it on binds links to the browser holding
 * `deviceSecret` (turning it on again moves them to the new browser); turning it off forgets the browser.
 */
export async function setSignInHelp(
	person: PersonRecord,
	choice:
		| { readonly on: true; readonly deviceSecret: string; /** The address the browser used; null when it sent none. */ readonly origin: string | null }
		| { readonly on: false },
): Promise<SetSignInHelpResult> {
	const { on } = choice;
	const deviceHash = choice.on ? hashToken(choice.deviceSecret) : null;
	const origin = choice.on ? choice.origin : null;
	return await fence(async (tx) => {
		const [row] = await tx.query<{ person_id: string; on: number | string; available: number | boolean }>(
			`SELECT person_id, sign_in_help_on AS "on",
			   (${mayHaveHelp()}) AS available
			 FROM people WHERE person_id = ?`,
			[person.personId],
		);
		if (!row) { return "unavailable"; }
		if (on && !row.available) { return "unavailable"; }
		if ((Number(row.on) === 1) === on) {
			await tx.exec("UPDATE people SET sign_in_help_device_hash = ?, sign_in_help_origin = ? WHERE person_id = ?", [deviceHash, origin, row.person_id]);
			return "unchanged";
		}
		const now = nowSeconds();
		await tx.exec(
			"UPDATE people SET sign_in_help_on = ?, sign_in_help_revision = sign_in_help_revision + 1, sign_in_help_device_hash = ?, sign_in_help_origin = ? WHERE person_id = ?",
			[on ? 1 : 0, deviceHash, origin, row.person_id],
		);
		if (!on) {
			await tx.exec(
				`UPDATE people_sign_in_help_links SET ended_at = ?, ended_reason = 'turned_off' WHERE person_id = ? AND ${LIVE_HELP_LINK}`,
				[now, row.person_id, now],
			);
		}
		return "changed";
	});
}

export async function dismissSignInHelpNotice(person: PersonRecord): Promise<void> {
	await fence(async (tx) => {
		await tx.exec("UPDATE people SET sign_in_help_notice_link_id = NULL WHERE person_id = ?", [person.personId]);
	});
}

export type IssueSignInHelpResult =
	| {
			readonly kind: "issued";
			readonly token: string;
			readonly expiresAt: number;
			readonly name: string;
			/** The address the person's browser used when they turned help on; null when it sent none. */
			readonly origin: string | null;
	  }
	| { readonly kind: "forbidden" | "not_found" | "unavailable" | "address_gone" | "no_address" };

/**
 * An active admin makes a link for another person who has help on. A new link ends the person's earlier
 * unused one, so at most one works at a time.
 */
export async function issueSignInHelpLink(
	admin: PersonRecord,
	target: PersonRecord,
	/** The addresses the server answers at now, when the caller knows them. A link is made only on one of them. */
	answersAt?: readonly string[],
): Promise<IssueSignInHelpResult> {
	return await fence(async (tx) => {
		// Both records may be stale: the fence reads them again.
		const [helper] = await tx.query<{ person_id: string }>(
			`SELECT h.person_id FROM people h WHERE h.person_id = ? AND ${ACTIVE_ADMIN}`,
			[admin.personId],
		);
		if (!helper) { return { kind: "forbidden" }; }
		const [person] = await tx.query<{ name: string; can_be_helped: number | boolean; revision: number | string; origin: string | null }>(
			`SELECT p.name, (${CAN_BE_HELPED}) AS can_be_helped, p.sign_in_help_revision AS revision, p.sign_in_help_origin AS origin
			 FROM people p WHERE p.person_id = ? AND p.purged_at IS NULL AND p.person_id <> ?`,
			[target.personId, helper.person_id],
		);
		if (!person) { return { kind: "not_found" }; }
		if (!person.can_be_helped) { return { kind: "unavailable" }; }
		// The person's browser holds its secret for the address it used; a link anywhere else could not work.
		if (person.origin && answersAt && !answersAt.includes(person.origin)) { return { kind: "address_gone" }; }
		// No address recorded for the person's browser, and none another device can open: a link would reach nobody.
		if (!person.origin && answersAt && answersAt.length === 0) { return { kind: "no_address" }; }
		const now = nowSeconds();
		await tx.exec(
			`UPDATE people_sign_in_help_links SET ended_at = ?, ended_reason = 'replaced' WHERE person_id = ? AND ${LIVE_HELP_LINK}`,
			[now, target.personId, now],
		);
		const token = randomBytes(32).toString("base64url");
		const expiresAt = now + SIGN_IN_HELP_LINK_SECONDS;
		await tx.exec(
			`INSERT INTO people_sign_in_help_links(link_id, token_hash, person_id, helper_id, help_revision, issued_at, expires_at)
			 VALUES(?, ?, ?, ?, ?, ?, ?)`,
			[`hlp_${randomBytes(16).toString("base64url")}`, hashToken(token), target.personId, helper.person_id, Number(person.revision), now, expiresAt],
		);
		return { kind: "issued", token, expiresAt, name: person.name, origin: person.origin };
	});
}

/** The link's row, only while every condition for using it holds. */
const USABLE_LINK = `SELECT l.link_id, p.person_id, p.subject_id, p.sign_in_name, p.sign_in_help_device_hash AS device_hash, (p.recovery_code_hash IS NOT NULL) AS has_recovery_code,
	  p.sign_in_help_origin AS origin, h.name AS helper_name
	FROM people_sign_in_help_links l
	JOIN people p ON p.person_id = l.person_id
	JOIN people h ON h.person_id = l.helper_id
	WHERE l.token_hash = ? AND l.used_at IS NULL AND l.ended_at IS NULL AND l.expires_at > ?
	  AND ${CAN_BE_HELPED} AND p.sign_in_help_revision = l.help_revision AND ${ACTIVE_ADMIN}`;

interface UsableRow {
	link_id: string;
	person_id: string;
	subject_id: string;
	sign_in_name: string | null;
	device_hash: string | null;
	origin: string | null;
	has_recovery_code: number | boolean;
	helper_name: string;
}

/** A link that works, opened in a browser other than the one where the person turned help on. */
export const OTHER_BROWSER = "other_browser";
/** A link that works, opened at an address other than the one the person's browser used to turn help on. */
export const ADDRESS_CHANGED = "address_changed";
/** Why this browser cannot use a link that works, and whether the person's recovery code is a way back for them. */
export interface NotThisBrowser {
	readonly refused: typeof OTHER_BROWSER | typeof ADDRESS_CHANGED;
	readonly hasRecoveryCode: boolean;
}

/** The browser a link is opened in: its cookies, and the address (Origin) its page was loaded from. */
export interface HelpBrowser {
	readonly cookies: Readonly<Record<string, string | undefined>>;
	readonly origin: string | null;
}

/** Why this browser cannot use the link, or null when it can. The address is checked first: a browser at
 * another address never holds the device cookie, which is kept per address. */
function notThisBrowser(row: UsableRow, browser: HelpBrowser): NotThisBrowser | null {
	const hasRecoveryCode = Boolean(row.has_recovery_code);
	if (row.origin !== null && browser.origin !== null && browser.origin !== row.origin) { return { refused: ADDRESS_CHANGED, hasRecoveryCode }; }
	const device = browser.cookies[signInHelpDeviceCookieName({ personId: row.person_id })];
	return isTheDevice(row.device_hash, device) ? null : { refused: OTHER_BROWSER, hasRecoveryCode };
}

/** Whether a link can be used now in this browser, who it is for and who made it. Changes nothing. */
export async function previewSignInHelpLink(
	token: string,
	browser: HelpBrowser,
): Promise<{ readonly subjectId: string; readonly signInName: string | null; readonly helperName: string } | NotThisBrowser | null> {
	if (!TOKEN_PATTERN.test(token)) { return null; }
	const [row] = await sqlAll<UsableRow>(USABLE_LINK, [hashToken(token), nowSeconds()]);
	if (!row) { return null; }
	const refused = notThisBrowser(row, browser);
	if (refused) { return refused; }
	return { subjectId: row.subject_id, signInName: row.sign_in_name, helperName: row.helper_name };
}

/**
 * Spend the link and set the new password in one fenced write: the password is set, every session and token
 * for scripts and tools of the person ends, and the notice is left. No session is made for anyone. Returns
 * null when the link cannot be used (unknown, used, expired, cancelled, or help taken away since it was made),
 * and `OTHER_BROWSER` or `ADDRESS_CHANGED` when it is opened anywhere but the browser, at the address, where
 * the person turned help on.
 */
export async function useSignInHelpLink(input: {
	readonly token: string;
	/** The browser using the link; only the person's own browser, at the address it used, can. */
	readonly browser: HelpBrowser;
	readonly newVerifier: OwnerPasswordVerifier;
}): Promise<{ readonly signInName: string | null } | NotThisBrowser | null> {
	if (!TOKEN_PATTERN.test(input.token)) { return null; }
	const verifierJson = JSON.stringify(parseOwnerPasswordVerifier(input.newVerifier));
	return await fence(async (tx) => {
		const now = nowSeconds();
		const [link] = await tx.query<UsableRow>(USABLE_LINK, [hashToken(input.token), now]);
		if (!link) { return null; }
		// The link stays unused: the person can still open it in their own browser.
		const refused = notThisBrowser(link, input.browser);
		if (refused) { return refused; }
		await tx.exec("UPDATE people_sign_in_help_links SET used_at = ? WHERE link_id = ? AND used_at IS NULL", [now, link.link_id]);
		await tx.exec(
			"UPDATE people SET verifier_json = ?, sign_in_help_notice_link_id = ? WHERE person_id = ?",
			[verifierJson, link.link_id, link.person_id],
		);
		for (const [sql, params] of passwordResetEndStatements({ now, subjectId: link.subject_id })) { await tx.exec(sql, params); }
		return { signInName: link.sign_in_name };
	});
}

export type SignInHelpEventKind = "issued" | "used" | "expired" | "cancelled";
export type SignInHelpEndReason = "turned_off" | "replaced" | "access_ended" | "admin_role_removed" | "restored";

export interface SignInHelpEvent {
	readonly at: number;
	readonly id: string;
	readonly kind: SignInHelpEventKind;
	/** The other person: the admin who made the link, or the person it was for. */
	readonly otherName: string;
	readonly reason: SignInHelpEndReason | null;
	/** Whether the reader made the link (`helper`) or the link was for them (`person`). */
	readonly role: "helper" | "person";
}

interface LinkRow {
	link_id: string;
	person_id: string;
	helper_id: string;
	person_name: string;
	helper_name: string;
	issued_at: number | string;
	expires_at: number | string;
	used_at: number | string | null;
	ended_at: number | string | null;
	ended_reason: SignInHelpEndReason | null;
	reader: string;
}

/**
 * Every help link the reader made or that was for them, as events, newest first. Expiry is when an unused,
 * uncancelled link's hour ran out; nothing is written then.
 */
export async function listSignInHelpActivity(person: PersonRecord): Promise<SignInHelpEvent[]> {
	const rows = await sqlAll<LinkRow>(
		`SELECT l.link_id, l.person_id, l.helper_id, p.name AS person_name, h.name AS helper_name,
		   l.issued_at, l.expires_at, l.used_at, l.ended_at, l.ended_reason, r.person_id AS reader
		 FROM people r
		 JOIN people_sign_in_help_links l ON l.person_id = r.person_id OR l.helper_id = r.person_id
		 JOIN people p ON p.person_id = l.person_id
		 JOIN people h ON h.person_id = l.helper_id
		 WHERE r.person_id = ?`,
		[person.personId],
	);
	const now = nowSeconds();
	const events: SignInHelpEvent[] = [];
	for (const row of rows) {
		const role = row.helper_id === row.reader ? "helper" : "person";
		const otherName = role === "helper" ? row.person_name : row.helper_name;
		const event = (kind: SignInHelpEventKind, at: number, reason: SignInHelpEndReason | null = null) =>
			events.push({ at, id: `${row.link_id}:${kind}`, kind, otherName, reason, role });
		event("issued", Number(row.issued_at));
		if (row.used_at !== null) { event("used", Number(row.used_at)); }
		else if (row.ended_at !== null) { event("cancelled", Number(row.ended_at), row.ended_reason); }
		else if (Number(row.expires_at) <= now) { event("expired", Number(row.expires_at)); }
	}
	return events.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

/**
 * Whether a recovery code can get anyone back in: someone active, whose password DataConnect keeps, has one. The
 * Forgot password page of a server with several people does not know who is asking, so it offers the code way
 * only while this holds.
 */
export async function anyoneCanRecoverWithCode(): Promise<boolean> {
	const rows = await sqlAll<{ person_id: string }>(
		`SELECT p.person_id FROM people p WHERE ${mayHaveHelp("p")} AND p.recovery_code_hash IS NOT NULL LIMIT 1`,
	);
	return rows.length > 0;
}

/** Which people have help on and can be helped now, for the admin's People list. */
export async function listPeopleWhoCanBeHelped(): Promise<Set<string>> {
	const rows = await sqlAll<{ person_id: string }>(`SELECT p.person_id FROM people p WHERE ${CAN_BE_HELPED}`);
	return new Set(rows.map((row) => row.person_id));
}
