// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Joining through the sign-in service without an invitation (R26).
 *
 * Risk: the rule lets in someone it should not (a removed person, someone not in the group, someone whose service
 * sent nothing usable), the join step trusts what the browser sends, or turning the rule off or changing the client
 * strands people who joined. Oracles: the decision table below, written out by hand; what the store holds after each
 * step; and the server's answers over HTTP to a sign-in service played in-process (no network: `fetch` to the
 * service's address is answered here).
 */

import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { SignJWT } from "jose";
import { buildAsApp } from "../server/index.ts";
import { attachPeopleRoutes, type PeopleRouteApp } from "../server/owner-people-routes.ts";
import {
	type AdmissionRule,
	type Arrival,
	decideArrival,
	didYouMean,
	type GroupsEvidence,
	type LinkState,
	MAX_GROUP_NAME_LENGTH,
	MAX_SENT_GROUPS,
	previewRule,
	readServiceGroups,
	type ServiceGroups,
} from "../server/people-admission.ts";
import { previewWords, removeKeepsOut, turnedAwayWords, WHO_CAN_JOIN } from "../server/people-admission-words.ts";
import { forgetProviderKeys } from "../server/people-oidc.ts";
import { purgeExpiredPeople } from "../server/people-purge.ts";
import { systemScope } from "../server/person-scope.ts";
import type { ReadAuthority } from "../server/read-authority.ts";
import { storedGroups } from "../server/stores/people-admission-sql.ts";
import {
	adminSeesGroups,
	allowAgain,
	decideServiceArrival,
	listJoinedByRule,
	listNotLetBack,
	listTurnedAway,
	previewPeople,
	recordLastGroups,
	recordTurnedAway,
	seenGroupNames,
	saveAdmission,
	TURNED_AWAY_ROWS,
} from "../server/stores/people-admission-store.ts";
import { findOidcPersonSubject, listProviderOnlyNames, recordOidcTest } from "../server/stores/people-oidc-store.ts";
import {
	changePersonAccess,
	createPeopleInvite,
	createPeopleStore,
	joinThroughService,
	PERSON_REMOVAL_RETENTION_SECONDS,
	type PersonRecord,
	sqlAll,
} from "../server/stores/people-store.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { OWNER_PASSWORD, signInAs } from "./helpers/people/world.ts";

const ISSUER = "https://sign-in.admission.test";
const CLIENT = "dataconnect-admission";
const REVISION = "admission-revision";
const SERVICE = "Hearth";
const ADMIN = "admission-admin";
const ADMIN_ROSTER_SCOPE = systemScope("synthetic administrator People roster");
const ACTIVE_ROSTER_SERVICE = { revision: REVISION, issuer: ISSUER };

// --- The groups claim, read from the ID token or else from userinfo --------------------------------------------------

const list = (values: string[], from: "id_token" | "userinfo"): ServiceGroups => ({ sent: true, values, from, complete: true });
const partial = (values: string[], from: "id_token" | "userinfo"): ServiceGroups => ({ sent: true, values, from, complete: false });
const none = (shape: "absent" | "empty" | "wrong_type"): ServiceGroups => ({ sent: false, shape });
/** Groups as a sign-in carries them: read under a claim name, by default the one a rule saved by `setRule` uses. */
const under = (groups: ServiceGroups, claim = "groups"): GroupsEvidence => ({ claim, groups });

/** More group names than one sign-in keeps; the last is past the cap. */
const MANY_GROUPS = [...Array.from({ length: MAX_SENT_GROUPS }, (_, index) => `team-${index}`), "family"];

test("groups are read from the ID token, else from userinfo; only a list of text or one text counts", () => {
	const shapes: Array<[string, unknown, ServiceGroups, ServiceGroups]> = [
		// [shape, claim value, read from the ID token, read from userinfo only]
		["a list", ["family", " friends "], list(["family", "friends"], "id_token"), list(["family", "friends"], "userinfo")],
		["one text", "family", list(["family"], "id_token"), list(["family"], "userinfo")],
		["absent", undefined, none("absent"), none("absent")],
		["empty", [], none("empty"), none("empty")],
		["blank text", "  ", none("empty"), none("empty")],
		["wrong type: a number", 7, none("wrong_type"), none("wrong_type")],
		["wrong type: an object", { family: true }, none("wrong_type"), none("wrong_type")],
		["wrong type: a list with a number", ["family", 7], none("wrong_type"), none("wrong_type")],
		["a name too long to read", ["family", "x".repeat(MAX_GROUP_NAME_LENGTH + 1)], partial(["family"], "id_token"), partial(["family"], "userinfo")],
		["only names too long to read", ["x".repeat(MAX_GROUP_NAME_LENGTH + 1)], none("wrong_type"), none("wrong_type")],
		["more names than are kept", MANY_GROUPS, partial(MANY_GROUPS.slice(0, MAX_SENT_GROUPS), "id_token"), partial(MANY_GROUPS.slice(0, MAX_SENT_GROUPS), "userinfo")],
		["blank names among others", ["family", " "], list(["family"], "id_token"), list(["family"], "userinfo")],
	];
	for (const [shape, value, fromIdToken, fromUserinfo] of shapes) {
		const claims = value === undefined ? {} : { groups: value };
		assert.deepEqual(readServiceGroups("groups", claims, undefined), fromIdToken, `${shape}, in the ID token`);
		assert.deepEqual(readServiceGroups("groups", {}, claims), fromUserinfo, `${shape}, only in userinfo`);
	}
	// The ID token's claim is the answer when present, even when userinfo has a usable one.
	assert.deepEqual(readServiceGroups("groups", { groups: 7 }, { groups: ["family"] }), none("wrong_type"));
	// Another claim name, when the admin set one.
	assert.deepEqual(readServiceGroups("roles", { groups: ["x"], roles: ["family"] }, undefined), list(["family"], "id_token"));
	// No path or expression language: a dotted name is a plain claim name.
	assert.deepEqual(readServiceGroups("realm.groups", { realm: { groups: ["family"] } }, undefined), none("absent"));
});

// --- The decision table -----------------------------------------------------------------------------------------------

const RULES: Record<string, AdmissionRule> = {
	invite: { kind: "invite" },
	group: { kind: "groups", groups: ["family"] },
	anyone: { kind: "anyone" },
};

/** Each groups shape the service can send, as it arrives in the ID token and as it arrives only in userinfo. */
const GROUPS: Record<string, unknown> = {
	"list in family": ["friends", "family"],
	"list not in family": ["friends"],
	"one text family": "family",
	"one text other": "/family",
	absent: undefined,
	empty: [],
	"wrong type": { family: true },
	"cut short, family kept": ["family", "x".repeat(MAX_GROUP_NAME_LENGTH + 1)],
	"cut short, family not kept": MANY_GROUPS,
};

function groupsFor(shape: string, where: "id_token" | "userinfo"): ServiceGroups {
	const value = GROUPS[shape];
	const claims = value === undefined ? {} : { groups: value };
	return where === "id_token" ? readServiceGroups("groups", claims, undefined) : readServiceGroups("groups", {}, claims);
}

/** For a newcomer (no link, not kept out): outcome and words for each rule × groups shape, written out by hand. */
const NEWCOMER: Record<string, Record<string, string>> = {
	invite: {
		"list in family": "turned away: not invited",
		"list not in family": "turned away: not invited",
		"one text family": "turned away: not invited",
		"one text other": "turned away: not invited",
		absent: "turned away: not invited",
		empty: "turned away: not invited",
		"wrong type": "turned away: not invited",
		"cut short, family kept": "turned away: not invited",
		"cut short, family not kept": "turned away: not invited",
	},
	group: {
		"list in family": "join",
		"list not in family": "turned away: not in family",
		"one text family": "join",
		"one text other": "turned away: not in family",
		absent: "turned away: Hearth sent no groups",
		empty: "turned away: not in family",
		"wrong type": "turned away: couldn’t read Hearth’s groups",
		"cut short, family kept": "join",
		"cut short, family not kept": "turned away: couldn’t read Hearth’s groups",
	},
	anyone: {
		"list in family": "join",
		"list not in family": "join",
		"one text family": "join",
		"one text other": "join",
		absent: "join",
		empty: "join",
		"wrong type": "join",
		"cut short, family kept": "join",
		"cut short, family not kept": "join",
	},
};

