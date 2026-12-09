// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Admin help getting back in (DESIGN-DRAFT3 §B), on whichever database the run uses. A is an admin, B a person
 * with their own password. Help is B's own choice; with it on, an active admin can make one link that lets B
 * choose a new password once, within an hour. Making the link gives the admin nothing of B's, using it makes no
 * session for anyone, and turning help off, pausing B, demoting the admin or restoring a backup ends the link.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";

import { issueOwnerToken } from "../server/auth.ts";
import { OWNER_SESSION_COOKIE_NAME } from "../server/owner-session.ts";
import { systemScope } from "../server/person-scope.ts";
import { beginStorageEpochAfterRestore } from "../server/stores/collection-revision-store.ts";
import { issueSignInHelpLink } from "../server/people-sign-in-help.ts";
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import {
	B_PASSWORD,
	OWNER_PASSWORD,
	type PeopleWorld,
	SIGN_IN_NAMES,
	signInAs,
	startPeopleWorld,
} from "./helpers/people/world.ts";

/**
 * The console reads these answers through its own schemas and writes their sentences from them; both are checked
 * on the real answers here. Loaded at run time: the console is its own package with its own type settings.
 */
interface ConsoleWords {
	activitySentence: (event: unknown) => string;
	signInHelpActivity: { parse: (body: unknown) => { events: unknown[] } };
	signInHelpState: { parse: (body: unknown) => { notice: unknown } };
}
const CONSOLE_WORDS = new URL("../../apps/console/src/app/(console)/settings/sign-in-help/sign-in-help-words.ts", import.meta.url).href;
let words: ConsoleWords;

let world: PeopleWorld;
let a: string;
/** B's password changes as links are used. */
let bPassword = B_PASSWORD;
let passwordTurn = 0;

before(async () => {
	words = (await import(CONSOLE_WORDS)) as ConsoleWords;
	world = await startPeopleWorld({ appManagedPassword: true });
	console.log(`people-sign-in-help: running on ${world.backend}`);
	a = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
});

after(async () => {
	await world?.close();
});

interface Answer {
	readonly body: Record<string, unknown> | null;
	readonly cookies: string[];
	readonly status: number;
	readonly text: string;
}

async function call(cookie: string, path: string, body?: Record<string, unknown>, origin?: string): Promise<Answer> {
	const response = await fetch(`${world.asUrl}${path}`, {
		...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
		headers: {
			Accept: "application/json",
			...(body ? { "Content-Type": "application/json" } : {}),
			...(cookie ? { Cookie: cookie } : {}),
			...(origin ? { Origin: origin } : {}),
		},
		redirect: "manual",
	});
	const text = await response.text();
	let parsed: Record<string, unknown> | null;
	try {
		parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
	} catch {
		parsed = null;
	}
	return { body: parsed, cookies: response.headers.getSetCookie(), status: response.status, text };
}

async function signInB(): Promise<string> {
	return await signInAs(world.asUrl, SIGN_IN_NAMES.B, bPassword);
}

async function personIds(): Promise<Record<"A" | "B", string>> {
	const roster = (await call(a, "/owner/people?view=management")).body as {
		people: { id: string; signInName: string | null }[];
	};
	const id = (name: string) => roster.people.find((person) => person.signInName === name)?.id ?? "";
	return { A: id(SIGN_IN_NAMES.A), B: id(SIGN_IN_NAMES.B) };
}

async function canHelp(cookie: string, signInName: string): Promise<boolean> {
	const roster = (await call(cookie, "/owner/people?view=management")).body as {
		people: { canHelpSignIn: boolean; signInName: string | null }[];
	};
	return roster.people.find((person) => person.signInName === signInName)?.canHelpSignIn === true;
}

function tokenOf(link: unknown): string {
	assert.equal(typeof link, "string", "the admin is shown a link");
	const url = new URL(link as string);
	assert.equal(url.pathname, "/sign-in-help");
	assert.equal(url.search, "", "the token is not in the part of the address a server sees");
	return new URLSearchParams(url.hash.slice(1)).get("token") ?? "";
}

async function issueFor(cookie: string, personId: string): Promise<Answer> {
	return await call(cookie, `/owner/people/${encodeURIComponent(personId)}/sign-in-help`, {});
}

function nextPassword(): string {
	passwordTurn += 1;
	return `a new password for bea, turn ${passwordTurn}`;
}