/** Whatever the rule and groups: a link or a "not let back in" mark decides first. */
const STANDING: Array<[LinkState, boolean, string]> = [
	["active", false, "sign in"],
	["active", true, "sign in"],
	["paused", false, "unavailable"],
	["paused", true, "unavailable"],
	["removing", false, "unavailable"],
	["removing", true, "unavailable"],
	["unproven", false, "unavailable"],
	["none", true, "turned away: removed from People"],
];

function said(rule: AdmissionRule, arrival: Arrival): string {
	const decision = decideArrival(rule, arrival);
	if (decision.kind === "sign_in") return "sign in";
	if (decision.kind !== "turned_away") return decision.kind;
	return `turned away: ${turnedAwayWords(decision.reason, rule.kind === "groups" ? rule.groups : [], SERVICE)}`;
}

test("the admission decision: rule × link × paused, removing, not let back in × groups shape × ID token or userinfo", () => {
	let rows = 0;
	for (const [ruleName, rule] of Object.entries(RULES)) {
		for (const shape of Object.keys(GROUPS)) {
			for (const where of ["id_token", "userinfo"] as const) {
				const groups = groupsFor(shape, where);
				const row = `${ruleName} / ${shape} / ${where}`;
				assert.equal(said(rule, { link: "none", notLetBack: false, groups }), NEWCOMER[ruleName]![shape], `newcomer: ${row}`);
				for (const [link, notLetBack, outcome] of STANDING) {
					assert.equal(said(rule, { link, notLetBack, groups }), outcome, `${link}${notLetBack ? ", not let back in" : ""}: ${row}`);
				}
				rows += 1 + STANDING.length;
			}
		}
	}
	assert.equal(rows, 3 * 9 * 2 * 9);
	// Groups not known at all (the userinfo answer failed, or read under another claim) are turned away too.
	assert.equal(said(RULES.group!, { link: "none", notLetBack: false, groups: null }), "turned away: couldn’t read Hearth’s groups");
	assert.equal(said(RULES.anyone!, { link: "none", notLetBack: false, groups: null }), "join");
});

/** What the preview says of someone whose last sign-in sent these groups, under "family": written out by hand. */
const PREVIEWED: Record<string, "joins" | "not" | "unknown"> = {
	"list in family": "joins",
	"list not in family": "not",
	"one text family": "joins",
	"one text other": "not",
	absent: "unknown",
	empty: "not",
	"wrong type": "unknown",
	"cut short, family kept": "joins",
	"cut short, family not kept": "unknown",
};

test("the preview says what the sign-in decides: joins where it joins, not where it says not in the group, else not known", () => {
	for (const shape of Object.keys(GROUPS)) {
		for (const where of ["id_token", "userinfo"] as const) {
			const groups = groupsFor(shape, where);
			const preview = previewRule(RULES.group!, [{ name: "Sam", you: false, groups }]);
			const answer = preview.joins.length ? "joins" : preview.not.length ? "not" : "unknown";
			assert.equal(answer, PREVIEWED[shape], `${shape} / ${where}`);
			const said = NEWCOMER.group![shape]!;
			assert.equal(said === "join" ? "joins" : said === "turned away: not in family" ? "not" : "unknown", answer, `${shape} / ${where}: the sign-in agrees`);
		}
	}
	assert.deepEqual(previewRule(RULES.group!, [{ name: "Sam", you: false, groups: null }]).unknown, ["Sam"]);
});

test("\"Did you mean\" offers a seen name that differs only by letter case or a leading slash", () => {
	assert.deepEqual(didYouMean(["Family", "/friends", "work", "family"], ["family", "friends", "/team"]), [
		{ typed: "Family", seen: "family" },
		{ typed: "/friends", seen: "friends" },
	]);
	assert.deepEqual(didYouMean(["team"], ["/team"]), [{ typed: "team", seen: "/team" }]);
	assert.deepEqual(didYouMean(["fam"], ["family"]), [], "no guessing beyond case and a leading slash");
});

test("the preview words name who would join, who would not, and whose groups are not known yet", () => {
	const rule = { kind: "groups", groups: ["family"] } as const;
	const preview = previewRule(rule, [
		{ name: "Admin Ada", you: true, groups: list(["family"], "id_token") },
		{ name: "Maya", you: false, groups: list(["family"], "id_token") },
		{ name: "Sam", you: false, groups: list(["family", "work"], "userinfo") },
		{ name: "Alex", you: false, groups: list(["friends"], "id_token") },
		{ name: "Kim", you: false, groups: null },
	]);
	assert.deepEqual(previewWords(rule, preview, SERVICE), [
		"You are in family.",
		"Maya and Sam are in family.",
		"Alex is not.",
		"DataConnect can’t tell yet whether Kim is in family.",
	]);
	assert.deepEqual(previewWords({ kind: "anyone" }, preview, SERVICE), ["Everyone who can sign in to Hearth can join."]);
	assert.deepEqual(previewWords({ kind: "invite" }, preview, SERVICE), []);
});

test("the Remove reminder names the existing Allow again action", () => {
	assert.equal(removeKeepsOut(SERVICE), "They can’t join again through Hearth unless you invite them or press Allow again in Who can join.");
	assert.match(removeKeepsOut(SERVICE), new RegExp(WHO_CAN_JOIN.allowAgain, "u"));
});

interface RosterFixtureRequest {
	readonly headers: Record<string, string | undefined>;
	readonly query: { readonly view: "management" };
	readonly reader: PersonRecord;
	readAuthority?: ReadAuthority;
}
class RosterFixtureResponse {
	code = 200;
	body: Record<string, unknown> | null = null;
	end() {}
	json(body: Record<string, unknown>) { this.body = body; return this; }
	send() { return this; }
	sendNotFound() { return this.status(404); }
	setHeader() { return this; }
	status(code: number) { this.code = code; return this; }
}

type RosterFixtureStep = (req: RosterFixtureRequest, res: RosterFixtureResponse, next: () => void) => unknown;

function mountRosterFixture(people: ReturnType<typeof createPeopleStore>, enabled = true) {
	const mounted = new Map<string, readonly [RosterFixtureStep, RosterFixtureStep]>();
	const app: PeopleRouteApp<RosterFixtureRequest, RosterFixtureResponse> = {
		get(route: string, before: RosterFixtureStep, read?: RosterFixtureStep) {
			if (route === "/owner/people" && read) mounted.set(route, [before, read]);
		},
		post() {},
	};
	const unused = (): never => { throw new Error("The roster fixture must not run a sign-in action"); };
	attachPeopleRoutes(app, {
		endLeaverAccess: async () => null,
		people, enabled,
		// In-memory role facts stand in for the already-established reader. No tokens, cookies, sign-in or provider.
		readSession: async ({ reader }) => ({ sub: reader.subjectId, iat: 0, exp: Number.MAX_SAFE_INTEGER }),
		credentialSourceFor: () => "app",
		csrfAuthorized: unused, ensureCsrfToken: unused, findPersonToSignIn: unused, finishSignIn: unused, markKnownBrowser: unused, countWrongRecoveryCode: unused,
		hasOutsideAddress: false, loginRateLimiter: { check: unused, recordSuccess: unused },
		instanceIdentity: unused, passwordMatches: unused, providerName: "", providerSignInLabel: unused,
		// The roster reads whether an install-owner password exists; this fixture has none.
		passwordBackedInstallOwner: () => null,
		requireSignedIn: unused, setSignInHelpDevice: unused, signInNameRequired: unused,
	});
	const route = mounted.get("/owner/people");
	assert.ok(route, "People mounts its authorization middleware and projection");
	const [authorize, read] = route;
	return async (reader: PersonRecord) => {
		const req: RosterFixtureRequest = { headers: { accept: "application/json" }, query: { view: "management" }, reader };
		const res = new RosterFixtureResponse();
		let authorized = false;
		await authorize(req, res, () => { authorized = true; });
		if (authorized) await read(req, res, unused);
		return res;
	};
}