/** The device cookie each person's browser got when they last turned help on: a link works only there. */
const device: Partial<Record<"A" | "B", string>> = {};

async function preview(token: string, cookie = device.B ?? ""): Promise<Answer> {
	return await call(cookie, "/owner/sign-in-help/preview", { token });
}

/** By default from B's own browser, signed out. */
async function spendLink(token: string, cookie = device.B ?? ""): Promise<Answer> {
	const newPassword = nextPassword();
	const used = await call(cookie, "/owner/sign-in-help/use", { newPassword, token });
	if (used.status === 200) bPassword = newPassword;
	return used;
}

async function setHelp(cookie: string, on: boolean, currentPassword?: string): Promise<Answer> {
	// From the browser's page, as a browser sends it: with its Origin.
	const answer = await call(cookie, "/owner/sign-in-help", { on, ...(currentPassword === undefined ? {} : { currentPassword }) }, new URL(world.asUrl).origin);
	const set = answer.cookies.find((value) => value.startsWith("pdpp_sign_in_help_device_"));
	if (answer.status === 204 && on) {
		assert.match(set ?? "", /HttpOnly/, "turning help on leaves a secret in this browser");
		assert.match(set ?? "", /Path=\/owner\/sign-in-help/);
		device[cookie === a ? "A" : "B"] = (set ?? "").split(";", 1)[0] ?? "";
	}
	return answer;
}

async function activity(cookie: string) {
	return ((await call(cookie, "/owner/sign-in-help/activity")).body as {
		events: { kind: string; otherName: string; reason: string | null; role: string }[];
	}).events;
}

test("help is off until B turns it on with B's own password; an admin cannot turn it on for B", async () => {
	const ids = await personIds();
	const b = await signInB();
	assert.deepEqual((await call(b, "/owner/sign-in-help")).body, {
		available: true,
		hasRecoveryCode: false,
		notice: null,
		object: "sign_in_help",
		on: false,
	});
	assert.equal(await canHelp(a, SIGN_IN_NAMES.B), false, "no action on B's row while help is off");
	assert.equal((await issueFor(a, ids.B)).status, 404, "the link route answers as if B were not there");

	assert.equal((await setHelp(b, true)).status, 401, "turning help on needs a password");
	assert.equal((await setHelp(b, true, OWNER_PASSWORD)).status, 401, "the admin's password does not turn on B's help");
	// The only route that turns help on acts on the caller; A turning it on changes A's choice, not B's.
	assert.equal((await setHelp(a, true, OWNER_PASSWORD)).status, 204);
	assert.equal((await call(b, "/owner/sign-in-help")).body?.on, false);
	assert.equal((await setHelp(a, false)).status, 204);

	assert.equal((await setHelp(b, true, bPassword)).status, 204);
	assert.equal((await call(b, "/owner/sign-in-help")).body?.on, true);
	assert.equal(await canHelp(a, SIGN_IN_NAMES.B), true, "with help on, B's row offers the admin the link");
	assert.equal((await call(b, "/owner/people?view=management")).status, 404, "a person who is not an admin sees no People list");
});