for (const transition of ["service replacement", "service switch-off"] as const) {
	eachBackend(`the mounted People roster keeps rule-join history after ${transition}`, async () => {
		// Only persisted read facts are seeded. This does not run sign-in, provider activation, or any external request.
		const { admin } = await serviceOn();
		const people = createPeopleStore();
		const member = await people.createPerson({ name: "History member", subjectId: "history-member", isAdmin: false,
			signInName: "history-member", verifier: null,
		});
		const at = "2026-12-08T12:00:00.000Z";
		const since = "2026-12-09T12:00:00.000Z";
		const account = "fixture-history-account";
		await setRule({ kind: "groups", groups: ["family"] });
		await sqlAll("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?) RETURNING person_id",
			[ISSUER, account, member.personId, CLIENT]);
		await sqlAll("INSERT INTO people_oidc_rule_joins(person_id, joined_at, groups_json, oidc_subject, revision, service) VALUES (?, ?, ?, ?, ?, ?) RETURNING person_id",
			[member.personId, at, storedGroups(under(list(["family"], "id_token"))), account, REVISION, SERVICE]);
		await sqlAll("INSERT INTO people_oidc_last_groups(person_id, issuer, client_id, oidc_subject, revision, groups_json, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING person_id",
			[member.personId, ISSUER, CLIENT, account, REVISION, storedGroups(under(none("empty"))), since]);

		const roster = mountRosterFixture(people);
		type RosterPageRow = { name: string; joinedThroughService: unknown; noLongerIn: unknown; signInService: string | null };
		const memberRow = async () => {
			const result = await roster(admin);
			assert.equal(result.code, 200);
			const row = (result.body?.people as RosterPageRow[]).find(({ name }) => name === "History member");
			assert.ok(row);
			assert.deepEqual(row.joinedThroughService, { service: SERVICE, at });
			assert.doesNotMatch(JSON.stringify(row), /fixture-history-account|admission-revision/);
			return row;
		};
		assert.deepEqual((await memberRow()).noLongerIn, { groups: ["family"], since });

		if (transition === "service replacement") {
			// The new registration has a different issuer and client. Its predecessor's links no longer exist.
			await sqlAll("DELETE FROM people_oidc_identities WHERE issuer = ? AND client_id = ? RETURNING person_id", [ISSUER, CLIENT]);
			await sqlAll("UPDATE people_oidc_config SET issuer = ?, client_id = ?, revision = ?, label = ? WHERE slot = 'active' RETURNING slot",
				["https://replacement.admission.test", "replacement-client", "replacement-revision", "Lantern"]);
		} else {
			// Only the service is off; the authorized full roster remains enabled.
			await sqlAll("DELETE FROM people_oidc_config WHERE slot = 'active' RETURNING slot", []);
		}
		const afterward = await memberRow();
		assert.equal(afterward.noLongerIn, null);
		assert.equal(afterward.signInService, null);

		const restricted = await mountRosterFixture(people, false)(admin);
		assert.equal(restricted.code, 200);
		assert.doesNotMatch(JSON.stringify(restricted.body), /History member|Hearth/);
		const refused = await roster(member);
		assert.equal(refused.code, 404);
		assert.equal(refused.body, null);
	});
}

// --- Store: one join path, two proofs ----------------------------------------------------------------------------------

/** The service on, with the admin linked. `ready`: the owner has passed the check under People (unset on a fresh install). */
async function serviceOn({ ready = true }: { ready?: boolean } = {}): Promise<{ admin: PersonRecord }> {
	const people = createPeopleStore();
	const admin = await people.adoptInstallOwner(ADMIN);
	if (ready) await markReady();
	await sqlAll(
		"INSERT INTO people_oidc_config(slot, revision, issuer, client_id, label) VALUES ('active', ?, ?, ?, ?) RETURNING slot",
		[REVISION, ISSUER, CLIENT, SERVICE],
	);
	await sqlAll(
		"INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?) RETURNING person_id",
		[ISSUER, "sub-admin", admin.personId, CLIENT],
	);
	return { admin };
}

async function markReady(): Promise<void> {
	await sqlAll("UPDATE people_install_state SET inviting_allowed_at = ? RETURNING singleton", [Math.floor(Date.now() / 1000)]);
}

async function setRule(rule: AdmissionRule): Promise<void> {
	assert.equal(await saveAdmission(ADMIN, { revision: REVISION, rule, groupsClaim: "groups" }), true);
}

function newcomer(subject: string, name: string, groups: ServiceGroups = none("absent"), claim = "groups") {
	return { issuer: ISSUER, subject, revision: REVISION, name, contact: `${subject}@example.test`, groups: under(groups, claim) };
}

async function linkOf(subject: string) {
	const [row] = await sqlAll<{ person_id: string; client_id: string | null }>(
		"SELECT person_id, client_id FROM people_oidc_identities WHERE issuer = ? AND oidc_subject = ?",
		[ISSUER, subject],
	);
	return row ?? null;
}

eachBackend("the join after admission is the invitation's join: one function, called with each proof", async () => {
	await serviceOn();
	await setRule({ kind: "groups", groups: ["family"] });
	const invite = await createPeopleInvite(ADMIN, "Mom");
	assert.ok(invite);

	const byInvite = await joinThroughService({
		proof: { kind: "invite", token: invite.token },
		provider: newcomer("sub-invited", "Maya Rivera", list(["friends"], "id_token")),
	});
	const byRule = await joinThroughService({
		proof: { kind: "rule" },
		provider: newcomer("sub-ruled", "Sam Rivera", list(["family"], "userinfo")),
	});
	assert.equal(byInvite.kind, "joined", "an invitation needs no group");
	assert.equal(byRule.kind, "joined");
	assert.ok(byInvite.kind === "joined" && byRule.kind === "joined");
	for (const [result, subject, name] of [[byInvite, "sub-invited", "Maya Rivera"], [byRule, "sub-ruled", "Sam Rivera"]] as const) {
		assert.equal(result.person.isAdmin, false, "the service never makes anyone an admin");
		assert.equal(result.person.name, name);
		assert.equal(result.person.signInName, null);
		assert.deepEqual(await linkOf(subject), { person_id: result.person.personId, client_id: CLIENT });
	}
	const [stored] = await sqlAll<{ groups_json: string }>("SELECT groups_json FROM people_oidc_last_groups WHERE person_id = ?", [byRule.person.personId]);
	assert.deepEqual(JSON.parse(stored!.groups_json), { claim: "groups", groups: { sent: true, values: ["family"], from: "userinfo", complete: true } });
	const joined = await listJoinedByRule(ADMIN_ROSTER_SCOPE, ACTIVE_ROSTER_SERVICE);
	assert.deepEqual(joined.map((join) => join.name), ["Sam Rivera"], "only the rule's join is recorded as one");

	// The rule proof is checked inside the join: a newcomer it does not admit makes nobody.
	const before = await createPeopleStore().count();
	assert.deepEqual(
		await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-friend", "Alex", list(["friends"], "id_token")) }),
		{ kind: "not_admitted" },
	);
	assert.deepEqual(
		await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-ruled", "Sam again", list(["family"], "id_token")) }),
		{ kind: "not_admitted" },
		"someone already linked is not a newcomer",
	);
	assert.equal(await createPeopleStore().count(), before);
	// A spent invitation cannot be used again by either path.
	assert.deepEqual(
		await joinThroughService({ proof: { kind: "invite", token: invite.token }, provider: newcomer("sub-third", "Third") }),
		{ kind: "invalid" },
	);
});

eachBackend("a newcomer whose email equals an existing person's is still a newcomer (matching is by address and ID only)", async () => {
	await serviceOn();
	await setRule({ kind: "anyone" });
	const first = await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-one", "One") });
	const second = await joinThroughService({
		proof: { kind: "rule" },
		provider: { ...newcomer("sub-two", "Two"), contact: "sub-one@example.test" },
	});
	assert.ok(first.kind === "joined" && second.kind === "joined");
	assert.notEqual(first.person.personId, second.person.personId);
	assert.equal((await linkOf("sub-one"))?.person_id, first.person.personId);
});

// --- Item 13: remove means removed -------------------------------------------------------------------------------------

eachBackend("a removed person is not let back in by the rule, even after their data is gone; Allow again or an invite clears it", async () => {
	await serviceOn();
	await setRule({ kind: "anyone" });
	const joined = await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-maya", "Maya Rivera") });
	assert.ok(joined.kind === "joined");
	assert.equal((await changePersonAccess({ action: "remove", actorSubject: ADMIN, targetPersonId: joined.person.personId })).kind, "changed");

	// While being removed, their link still stands: the service is not a way back.
	assert.deepEqual((await decideServiceArrival({ issuer: ISSUER, subject: "sub-maya" }, REVISION)).decision, { kind: "unavailable" });

	// After the 7 days their data and link are gone. The rule still keeps them out.
	const importBaseDir = await mkdtemp(join(tmpdir(), "pdpp-admission-purge-"));
	try {
		await purgeExpiredPeople({
			deleteConnection: async () => {},
			importBaseDir,
			now: Math.floor(Date.now() / 1000) + PERSON_REMOVAL_RETENTION_SECONDS + 60,
		});
	} finally {
		await rm(importBaseDir, { force: true, recursive: true });
	}
	assert.equal(await linkOf("sub-maya"), null, "the purge took the link");
	assert.deepEqual((await decideServiceArrival({ issuer: ISSUER, subject: "sub-maya" }, REVISION)).decision, {
		kind: "turned_away", reason: "not_let_back",
	});
	assert.deepEqual(await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-maya", "Maya Rivera") }), { kind: "not_admitted" });
	assert.deepEqual((await listNotLetBack(ISSUER)).map(({ subject, name }) => ({ subject, name })), [{ subject: "sub-maya", name: "Maya Rivera" }]);

	// "Allow again" is the admin's; a member cannot.
	assert.equal(await allowAgain("not-a-person", REVISION, "sub-maya"), false);
	assert.equal(await allowAgain(ADMIN, "another-revision", "sub-maya"), false, "a page showing another service allows nobody");
	assert.equal(await allowAgain(ADMIN, REVISION, "sub-maya"), true);
	assert.equal((await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-maya", "Maya Rivera") })).kind, "joined");
});

eachBackend("an invitation accepted through the service clears \"not let back in\"; bringing someone back clears it too", async () => {
	await serviceOn();
	await setRule({ kind: "anyone" });
	const first = await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-pat", "Pat") });
	const second = await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-lee", "Lee") });
	assert.ok(first.kind === "joined" && second.kind === "joined");
	for (const person of [first.person, second.person]) {
		assert.equal((await changePersonAccess({ action: "remove", actorSubject: ADMIN, targetPersonId: person.personId })).kind, "changed");
	}
	assert.equal((await listNotLetBack(ISSUER)).length, 2);
	// Lee is brought back within the 7 days.
	assert.equal((await changePersonAccess({ action: "restore", actorSubject: ADMIN, targetPersonId: second.person.personId })).kind, "changed");
	assert.deepEqual((await listNotLetBack(ISSUER)).map(({ subject }) => subject), ["sub-pat"]);
	// Pat's link goes with a change of client; an invitation brings Pat back and clears the mark.
	await sqlAll("DELETE FROM people_oidc_identities WHERE oidc_subject = ? RETURNING person_id", ["sub-pat"]);
	const invite = await createPeopleInvite(ADMIN, "Pat");
	assert.ok(invite);
	assert.equal((await joinThroughService({ proof: { kind: "invite", token: invite.token }, provider: newcomer("sub-pat", "Pat") })).kind, "joined");
	assert.deepEqual(await listNotLetBack(ISSUER), []);
});

// --- Item 18: turning the rule off, changing the client -----------------------------------------------------------------

eachBackend("turning the rule off changes nothing for people who joined; they count in the guard on changing the client", async () => {
	await serviceOn();
	await setRule({ kind: "anyone" });
	const joined = await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-noor", "Noor") });
	assert.ok(joined.kind === "joined");
	await setRule({ kind: "invite" });
	assert.equal(await findOidcPersonSubject({ issuer: ISSUER, subject: "sub-noor" }, REVISION), joined.person.subjectId,
		"they still sign in through the service");
	assert.deepEqual((await decideServiceArrival({ issuer: ISSUER, subject: "sub-noor" }, REVISION)).decision, { kind: "sign_in" });
	// Joined by the rule, with no password: changing the address or client, or turning the service off, names them.
	assert.deepEqual(await listProviderOnlyNames({ issuer: ISSUER, client_id: CLIENT }, ADMIN), ["Noor"]);
});

eachBackend("a rule saved for one address reads as invite-only once the service's address changes", async () => {
	await serviceOn();
	await setRule({ kind: "anyone" });
	await sqlAll("UPDATE people_oidc_config SET issuer = ? WHERE slot = 'active' RETURNING slot", ["https://elsewhere.admission.test"]);
	const { decision } = await decideServiceArrival({ issuer: "https://elsewhere.admission.test", subject: "sub-new" }, REVISION);
	assert.deepEqual(decision, { kind: "turned_away", reason: "not_invited" });
});

// --- Preview and turned away ---------------------------------------------------------------------------------------------

eachBackend("the preview and a real sign-in give the same answer for the same groups", async () => {
	const { admin } = await serviceOn();
	await setRule({ kind: "anyone" });
	const people = [
		["sub-a", "Ana", list(["family"], "id_token")],
		["sub-b", "Ben", list(["friends"], "userinfo")],
		["sub-c", "Cy", none("empty")],
	] as const;
	const joined = new Map<string, PersonRecord>();
	for (const [subject, name, groups] of people) {
		const result = await joinThroughService({ proof: { kind: "rule" }, provider: newcomer(subject, name, groups) });
		assert.ok(result.kind === "joined", name);
		joined.set(name, result.person);
	}
	await recordLastGroups({ issuer: ISSUER, subject: "sub-admin", groups: under(list(["friends"], "id_token")) }, admin, REVISION);
	const rule = { kind: "groups", groups: ["family"] } as const;
	const preview = previewRule(rule, await previewPeople(REVISION, ADMIN, "groups"));
	assert.deepEqual(preview, { you: "not", joins: ["Ana"], not: ["Ben", "Cy"], unknown: [] });
	// The same groups arriving as newcomers under that rule: what the sign-in decides.
	await setRule(rule);
	for (const [subject, name, groups] of people) {
		const { decision } = await decideServiceArrival({ issuer: ISSUER, subject: `${subject}-new`, groups: under(groups) }, REVISION);
		assert.equal(decision.kind === "join", preview.joins.includes(name), name);
	}
	const departed = async () => (await listJoinedByRule(ADMIN_ROSTER_SCOPE, ACTIVE_ROSTER_SERVICE)).map(({ name, noLongerMatchingSince }) => [name, noLongerMatchingSince !== null]);
	assert.deepEqual(await departed(), [["Ana", false], ["Ben", false], ["Cy", false]],
		"Ben and Cy were never in family: they have not left it");
	// Ana joined in family. A later sign-in in other groups is a known departure; one that sent no usable groups is not.
	const ana = joined.get("Ana");
	assert.ok(ana);
	await recordLastGroups({ issuer: ISSUER, subject: "sub-a", groups: under(list(["friends"], "id_token")) }, ana, REVISION);
	assert.deepEqual(await departed(), [["Ana", true], ["Ben", false], ["Cy", false]], "People says \"No longer in family\" for Ana");
	for (const shape of ["absent", "wrong_type"] as const) {
		await recordLastGroups({ issuer: ISSUER, subject: "sub-a", groups: under(none(shape)) }, ana, REVISION);
		assert.deepEqual(await departed(), [["Ana", false], ["Ben", false], ["Cy", false]], `groups ${shape} are not known`);
	}
	await recordLastGroups({ issuer: ISSUER, subject: "sub-a", groups: under(none("empty")) }, ana, REVISION);
	assert.deepEqual(await departed(), [["Ana", true], ["Ben", false], ["Cy", false]], "an empty list is the service saying none");
});

eachBackend("groups read under another claim name admit nobody: at the sign-in, at the Join, and in the preview", async () => {
	const { admin } = await serviceOn();
	await setRule({ kind: "anyone" });
	const ana = await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-ana", "Ana", list(["family"], "id_token")) });
	assert.equal(ana.kind, "joined");
	await recordLastGroups({ issuer: ISSUER, subject: "sub-admin", groups: under(list(["family"], "id_token")) }, admin, REVISION);
	await setRule({ kind: "groups", groups: ["family"] });
	const family = list(["family"], "id_token");
	const arriving = (subject: string, claim: string) => ({ issuer: ISSUER, subject, groups: under(family, claim) });

	// Under the claim the rule was saved with, "family" admits.
	assert.deepEqual((await decideServiceArrival(arriving("sub-new", "groups"), REVISION)).decision, { kind: "join" });
	// The same values read under another claim name say nothing about membership.
	assert.deepEqual((await decideServiceArrival(arriving("sub-new", "roles"), REVISION)).decision, { kind: "turned_away", reason: "groups_unreadable" });
	assert.deepEqual(await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-new", "New", family, "roles") }), { kind: "not_admitted" });

	// The admin changes the claim name after these groups were read: everything read before admits nobody.
	assert.equal(await saveAdmission(ADMIN, { revision: REVISION, rule: { kind: "groups", groups: ["family"] }, groupsClaim: "roles" }), true);
	assert.deepEqual((await decideServiceArrival(arriving("sub-new", "groups"), REVISION)).decision, { kind: "turned_away", reason: "groups_unreadable" });
	assert.deepEqual(await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-new", "New", family) }), { kind: "not_admitted" });
	assert.deepEqual(previewRule({ kind: "groups", groups: ["family"] }, await previewPeople(REVISION, ADMIN, "roles")), {
		you: "unknown", joins: [], not: [], unknown: ["Ana"],
	});
	assert.equal(await adminSeesGroups(REVISION, ADMIN, "roles"), "unknown");
	assert.deepEqual(await seenGroupNames(REVISION, "roles"), []);
	assert.deepEqual((await listJoinedByRule(ADMIN_ROSTER_SCOPE, ACTIVE_ROSTER_SERVICE)).map(({ name, noLongerMatchingSince }) => [name, noLongerMatchingSince]), [["Ana", null]],
		"groups not known are not \"No longer in\"");
	// Read under the new name, they count again.
	assert.equal((await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-new", "New", family, "roles") })).kind, "joined");
});

eachBackend("groups a test of another client sent say nothing about the active service until that client is turned on", async () => {
	const { admin } = await serviceOn();
	const family = { issuer: ISSUER, subject: "sub-admin", groups: under(list(["family"], "id_token")) };
	// A draft at the same address with another client: the admin tests it, and that service sends groups.
	await sqlAll(
		"INSERT INTO people_oidc_config(slot, revision, issuer, client_id, label) VALUES ('draft', ?, ?, ?, ?) RETURNING slot",
		["draft-revision", ISSUER, "another-client", SERVICE],
	);
	assert.ok(await recordOidcTest({
		revision: "draft-revision", identity: { ...family, name: null, contact: null, email: null },
		personId: admin.personId, sessionHash: "admission-session", testedUntil: Date.now() + 60_000,
	}));
	assert.equal(await adminSeesGroups(REVISION, ADMIN, "groups"), "unknown", "the active client has not shown it sends groups");
	assert.deepEqual(await seenGroupNames(REVISION, "groups"), []);
	assert.equal(previewRule({ kind: "groups", groups: ["family"] }, await previewPeople(REVISION, ADMIN, "groups")).you, "unknown");
	// A sign-in through the active registration itself counts.
	await recordLastGroups(family, admin, REVISION);
	assert.equal(await adminSeesGroups(REVISION, ADMIN, "groups"), "sent");
	assert.deepEqual(await seenGroupNames(REVISION, "groups"), ["family"]);
});

eachBackend("a sign-in keeps its groups only for the person whose link it proved", async () => {
	const { admin } = await serviceOn();
	await setRule({ kind: "anyone" });
	const other = await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-other", "Other") });
	assert.ok(other.kind === "joined");
	const family = { issuer: ISSUER, subject: "sub-admin", groups: under(list(["family"], "id_token")) };
	const kept = async (personId: string) =>
		(await sqlAll<{ groups_json: string }>("SELECT groups_json FROM people_oidc_last_groups WHERE person_id = ?", [personId]))[0]?.groups_json ?? null;
	const before = await kept(other.person.personId);
	// The admin's service identity, written against someone it is not linked to: nothing changes for them.
	await recordLastGroups(family, other.person, REVISION);
	assert.equal(await kept(other.person.personId), before);
	assert.equal(await kept(admin.personId), null);
	await recordLastGroups(family, admin, REVISION);
	assert.equal(await adminSeesGroups(REVISION, ADMIN, "groups"), "sent");
});

eachBackend("\"Turned away recently\" keeps 20 rows and 7 days, one row per person", async () => {
	await serviceOn();
	const rule = { kind: "groups", groups: ["family"] } as const;
	for (let i = 0; i < TURNED_AWAY_ROWS + 5; i += 1) {
		await recordTurnedAway({ issuer: ISSUER, subject: `sub-away-${i}`, name: `Person ${i}` }, "not_in_group", rule);
	}
	await recordTurnedAway({ issuer: ISSUER, subject: "sub-away-24", name: "Person 24 again" }, "no_groups", rule);
	const rows = await listTurnedAway(ISSUER);
	assert.equal(rows.length, TURNED_AWAY_ROWS);
	const again = rows.find((row) => row.name === "Person 24 again");
	assert.deepEqual(again && { name: again.name, reason: again.reason, groups: again.groups }, { name: "Person 24 again", reason: "no_groups", groups: ["family"] });
	assert.equal(rows.filter((row) => row.name?.startsWith("Person 24")).length, 1);
	await sqlAll("UPDATE people_oidc_turned_away SET at = ? RETURNING who", [new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()]);
	assert.deepEqual(await listTurnedAway(ISSUER), []);
});

// --- Over HTTP, with the service played in-process ------------------------------------------------------------------------

interface ServiceAccount {
	readonly sub: string;
	/** Absent: the service sends no name, username or email. */
	readonly name?: string;
	readonly email?: string;
	/** Where the groups claim travels. */
	readonly groups?: { value: unknown; in: "id_token" | "userinfo" };
	/** The service's userinfo answer fails for this sign-in. */
	readonly userinfoFails?: boolean;
}

/** A sign-in service answered in this process. Only requests to its address are answered here. */
function playService() {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwk = { ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: "admission-key", use: "sig" };
	const codes = new Map<string, { account: ServiceAccount; nonce: string }>();
	const tokens = new Map<string, Record<string, unknown>>();
	const scopes: string[] = [];
	const passThrough = globalThis.fetch;
	const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
	mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin !== ISSUER) return passThrough(input, init);
		if (url.pathname === "/.well-known/openid-configuration") {
			return json({
				issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`,
				jwks_uri: `${ISSUER}/jwks`, userinfo_endpoint: `${ISSUER}/userinfo`,
				scopes_supported: ["openid", "profile", "email", "groups"], id_token_signing_alg_values_supported: ["RS256"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		}
		if (url.pathname === "/jwks") return json({ keys: [jwk] });
		if (url.pathname === "/token") {
			const issued = codes.get(new URLSearchParams(String(init?.body)).get("code") ?? "");
			if (!issued) return new Response("{}", { status: 400 });
			const { account, nonce } = issued;
			const accessToken = randomBytes(16).toString("hex");
			if (!account.userinfoFails) {
				tokens.set(accessToken, { sub: account.sub, ...(account.groups?.in === "userinfo" ? { groups: account.groups.value } : {}) });
			}
			const idToken = await new SignJWT({
				nonce, name: account.name, ...(account.email ? { email: account.email, email_verified: true } : {}),
				...(account.groups?.in === "id_token" ? { groups: account.groups.value } : {}),
			}).setProtectedHeader({ alg: "RS256", kid: "admission-key" }).setIssuer(ISSUER).setAudience(CLIENT)
				.setSubject(account.sub).setIssuedAt().setExpirationTime("5m").sign(privateKey);
			return json({ access_token: accessToken, token_type: "Bearer", id_token: idToken });
		}
		if (url.pathname === "/userinfo") {
			const claims = tokens.get((new Headers(init?.headers).get("Authorization") ?? "").replace(/^Bearer /u, ""));
			return claims ? json(claims) : new Response("{}", { status: 401 });
		}
		return new Response("{}", { status: 404 });
	});
	return {
		scopes,
		/** The service's answer to an authorization the server started: the callback address, as `account`. */
		answer(start: Response, account: ServiceAccount): string {
			const authorization = new URL(start.headers.get("Location") ?? "");
			assert.equal(authorization.origin, ISSUER, `the sign-in went to the service (${start.status})`);
			scopes.push(authorization.searchParams.get("scope") ?? "");
			const code = randomBytes(16).toString("hex");
			codes.set(code, { account, nonce: authorization.searchParams.get("nonce") ?? "" });
			const callback = new URL(authorization.searchParams.get("redirect_uri") ?? "");
			callback.searchParams.set("code", code);
			callback.searchParams.set("state", authorization.searchParams.get("state") ?? "");
			return callback.href;
		},
	};
}

async function loopbackPort(): Promise<number> {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	assert.ok(address && typeof address === "object");
	await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
	return address.port;
}

function cookieOf(response: Response, prefix: string): string | undefined {
	return response.headers.getSetCookie().find((item) => item.startsWith(prefix))?.split(";")[0];
}

async function withServer(run: (world: {
	origin: string;
	admin: string;
	service: ReturnType<typeof playService>;
	post(path: string, body: Record<string, unknown>, cookies?: string, accept?: string): Promise<Response>;
	get(path: string, cookies?: string): Promise<Response>;
	/** Sign in through the service in a fresh browser: the callback's answer and that browser's cookie. */
	signInThroughService(account: ServiceAccount, accept?: string): Promise<{ answer: Response; browser: string }>;
}) => Promise<void>, { ready = true }: { ready?: boolean } = {}) {
	await serviceOn({ ready });
	forgetProviderKeys();
	const port = await loopbackPort();
	const origin = `http://127.0.0.1:${port}`;
	const app = buildAsApp({ asPublicUrl: origin, ownerAuthPassword: OWNER_PASSWORD, ownerAuthSubjectId: ADMIN, ...TEST_INTROSPECTION_SERVER_OPTS });
	const service = playService();
	try {
		await app.listen(port, "127.0.0.1");
		const admin = await signInAs(origin, "", OWNER_PASSWORD);
		const get = (path: string, cookies = "") => fetch(new URL(path, origin), { headers: { Accept: "application/json", Cookie: cookies }, redirect: "manual" });
		const post = (path: string, body: Record<string, unknown>, cookies = "", accept = "application/json") =>
			fetch(new URL(path, origin), {
				method: "POST", body: JSON.stringify(body), redirect: "manual",
				headers: { Accept: accept, "Content-Type": "application/json", Cookie: cookies },
			});
		async function signInThroughService(account: ServiceAccount, accept = "application/json") {
			const start = await post("/owner/provider/login", { return_to: "/" });
			const browser = cookieOf(start, "pdpp_people_oidc=");
			assert.ok(browser, `the sign-in started (${start.status})`);
			const answer = await fetch(service.answer(start, account), { headers: { Accept: accept, Cookie: browser }, redirect: "manual" });
			return { answer, browser };
		}
		await run({ origin, admin, service, get, post, signInThroughService });
	} finally {
		mock.restoreAll();
		await app.fastify.close();
	}
}

const MAYA: ServiceAccount = { sub: "sub-maya", name: "Maya Rivera", email: "maya@example.test", groups: { value: ["family"], in: "id_token" } };

eachBackend("the join step is bound to the browser that started the sign-in, and the Join button sends no identity", async () => {
	await withServer(async ({ post, signInThroughService, service }) => {
		await setRule({ kind: "anyone" });
		const people = createPeopleStore();
		const before = await people.count();

		const first = await signInThroughService(MAYA);
		assert.equal(first.answer.status, 200, await first.answer.clone().text());
		const { join: handle } = await first.answer.json() as { join: string };
		assert.ok(handle, "the newcomer is asked to join, not given an account silently");
		assert.equal(await people.count(), before, "nothing is made before Join");
		assert.ok(service.scopes.every((scope) => scope.split(" ").includes("groups")), "groups are asked for: the service lists the scope");

		// Another browser holding the handle, or none, gets nowhere.
		const other = await signInThroughService({ sub: "sub-other", name: "Other" });
		assert.equal((await post("/owner/provider/join", { join: handle }, other.browser)).status, 400);
		assert.equal((await post("/owner/provider/join", { join: handle }, "")).status, 400);
		assert.equal(await people.count(), before);

		// Identity fields sent with Join are ignored: who joins is what the service signed.
		const joined = await post("/owner/provider/join", {
			join: handle, issuer: ISSUER, subject: "sub-mallory", oidc_subject: "sub-mallory", name: "Mallory", email: "mallory@example.test",
		}, first.browser);
		assert.equal(joined.status, 303, await joined.clone().text());
		assert.ok(cookieOf(joined, "pdpp_owner_session="), "Join signs the newcomer in");
		assert.equal((await post("/owner/provider/join", { join: handle }, first.browser)).status, 400, "a handle is spent on first use");
		assert.equal(await people.count(), before + 1);
		assert.equal(await linkOf("sub-mallory"), null);
		const link = await linkOf("sub-maya");
		assert.ok(link);
		const [person] = await sqlAll<{ name: string; is_admin: number | boolean }>("SELECT name, is_admin FROM people WHERE person_id = ?", [link.person_id]);
		assert.equal(person?.name, "Maya Rivera");
		assert.equal(Number(person?.is_admin), 0);
	});
});

eachBackend("the join page says who is joining and offers the password way and another account", async () => {
	await withServer(async ({ signInThroughService }) => {
		await setRule({ kind: "groups", groups: ["family"] });
		const { answer } = await signInThroughService(MAYA, "text/html");
		const html = await answer.text();
		assert.equal(answer.status, 200, html);
		assert.match(html, /Join DataConnect as Maya Rivera\?/u);
		assert.match(html, /You’re signed in to Hearth as maya@example\.test\./u);
		assert.match(html, /Already have a DataConnect here\? <a href="\/owner\/login\?return_to=%2F">Sign in with your password<\/a>, then add Hearth in Settings\./u);
		assert.match(html, /Use a different account/u);
		const joinForm = /<form[^>]*action="\/owner\/provider\/join"[^>]*>([\s\S]*?)<\/form>/u.exec(html)?.[1] ?? "";
		const fields = [...joinForm.matchAll(/name="([^"]+)"/gu)].map((match) => match[1]).sort();
		assert.deepEqual(fields, ["_csrf", "join"], "the Join form carries no identity");
	});
});

eachBackend("groups sent only in userinfo admit; someone not in the group sees today's page and is noted as turned away", async () => {
	await withServer(async ({ signInThroughService }) => {
		await setRule({ kind: "groups", groups: ["family"] });
		const viaUserinfo = await signInThroughService({ sub: "sub-sam", name: "Sam", groups: { value: "family", in: "userinfo" } });
		assert.equal(viaUserinfo.answer.status, 200);
		assert.ok(((await viaUserinfo.answer.json()) as { join?: string }).join);

		const outsider = await signInThroughService({ sub: "sub-alex", name: "Alex", groups: { value: ["friends"], in: "id_token" } }, "text/html");
		assert.equal(outsider.answer.status, 403);
		assert.match(await outsider.answer.text(), /You don’t have a DataConnect here yet\./u);
		const silent = await signInThroughService({ sub: "sub-lee", name: "Lee" }, "text/html");
		assert.equal(silent.answer.status, 403);
		assert.deepEqual((await listTurnedAway(ISSUER)).map(({ name, reason }) => [name, reason]), [["Lee", "no_groups"], ["Alex", "not_in_group"]]);
		assert.equal(await linkOf("sub-alex"), null, "nothing but the turned-away row is kept about them");
	});
});

eachBackend("a person who joined by the rule sees nothing of anyone else", async () => {
	await withServer(async ({ admin, get, post, signInThroughService }) => {
		await setRule({ kind: "anyone" });
		const { answer, browser } = await signInThroughService(MAYA);
		const { join: handle } = await answer.json() as { join: string };
		const joined = await post("/owner/provider/join", { join: handle }, browser);
		const maya = cookieOf(joined, "pdpp_owner_session=");
		assert.ok(maya);
		for (const path of ["/owner/people", "/owner/provider/config", "/owner/provider/admission"]) {
			assert.equal((await get(path, maya)).status, 404, `${path} is the admin's`);
		}
		assert.equal((await post("/owner/provider/admission", { revision: REVISION, rule: "anyone", confirmAnyone: true }, maya)).status, 404);
		const theirs = await (await get("/owner/sessions", maya)).text();
		const adminSessions = await (await get("/owner/sessions", admin)).json() as { data?: Array<{ id?: string }> };
		for (const session of adminSessions.data ?? []) {
			if (session.id) assert.equal(theirs.includes(session.id), false, "the admin's sessions are not in the joiner's list");
		}
		assert.equal(theirs.includes(ADMIN), false);
	});
});

eachBackend("the admin saves a rule through the page's routes; anyone needs the second press; groups need groups seen", async () => {
	await withServer(async ({ admin, get, post }) => {
		assert.equal((await post("/owner/provider/admission", { revision: REVISION, rule: "anyone" }, admin)).status, 409);
		assert.equal((await post("/owner/provider/admission", { revision: REVISION, rule: "groups", groups: ["family"] }, admin)).status, 409,
			"the admin's own sign-in has not shown that the service sends groups");
		const state = await (await get("/owner/provider/admission", admin)).json() as { groupsSent: string; rule: AdmissionRule };
		assert.equal(state.groupsSent, "unknown");
		assert.deepEqual(state.rule, { kind: "invite" });
		assert.equal((await post("/owner/provider/admission", { revision: REVISION, rule: "anyone", confirmAnyone: true }, admin)).status, 204);
		assert.deepEqual((await (await get("/owner/provider/admission", admin)).json() as { rule: AdmissionRule }).rule, { kind: "anyone" });
		assert.equal((await post("/owner/provider/admission", { revision: "old", rule: "invite" }, admin)).status, 409);
	});
});

eachBackend("a claim name changed between the sign-in and the Join: the groups read under the old name do not admit", async () => {
	await withServer(async ({ post, signInThroughService }) => {
		await setRule({ kind: "groups", groups: ["family"] });
		const { answer, browser } = await signInThroughService(MAYA);
		const { join: handle } = await answer.json() as { join?: string };
		assert.ok(handle, "family admits under the saved claim name");
		assert.equal(await saveAdmission(ADMIN, { revision: REVISION, rule: { kind: "groups", groups: ["family"] }, groupsClaim: "roles" }), true);
		const joined = await post("/owner/provider/join", { join: handle }, browser);
		assert.equal(joined.status, 403);
		assert.equal(await linkOf(MAYA.sub), null, "nobody was made");
	});
});

eachBackend("on a fresh install the rule waits for the owner's check under People: no Join is offered, and saving says why", async () => {
	await withServer(async ({ admin, get, post, signInThroughService }) => {
		const state = await (await get("/owner/provider/admission", admin)).json() as { joiningReady: boolean };
		assert.equal(state.joiningReady, false);
		const refused = await post("/owner/provider/admission", { revision: REVISION, rule: "anyone", confirmAnyone: true }, admin);
		assert.equal(refused.status, 409);
		assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "joining_not_ready");
		assert.equal((await post("/owner/provider/admission", { revision: REVISION, rule: "invite" }, admin)).status, 204);

		// Even a rule already stored lets nobody in before the check: the sign-in gets today's page, not a Join.
		await setRule({ kind: "anyone" });
		const early = await signInThroughService(MAYA, "text/html");
		assert.equal(early.answer.status, 403);
		assert.doesNotMatch(await early.answer.text(), /Join DataConnect/u);
		assert.deepEqual((await listTurnedAway(ISSUER)).map(({ name, reason }) => [name, reason]), [["Maya Rivera", "not_invited"]]);

		await markReady();
		assert.equal(((await (await get("/owner/provider/admission", admin)).json()) as { joiningReady: boolean }).joiningReady, true);
		const { answer, browser } = await signInThroughService(MAYA);
		const { join: handle } = await answer.json() as { join?: string };
		assert.ok(handle, "after the check the rule admits");
		assert.equal((await post("/owner/provider/join", { join: handle }, browser)).status, 303);
	}, { ready: false });
});

eachBackend("Allow again from a page that showed another service allows nobody", async () => {
	await withServer(async ({ admin, post }) => {
		await sqlAll(
			"INSERT INTO people_oidc_not_let_back(issuer, oidc_subject, name, removed_at) VALUES (?, ?, ?, ?) RETURNING issuer",
			[ISSUER, "sub-gone", "Gone", new Date().toISOString()],
		);
		assert.equal((await post("/owner/provider/admission/allow-again", { id: "sub-gone", revision: "old-revision" }, admin)).status, 409);
		assert.equal((await listNotLetBack(ISSUER)).length, 1);
		assert.equal((await post("/owner/provider/admission/allow-again", { id: "sub-gone", revision: REVISION }, admin)).status, 204);
		assert.equal((await listNotLetBack(ISSUER)).length, 0);
	});
});

eachBackend("\"Turned away recently\" shows only the active service's sign-ins", async () => {
	await serviceOn();
	await recordTurnedAway({ issuer: "https://old-service.admission.test", subject: "sub-old", name: "Old" }, "not_invited", { kind: "invite" });
	await recordTurnedAway({ issuer: ISSUER, subject: "sub-now", name: "Now" }, "not_invited", { kind: "invite" });
	assert.deepEqual((await listTurnedAway(ISSUER)).map(({ name }) => name), ["Now"]);
});

eachBackend("someone the rule lets in with no name from the service is \"New person\" in People, not \"Account\"", async () => {
	await withServer(async ({ admin, get, post, signInThroughService }) => {
		await setRule({ kind: "anyone" });
		const { answer, browser } = await signInThroughService({ sub: "sub-quiet" });
		const { join: handle } = await answer.json() as { join?: string };
		assert.ok(handle);
		assert.equal((await post("/owner/provider/join", { join: handle }, browser)).status, 303);
		const roster = await (await get("/owner/people?view=management", admin)).json() as {
			people: Array<{ name: string; joinedThroughService: string | null }>;
		};
		const joined = roster.people.filter((person) => person.joinedThroughService !== null);
		assert.deepEqual(joined.map(({ name }) => name), ["New person"]);
	});
});

eachBackend("a test of a draft keeps its groups apart; they count only for the account it links, once turned on", async () => {
	await withServer(async ({ admin, get, post, service }) => {
		const owner = await createPeopleStore().findBySubject(ADMIN);
		assert.ok(owner);
		const groupsSent = async () => ((await (await get("/owner/provider/admission", admin)).json()) as { groupsSent: string }).groupsSent;
		// The admin's own sign-in through the active service showed no groups.
		await recordLastGroups({ issuer: ISSUER, subject: "sub-admin", groups: under(none("absent")) }, owner, REVISION);
		assert.equal(await groupsSent(), "not_sent");

		// The same registration saved again as a draft, and tested with another account that is in a group.
		const saved = await post("/owner/provider/config", { issuer: ISSUER, clientId: CLIENT, clientSecret: "", label: SERVICE }, admin);
		assert.equal(saved.status, 201, await saved.clone().text());
		const { revision: savedRevision } = await saved.json() as { revision: string };
		const start = await post("/owner/provider/test", { revision: savedRevision, currentPassword: OWNER_PASSWORD }, admin);
		const browser = cookieOf(start, "pdpp_people_oidc=");
		assert.ok(browser, `the test started (${start.status})`);
		const elsewhere: ServiceAccount = { sub: "sub-elsewhere", name: "Admin", groups: { value: ["family"], in: "id_token" } };
		const tested = await fetch(service.answer(start, elsewhere), {
			headers: { Accept: "application/json", Cookie: `${admin}; ${browser}` }, redirect: "manual",
		});
		assert.equal(tested.status, 200, await tested.clone().text());
		// Each test gives the draft a new revision; Enable names the tested one.
		const { revision } = await tested.json() as { revision: string };
		assert.equal(await groupsSent(), "not_sent", "a draft's test is not the admin's sign-in through the active service");
		assert.deepEqual(await seenGroupNames(REVISION, "groups"), []);

		// Turned on, the tested account is the admin's link: what its test sent is theirs now.
		const enabled = await post("/owner/provider/enable", { revision }, admin);
		assert.equal(enabled.status, 204, await enabled.text());
		assert.equal(await groupsSent(), "sent");
		assert.deepEqual(await seenGroupNames(revision, "groups"), ["family"]);
	});
});

eachBackend("a sign-in whose groups could not be read keeps what was known, and lets no newcomer in by a group", async () => {
	await withServer(async ({ admin, get, post, signInThroughService }) => {
		const rule = { kind: "groups", groups: ["family"] } as const;
		await setRule(rule);
		const sam: ServiceAccount = { sub: "sub-sam", name: "Sam", groups: { value: ["family"], in: "userinfo" } };
		const { answer, browser } = await signInThroughService(sam);
		const { join: handle } = await answer.json() as { join?: string };
		assert.ok(handle);
		assert.equal((await post("/owner/provider/join", { join: handle }, browser)).status, 303);

		// Sam signs in again, and this time the service's userinfo answer fails.
		assert.equal((await signInThroughService({ ...sam, userinfoFails: true })).answer.status, 303);
		assert.deepEqual(previewRule(rule, await previewPeople(REVISION, ADMIN, "groups")).joins, ["Sam"], "Sam's groups are still family");
		const roster = await (await get("/owner/people?view=management", admin)).json() as {
			people: Array<{ name: string; noLongerIn: unknown }>;
		};
		assert.deepEqual(roster.people.filter((person) => person.name === "Sam").map((person) => person.noLongerIn), [null]);

		// A newcomer whose userinfo answer fails is not let in by the group: their groups are not known.
		const lee = await signInThroughService({ sub: "sub-lee", name: "Lee", groups: { value: ["family"], in: "userinfo" }, userinfoFails: true });
		assert.equal(lee.answer.status, 403);
	});
});

eachBackend("a group list cut short, or with a name too long to read, says nothing about leaving a group and admits nobody it does not show in one", async () => {
	await serviceOn();
	await setRule({ kind: "anyone" });
	const ana = await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-a", "Ana", list(["family"], "id_token")) });
	assert.ok(ana.kind === "joined");
	const rule = { kind: "groups", groups: ["family"] } as const;
	await setRule(rule);
	const others = Array.from({ length: MAX_SENT_GROUPS }, (_, index) => `team-${index}`);
	const sent = (value: unknown) => readServiceGroups("groups", { groups: value }, undefined);
	const departed = async () => (await listJoinedByRule(ADMIN_ROSTER_SCOPE, ACTIVE_ROSTER_SERVICE)).map(({ name, noLongerMatchingSince }) => [name, noLongerMatchingSince !== null]);
	const partial: Record<string, unknown> = {
		"family past the most groups kept": [...others, "family"],
		"another group and a name too long to read": ["friends", "x".repeat(MAX_GROUP_NAME_LENGTH + 1)],
	};
	for (const [shape, value] of Object.entries(partial)) {
		await recordLastGroups({ issuer: ISSUER, subject: "sub-a", groups: under(sent(value)) }, ana.person, REVISION);
		assert.deepEqual(await departed(), [["Ana", false]], `${shape}: not "No longer in family"`);
		assert.deepEqual(previewRule(rule, await previewPeople(REVISION, ADMIN, "groups")).unknown, ["Ana"], `${shape}: the preview does not know`);
		// A newcomer with the same list is still turned away, but not as "not in family".
		const { decision } = await decideServiceArrival({ issuer: ISSUER, subject: "sub-new", groups: under(sent(value)) }, REVISION);
		assert.equal(decision.kind, "turned_away", shape);
		assert.notEqual(decision.kind === "turned_away" ? decision.reason : null, "not_in_group", shape);
		assert.deepEqual(await joinThroughService({ proof: { kind: "rule" }, provider: newcomer("sub-new", "New", sent(value)) }), { kind: "not_admitted" });
	}
	// The same service sending a whole list without family: that is known.
	await recordLastGroups({ issuer: ISSUER, subject: "sub-a", groups: under(sent(others.slice(0, 3))) }, ana.person, REVISION);
	assert.deepEqual(await departed(), [["Ana", true]]);
	// And a list with family, even cut short, shows them in it.
	assert.deepEqual((await decideServiceArrival({ issuer: ISSUER, subject: "sub-new", groups: under(sent(["family", ...others])) }, REVISION)).decision, { kind: "join" });
});

eachBackend("an account switched in while its groups are not known starts with them not known: the old account's stay behind", async () => {
	await withServer(async ({ admin, get, post, service }) => {
		const owner = await createPeopleStore().findBySubject(ADMIN);
		assert.ok(owner);
		const groupsSent = async () => ((await (await get("/owner/provider/admission", admin)).json()) as { groupsSent: string }).groupsSent;
		await recordLastGroups({ issuer: ISSUER, subject: "sub-admin", groups: under(list(["family"], "id_token")) }, owner, REVISION);
		assert.equal(await groupsSent(), "sent");

		// The same registration saved again and tested with another account, whose groups could not be read.
		const saved = await post("/owner/provider/config", { issuer: ISSUER, clientId: CLIENT, clientSecret: "", label: SERVICE }, admin);
		assert.equal(saved.status, 201, await saved.clone().text());
		const start = await post("/owner/provider/test", { revision: (await saved.json() as { revision: string }).revision, currentPassword: OWNER_PASSWORD }, admin);
		const browser = cookieOf(start, "pdpp_people_oidc=");
		assert.ok(browser, `the test started (${start.status})`);
		const elsewhere: ServiceAccount = { sub: "sub-elsewhere", name: "Admin", groups: { value: ["friends"], in: "userinfo" }, userinfoFails: true };
		const tested = await fetch(service.answer(start, elsewhere), {
			headers: { Accept: "application/json", Cookie: `${admin}; ${browser}` }, redirect: "manual",
		});
		assert.equal(tested.status, 200, await tested.clone().text());
		const { revision } = await tested.json() as { revision: string };
		const enabled = await post("/owner/provider/enable", { revision }, admin);
		assert.equal(enabled.status, 204, await enabled.text());

		// The admin's link is now the other account: what the old one sent is not what this one is in.
		assert.equal(await groupsSent(), "unknown");
		assert.deepEqual(await seenGroupNames(revision, "groups"), []);
	});
});

eachBackend("a list cut short without the group is not known at the real sign-in and in the preview; with the group it admits in both", async () => {
	await withServer(async ({ admin, post, signInThroughService }) => {
		await setRule({ kind: "anyone" });
		const ana: ServiceAccount = { sub: "sub-ana", name: "Ana", groups: { value: MANY_GROUPS.slice(0, 3), in: "id_token" } };
		const first = await signInThroughService(ana);
		const { join: handle } = await first.answer.json() as { join?: string };
		assert.ok(handle);
		assert.equal((await post("/owner/provider/join", { join: handle }, first.browser)).status, 303);
		await setRule({ kind: "groups", groups: ["family"] });
		const preview = async () => (await (await post("/owner/provider/admission/preview", { rule: "groups", groups: ["family"] }, admin)).json()) as {
			preview: { joins: string[]; not: string[]; unknown: string[] };
		};

		// Ana signs in again with family past the most names kept: the list is cut short and family is not in what was kept.
		assert.equal((await signInThroughService({ ...ana, groups: { value: MANY_GROUPS, in: "id_token" } })).answer.status, 303);
		assert.deepEqual((await preview()).preview.unknown, ["Ana"]);
		const newcomer = await signInThroughService({ sub: "sub-new", name: "New", groups: { value: MANY_GROUPS, in: "id_token" } }, "text/html");
		assert.equal(newcomer.answer.status, 403);
		assert.deepEqual((await listTurnedAway(ISSUER)).map(({ name, reason }) => [name, reason]), [["New", "groups_unreadable"]]);

		// With family among the names kept, the same cut-short list admits, and the preview says so.
		const kept = ["family", ...MANY_GROUPS];
		assert.equal((await signInThroughService({ ...ana, groups: { value: kept, in: "id_token" } })).answer.status, 303);
		assert.deepEqual((await preview()).preview.joins, ["Ana"]);
		const another = await signInThroughService({ sub: "sub-other", name: "Other", groups: { value: kept, in: "id_token" } });
		assert.equal(another.answer.status, 200);
		assert.ok(((await another.answer.json()) as { join?: string }).join);
	});
});

eachBackend("after the service is replaced, someone who joined keeps the service they joined through, never the new one", async () => {
	await withServer(async ({ admin, get, post, service, signInThroughService }) => {
		await setRule({ kind: "anyone" });
		const { answer, browser } = await signInThroughService(MAYA);
		const { join: handle } = await answer.json() as { join?: string };
		assert.ok(handle);
		assert.equal((await post("/owner/provider/join", { join: handle }, browser)).status, 303);

		// The admin saves the service again under another name, tests it with their own account, and turns it on.
		const saved = await post("/owner/provider/config", { issuer: ISSUER, clientId: CLIENT, clientSecret: "", label: "Lantern" }, admin);
		assert.equal(saved.status, 201, await saved.clone().text());
		const start = await post("/owner/provider/test", { revision: (await saved.json() as { revision: string }).revision, currentPassword: OWNER_PASSWORD }, admin);
		const testBrowser = cookieOf(start, "pdpp_people_oidc=");
		assert.ok(testBrowser, `the test started (${start.status})`);
		const tested = await fetch(service.answer(start, { sub: "sub-admin", name: "Admin" }), {
			headers: { Accept: "application/json", Cookie: `${admin}; ${testBrowser}` }, redirect: "manual",
		});
		assert.equal(tested.status, 200, await tested.clone().text());
		const enabled = await post("/owner/provider/enable", { revision: (await tested.json() as { revision: string }).revision }, admin);
		assert.equal(enabled.status, 204, await enabled.text());

		const roster = await (await get("/owner/people?view=management", admin)).json() as {
			people: Array<{ name: string; signInService: string | null; joinedThroughService: unknown }>;
		};
		const maya = roster.people.find((person) => person.name === "Maya Rivera");
		assert.ok(maya);
		assert.equal(maya.signInService, "Lantern", "Maya signs in through the service as it is named now");
		assert.equal((maya.joinedThroughService as { service?: unknown } | null)?.service, SERVICE, "she joined through Hearth");
	});
});