test("a link sets B's new password once, ends B's sessions and tokens, and gives the admin nothing of B's", async () => {
	const ids = await personIds();
	const b1 = await signInB();
	const b2 = await signInB();
	await setHelp(b1, true, bPassword);
	const bToken = await issueOwnerToken(world.people.B.subject, { clientId: "pdpp_cli" });
	const tokenStatus = async (token: string) =>
		(await fetch(`${world.rsUrl}/v1/streams`, { headers: { Authorization: `Bearer ${token}` } })).status;
	assert.notEqual(await tokenStatus(bToken), 401, "set-up: B's token works");

	const issued = await issueFor(a, ids.B);
	assert.equal(issued.status, 201);
	assert.deepEqual(Object.keys(issued.body ?? {}).sort(), ["expiresAt", "link", "name", "object", "onPersonsAddress"]);
	assert.deepEqual(issued.cookies.filter((cookie) => cookie.startsWith(`${OWNER_SESSION_COOKIE_NAME}=`)), [], "making a link signs nobody in");
	for (const secret of [world.people.B.recordKey, world.people.B.connectionId, world.people.B.ownerToken]) {
		assert.ok(!issued.text.includes(secret), "the admin's answer holds nothing of B's data");
	}
	const now = Math.floor(Date.now() / 1000);
	const expiresAt = Number(issued.body?.expiresAt);
	assert.ok(expiresAt > now + 3500 && expiresAt <= now + 3600, "the link works for one hour");
	const token = tokenOf(issued.body?.link);

	const stored = await sqlAll<Record<string, unknown>>("SELECT * FROM people_sign_in_help_links WHERE person_id = ?", [ids.B]);
	assert.ok(stored.length > 0);
	assert.ok(stored.every((row) => !Object.values(row).includes(token)), "the token itself is never stored");
	assert.ok(stored.some((row) => row.token_hash === createHash("sha256").update(token).digest("hex")));

	assert.equal((await call(a, "/owner/sign-in-help/preview", { token })).status, 409, "the admin's signed-in browser cannot open it");
	const adminUse = await spendLink(token, a);
	assert.equal(adminUse.status, 409, "nor set B's password with it");
	assert.equal((await preview(token)).body?.signInName, SIGN_IN_NAMES.B);

	const oldPassword = bPassword;
	const used = await spendLink(token);
	assert.equal(used.status, 200);
	assert.equal(used.body?.signInName, SIGN_IN_NAMES.B);
	assert.deepEqual(used.cookies.filter((cookie) => cookie.startsWith(`${OWNER_SESSION_COOKIE_NAME}=`)), [], "using the link signs nobody in");

	const again = await spendLink(token);
	assert.equal(again.status, 404, "a used link is refused");

	assert.equal((await call(b1, "/owner/sessions")).status, 401, "B's sessions ended");
	assert.equal((await call(b2, "/owner/sessions")).status, 401, "on every device");
	assert.equal(await tokenStatus(bToken), 401, "B's tokens for scripts and tools ended");
	assert.equal((await call(a, "/owner/sessions")).status, 200, "the admin's own session is untouched");
	assert.notEqual(await tokenStatus(world.people.A.ownerToken), 401, "and so is the admin's token");
	const oldSignIn = await fetch(`${world.asUrl}/owner/login`, {
		body: JSON.stringify({ password: oldPassword, signInName: SIGN_IN_NAMES.B }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	assert.equal(oldSignIn.status, 401, "the old password no longer works");

	// The notice: on every device B signs in on, until B dismisses it; never on A's.
	const b3 = await signInB();
	const b4 = await signInB();
	for (const cookie of [b3, b4]) {
		const state = words.signInHelpState.parse((await call(cookie, "/owner/sign-in-help")).body);
		const notice = state.notice as { helperName: string; usedAt: number };
		assert.equal(notice?.helperName, "Admin");
		assert.ok(notice.usedAt >= now);
	}
	assert.equal((await call(b3, "/owner/sign-in-help")).body?.notice !== null, true, "reading it does not dismiss it");
	assert.equal((await call(a, "/owner/sign-in-help")).body?.notice, null, "the notice is B's alone");
	assert.equal((await call(b3, "/owner/sign-in-help/notice/dismiss", {})).status, 204);
	assert.equal((await call(b4, "/owner/sign-in-help")).body?.notice, null, "dismissed once, gone everywhere");
	assert.equal((await call(b4, "/owner/sign-in-help")).body?.on, true, "help stays as B left it");

	const forB = await activity(b4);
	const forA = await activity(a);
	const sentences = (cookie: string) =>
		call(cookie, "/owner/sign-in-help/activity").then((answer) => words.signInHelpActivity.parse(answer.body).events.map(words.activitySentence));
	assert.ok((await sentences(b4)).includes("Admin made a link for you to choose a new password."));
	assert.ok((await sentences(b4)).includes("The sign-in help link Admin made was used to set a new password. You were signed out everywhere."));
	assert.ok((await sentences(a)).includes("You made a link for B to choose a new password."));
	assert.ok((await sentences(a)).includes("The sign-in help link you made for B was used to set a new password."));
	for (const [events, role, otherName] of [[forB, "person", "Admin"], [forA, "helper", "B"]] as const) {
		const kinds = events.filter((event) => event.role === role && event.otherName === otherName).map((event) => event.kind);
		assert.ok(kinds.includes("issued") && kinds.includes("used"), `${role} sees the link made and used`);
	}
});

test("the link alone sets nothing: only the browser where B turned help on can use it, so the admin who made it cannot use it elsewhere", async () => {
	const ids = await personIds();
	const b = await signInB();
	assert.equal((await setHelp(b, true, bPassword)).status, 204);
	const token = tokenOf((await issueFor(a, ids.B)).body?.link);
	const before = bPassword;
	// The admin, signed out, holding the link; with A's own help cookie; with B's cookie name and a made-up secret.
	const bCookieName = (device.B ?? "").slice(0, (device.B ?? "").indexOf("="));
	for (const cookie of ["", device.A ?? "", `${bCookieName}=${"x".repeat(43)}`]) {
		const looked = await preview(token, cookie);
		assert.equal(looked.status, 403);
		assert.equal((looked.body?.error as { code?: string } | undefined)?.code, "sign_in_help_other_browser");
		assert.ok(!looked.text.includes(SIGN_IN_NAMES.B), "it does not say whose link it is");
		assert.equal(looked.body?.hasRecoveryCode, false, "it says whether a recovery code can be the way back, and B has none");
		const tried = await spendLink(token, cookie);
		assert.equal(tried.status, 403, "and cannot set B's password");
	}
	assert.equal(bPassword, before);
	assert.ok(await signInB(), "B's password is unchanged");
	const [link] = await sqlAll<{ used_at: unknown }>("SELECT used_at FROM people_sign_in_help_links WHERE token_hash = ?", [
		createHash("sha256").update(token).digest("hex"),
	]);
	assert.equal(link?.used_at, null, "the link is not spent");
	assert.equal((await spendLink(token)).status, 200, "B's own browser still can");
});

/** One browser's cookies: each answer's Set-Cookie lines are kept or, at Max-Age=0, dropped. */
function browserJar() {
	const jar = new Map<string, string>();
	return {
		get header() { return [...jar].map(([name, value]) => `${name}=${value}`).join("; "); },
		keep(answer: Answer) {
			for (const line of answer.cookies) {
				const [pair = ""] = line.split(";", 1);
				const name = pair.slice(0, pair.indexOf("="));
				if (/Max-Age=0\b/i.test(line)) jar.delete(name);
				else jar.set(name, pair.slice(name.length + 1));
			}
		},
	};
}

test("in one browser two people share, A turning help on and off leaves B's link working there", async () => {
	const ids = await personIds();
	const here = new URL(world.asUrl).origin;
	const shared = browserJar();
	// B turns help on in the shared browser, then signs out; A signs in there and turns their own help on, then off.
	const b = await signInB();
	const bOn = await call(`${b}; ${shared.header}`, "/owner/sign-in-help", { on: true, currentPassword: bPassword }, here);
	assert.equal(bOn.status, 204);
	shared.keep(bOn);
	for (const on of [true, false]) {
		const aTurned = await call(`${a}; ${shared.header}`, "/owner/sign-in-help", { on, ...(on ? { currentPassword: OWNER_PASSWORD } : {}) }, here);
		assert.equal(aTurned.status, 204);
		shared.keep(aTurned);
		const token = tokenOf((await issueFor(a, ids.B)).body?.link);
		const looked = await call(shared.header, "/owner/sign-in-help/preview", { token }, here);
		assert.equal(looked.status, 200, `after A turned their help ${on ? "on" : "off"}, B's link still works in the shared browser`);
	}
});

test("a link is made on the address B's browser used, and not at all once the server no longer answers there", async () => {
	const ids = await personIds();
	const b = await signInB();
	assert.equal((await setHelp(b, true, bPassword)).status, 204);
	const linksBefore = (await sqlAll("SELECT link_id FROM people_sign_in_help_links WHERE person_id = ?", [ids.B])).length;
	const gone = await call(a, `/owner/people/${encodeURIComponent(ids.B)}/sign-in-help`, { answersAt: ["https://a-new-address.example"] });
	assert.equal(gone.status, 409);
	assert.equal((gone.body?.error as { code?: string } | undefined)?.code, "sign_in_help_address_gone");
	// The admin is not told whether the person has a recovery code: the advice holds either way.
	assert.doesNotMatch(String((gone.body?.error as { message?: string } | undefined)?.message), /recovery code/);
	assert.match(String((gone.body?.error as { message?: string } | undefined)?.message), /Forgot password page/);
	assert.equal((await sqlAll("SELECT link_id FROM people_sign_in_help_links WHERE person_id = ?", [ids.B])).length, linksBefore, "no link is made");

	const here = new URL(world.asUrl).origin;
	const made = await call(a, `/owner/people/${encodeURIComponent(ids.B)}/sign-in-help`, { answersAt: ["https://a-new-address.example", here] });
	assert.equal(made.status, 201);
	assert.equal(new URL(String(made.body?.link)).origin, here, "on the address B's browser used");
	assert.equal(made.body?.onPersonsAddress, true);

	// Opened at another address, even with B's browser cookie, the link is refused as an address change, unspent.
	const token = tokenOf(made.body?.link);
	const elsewhere = "https://a-new-address.example";
	const looked = await call(device.B ?? "", "/owner/sign-in-help/preview", { token }, elsewhere);
	assert.equal(looked.status, 403);
	assert.equal((looked.body?.error as { code?: string } | undefined)?.code, "sign_in_help_address_changed");
	const tried = await call(device.B ?? "", "/owner/sign-in-help/use", { newPassword: nextPassword(), token }, elsewhere);
	assert.equal(tried.status, 403);
	assert.equal((tried.body?.error as { code?: string } | undefined)?.code, "sign_in_help_address_changed");
	assert.ok(await signInB(), "B's password is unchanged");
	assert.equal((await call(device.B ?? "", "/owner/sign-in-help/preview", { token }, here)).status, 200, "at B's address it still works");

	// A browser that sent no address, and no address another device can open: no link is made.
	assert.equal((await call(b, "/owner/sign-in-help", { on: true, currentPassword: bPassword })).status, 204);
	const nowhere = await call(a, `/owner/people/${encodeURIComponent(ids.B)}/sign-in-help`, { answersAt: [] });
	assert.equal(nowhere.status, 409);
	assert.equal((nowhere.body?.error as { code?: string } | undefined)?.code, "sign_in_help_no_address");
	assert.equal((await setHelp(b, true, bPassword)).status, 204, "B's browser and address are recorded again");
});

test("turning help off ends an unused link at once, and both people see why", async () => {
	const ids = await personIds();
	const b = await signInB();
	const token = tokenOf((await issueFor(a, ids.B)).body?.link);
	assert.equal((await setHelp(b, false)).status, 204, "turning help off needs only B's session");
	assert.equal((await call("", "/owner/sign-in-help/preview", { token })).status, 404);
	assert.equal((await spendLink(token)).status, 404, "a link is refused after B turned help off");
	assert.equal(await canHelp(a, SIGN_IN_NAMES.B), false);
	assert.equal((await issueFor(a, ids.B)).status, 404, "and no new one can be made");
	for (const events of [await activity(b), await activity(a)]) {
		assert.ok(events.some((event) => event.kind === "cancelled" && event.reason === "turned_off"));
	}
});

test("pausing B ends the link, and letting B back in does not bring it back", async () => {
	const ids = await personIds();
	const b = await signInB();
	await setHelp(b, true, bPassword);
	const token = tokenOf((await issueFor(a, ids.B)).body?.link);
	assert.equal((await call(a, `/owner/people/${ids.B}/access`, { action: "pause" })).status, 204);
	assert.equal((await issueFor(a, ids.B)).status, 404, "no link for a paused person");
	assert.equal((await call(a, `/owner/people/${ids.B}/access`, { action: "restore" })).status, 204);
	assert.equal((await spendLink(token)).status, 404, "the link made before the pause stays dead");
	assert.ok((await activity(a)).some((event) => event.kind === "cancelled" && event.reason === "access_ended"));
});

test("only an active admin makes a link, and a demoted admin's unused link dies", async () => {
	const ids = await personIds();
	// A turns on A's own help; B, a person and not an admin, cannot make a link for A.
	assert.equal((await setHelp(a, true, OWNER_PASSWORD)).status, 204);
	let b = await signInB();
	assert.equal((await issueFor(b, ids.A)).status, 404, "a person who is not an admin cannot make a link");
	assert.equal((await issueFor(a, ids.A)).status, 404, "an admin cannot make a link for themself");

	assert.equal((await call(a, `/owner/people/${ids.B}/role`, { role: "admin" })).status, 204);
	b = await signInB();
	const issued = await issueFor(b, ids.A);
	assert.equal(issued.status, 201, "an active admin can");
	const token = tokenOf(issued.body?.link);

	assert.equal((await call(a, `/owner/people/${ids.B}/role`, { role: "person" })).status, 204);
	b = await signInB();
	assert.equal((await issueFor(b, ids.A)).status, 404, "a demoted admin cannot make a link");
	// The write itself checks the role, not only the route in front of it: a demotion that lands between the two still wins.
	const store = createPeopleStore();
	const [notAdmin, someone] = await Promise.all([store.findBySubject(world.people.B.subject), store.findBySubject(world.people.A.subject)]);
	assert.ok(notAdmin && someone);
	assert.equal((await issueSignInHelpLink(notAdmin, someone)).kind, "forbidden");
	assert.equal((await call("", "/owner/sign-in-help/preview", { token })).status, 404, "and their unused link died");
	assert.ok((await activity(a)).some((event) => event.kind === "cancelled" && event.reason === "admin_role_removed"));
	assert.equal((await setHelp(a, false)).status, 204);
});

test("an expired link is refused, and a backup restore cancels an unused one", async () => {
	const ids = await personIds();
	const b = await signInB();
	await setHelp(b, true, bPassword);
	const expired = tokenOf((await issueFor(a, ids.B)).body?.link);
	const hash = createHash("sha256").update(expired).digest("hex");
	// An hour passing, written down: the only thing changed is the link's own end time.
	await sqlAll("UPDATE people_sign_in_help_links SET expires_at = ? WHERE token_hash = ? RETURNING link_id", [
		Math.floor(Date.now() / 1000) - 1,
		hash,
	]);
	assert.equal((await spendLink(expired)).status, 404, "an expired link is refused");
	assert.ok((await activity(b)).some((event) => event.kind === "expired"), "B sees it expired");

	const restored = tokenOf((await issueFor(a, ids.B)).body?.link);
	await beginStorageEpochAfterRestore(systemScope("test"));
	assert.equal((await spendLink(restored)).status, 404, "a link from before a restore cannot be used after it");
	assert.ok((await activity(a)).some((event) => event.kind === "cancelled" && event.reason === "restored"));
});

test("with several people, the Forgot password page offers only ways that work without the old password", async () => {
	const forgot = async () => await (await fetch(`${world.asUrl}/owner/recover`, { headers: { Accept: "text/html" } })).text();
	const codeWay = "Enter your recovery code and choose a new password. You will need to sign in again on every device.";
	const everyTime = [
		"A device that is still signed in keeps working. It can’t set a new password without the old one.",
		"Ask the person who manages this DataConnect",
		"If you turned on help, ask them for a link to choose a new password.",
		"Files you uploaded and history a service no longer keeps are gone.",
	];
	const [count] = await sqlAll<{ n: number | string }>("SELECT COUNT(*) AS n FROM people WHERE recovery_code_hash IS NOT NULL");
	assert.equal(Number(count?.n), 0, "nobody here has a recovery code yet");
	const without = await forgot();
	for (const words of everyTime) assert.ok(without.includes(words), `the page says: ${words}`);
	assert.ok(!/Change password|open Settings/.test(without), "it never sends someone who forgot their password to Change password, which asks for it");
	assert.ok(!without.includes(codeWay) && !without.includes('name="recoveryCode"'), "with no recovery code anywhere, it offers none");

	// A's password here lives in the environment, so the recovery form refuses A whatever A's row holds. A code
	// stored on that row, beside a verifier, is not a way back in, so the page still offers none.
	const ids = await personIds();
	const [rowA] = await sqlAll<{ verifier_json: unknown }>("SELECT verifier_json FROM people WHERE person_id = ?", [ids.A]);
	const [rowB] = await sqlAll<{ verifier_json: unknown }>("SELECT verifier_json FROM people WHERE person_id = ?", [ids.B]);
	await sqlAll("UPDATE people SET verifier_json = ?, recovery_code_hash = ? WHERE person_id = ? RETURNING person_id", [
		rowB?.verifier_json, "a-stored-code-hash", ids.A,
	]);
	try {
		const ownerCodeOnly = await forgot();
		assert.ok(!ownerCodeOnly.includes(codeWay) && !ownerCodeOnly.includes('name="recoveryCode"'),
			"a code the recovery form would refuse is not offered");
	} finally {
		await sqlAll("UPDATE people SET verifier_json = ?, recovery_code_hash = NULL WHERE person_id = ? RETURNING person_id", [
			rowA?.verifier_json ?? null, ids.A,
		]);
	}

	const b = await signInB();
	const made = await call(b, "/owner/recovery-code", { currentPassword: bPassword });
	assert.ok(made.status < 400, `B makes a recovery code (${made.status})`);
	const withCode = await forgot();
	assert.ok(withCode.includes(codeWay) && withCode.includes('name="recoveryCode"'), "once someone has a code, the code way is offered");
	assert.ok(!/Change password|open Settings/.test(withCode));
});
