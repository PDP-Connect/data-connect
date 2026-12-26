// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Replays every authorization-server and resource-server route with a person's owner-kind bearer, the token a
 * command-line sign-in issues, against the other person's things.
 *
 * people-access-replay.test.ts sends each route as person B with a console session, or the app, collector or
 * console-bearer credential the route's request names. It never sends B's command-line bearer, which every member
 * holds. This file does, in its own world (a destructive probe such as a grant revoke cannot disturb the existing
 * sweep). The requests, the leak markers, the before and after row hashes and the unknown-id twin are the generic
 * replay's own; only the credential differs (`driveRoutes` with `ownerBearer`).
 *
 * A route that takes only a console session cookie answers a bearer 401: the right refusal. A finding is an answer
 * that exposes or changes A's data. Findings are listed in fixtures/people/owner-bearer-replay-red.json and this test
 * asserts the observed findings equal that list: a new leak fails, and a route that stops leaking fails until its
 * row is deleted, so the list can only shrink. The list is not a claim that the routes are safe; each row is a
 * route to fix.
 *
 * Runs on whichever database the world picks. When PEOPLE_BEARER_REPLAY_OUT names a file, the outcome of every
 * driven route is written there.
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, test } from "node:test";

import { loadManifest, type Entry } from "./helpers/people/access-manifest.ts";
import { type Observation, type Targets, driveRoutes } from "./helpers/people/generic-replay.ts";
import { actAs, credentialActor } from "./helpers/people/actors.ts";
import {
	type BearerOutcome,
	type ExpectedFinding,
	FINDING_KINDS,
	classifyBearerAnswer,
	findingKind,
} from "./helpers/people/owner-bearer-replay.ts";
import { redDrift } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, type PersonId, startPeopleWorld } from "./helpers/people/world.ts";

const manifest = loadManifest();
const serverKeys = Object.keys(manifest.entries)
	.filter((key) => /^(AS|RS) /.test(key))
	.sort();
const red = JSON.parse(
	readFileSync(new URL("./fixtures/people/owner-bearer-replay-red.json", import.meta.url), "utf8"),
) as Record<string, ExpectedFinding>;

/**
 * Routes that answered without a refusal and without a finding, but whose answer the replay could not fully judge. They
 * are named, so a route that moves out of "refused" or "answered only the caller's own" into one of these (or out of
 * one) fails until a person reads it. Each has the reason it stays here.
 */
const UNJUDGED: Record<"empty" | "inconclusive" | "partial", Record<string, string>> = {
	empty: {},
	inconclusive: {
		"AS POST /agent-connect": "answers 400 before it reads any person; the replay's own judge reads it as refused (the answer for A's URI equals the unknown one), but the bearer classifier takes only 401, 403 and 404 as a refusal",
	},
	partial: {
		"RS GET /v1/connectors": "answers 200 with the caller's own connectors; the replay compares only the answer paths it pins, not the whole body",
	},
};

/**
 * Routes this pass does not send, each with the reason. A public route reads no credential, so a bearer decides
 * nothing there; the access replay already sends it with no credential at all. A `cannot_drive` route cannot be
 * sent to any person's credential by this world (a protocol artifact, a live run, a missing service): its code and
 * its entry in the access manifest say why.
 */
const READS_NO_BEARER: Record<string, string> = {
	"AS POST /_ref/device-exporters/enroll":
		"the route reads no bearer: the code is the whole credential and attaches the computer to the person who made it, whoever sends it; the access replay proves that a different signed-in person is refused",
	"RS POST /_ref/source-webhooks/:sourceId":
		"the route reads no bearer: the signature over the body is the whole credential, and the answer names only the event that the signed body carries",
};

function skipReason(key: string, entry: Entry): string | null {
	if (READS_NO_BEARER[key]) return `no bearer: ${READS_NO_BEARER[key]}`;
	if (entry.result === "cannot_drive") return `cannot_drive ${entry.code}: ${entry.reason}`;
	if (entry.class === "public") return "public: the route reads no credential, so a bearer decides nothing";
	return null;
}

const skipped = new Map<string, string>();
const drivenKeys: string[] = [];
for (const key of serverKeys) {
	const entry = manifest.entries[key] as Entry;
	const reason = skipReason(key, entry);
	if (reason === null) drivenKeys.push(key);
	else skipped.set(key, reason);
}

let world: PeopleWorld;
let observations: Map<string, Observation>;
let targets: Targets | undefined;
/** The bearer authenticates as its own person: the person's connection list names their own connection (the answer is read, not assumed). */
const readsOwnConnections = async (person: PersonId) => {
	const answer = await actAs(world, credentialActor(person, world.people[person].subject, "owner_token")).rs("/v1/owner/connections");
	return answer.status === 200 && answer.text.includes(world.people[person].connectionId);
};
let controlBefore: Record<PersonId, boolean>;
let controlAfter: Record<PersonId, boolean>;

before(async () => {
	world = await startPeopleWorld({ isolateSummaryEvidenceForReplay: true });
	// Without this the 401s below could be a token the server never accepted, and every refusal would be vacuous.
	controlBefore = { A: await readsOwnConnections("A"), B: await readsOwnConnections("B") };
	const entryOf = (key: string) => manifest.entries[key] as Entry;
	observations = await driveRoutes(world, drivenKeys, {
		admin: new Set(drivenKeys.filter((key) => entryOf(key).class === "admin")),
		onSeeded: (seeded) => {
			targets = seeded;
		},
		ownerBearer: true,
		public: new Set(),
	});
	controlAfter = { A: await readsOwnConnections("A"), B: await readsOwnConnections("B") };
});

after(async () => {
	await world?.close();
});

function outcomes(): Map<string, BearerOutcome> {
	const out = new Map<string, BearerOutcome>();
	for (const key of drivenKeys) {
		const seen = observations.get(key);
		out.set(
			key,
			seen
				? classifyBearerAnswer((manifest.entries[key] as Entry).class, key, seen)
				: { detail: "the replay produced no result", outcome: "inconclusive" },
		);
	}
	return out;
}

test("the bearers sent are real: each person's own bearer still lists their own connection before and after the pass", () => {
	assert.deepEqual(controlBefore, { A: true, B: true }, "a person's owner bearer must list their own connection");
	assert.deepEqual(
		controlAfter,
		{ A: true, B: true },
		"a probe ended a person's own bearer, so later refusals would not show whose data the route protects",
	);
	assert.ok(targets, "the world was seeded");
});

test("every server route is either sent with the owner bearer or skipped with a named reason", () => {
	assert.deepEqual([...drivenKeys, ...skipped.keys()].sort(), serverKeys);
	for (const [key, reason] of skipped) assert.ok(reason.trim().length > 20, `${key}: a skip must say why`);
	assert.ok(drivenKeys.length > 100, "the pass sends too few routes");
});

test("the owner bearer exposes or changes another person's data in exactly the routes of the red list", (t) => {
	const results = outcomes();
	const found = new Map<string, { detail: string; kind: string }>();
	const tally: Record<string, number> = { empty: 0, finding: 0, inconclusive: 0, partial: 0, refused: 0, scoped: 0 };
	const unjudged: Record<"empty" | "inconclusive" | "partial", string[]> = { empty: [], inconclusive: [], partial: [] };
	for (const [key, result] of results) {
		tally[result.outcome] = (tally[result.outcome] ?? 0) + 1;
		if (result.outcome === "finding") found.set(key, { detail: result.detail, kind: result.kind });
		else if (result.outcome === "empty" || result.outcome === "inconclusive" || result.outcome === "partial")
			unjudged[result.outcome].push(key);
	}
	for (const outcome of ["empty", "inconclusive", "partial"] as const)
		assert.deepEqual(
			unjudged[outcome].sort(),
			Object.keys(UNJUDGED[outcome]).sort(),
			`routes whose answer was ${outcome} must be exactly the named ones in UNJUDGED (a route moved in or out of refused/scoped)`,
		);
	t.diagnostic(
		`owner bearer: ${drivenKeys.length} sent, ${skipped.size} skipped; ${tally.refused} refused, ${tally.scoped} answered only the caller's own, ${tally.empty} empty answers, ${tally.partial} partly judged, ${tally.finding} findings, ${tally.inconclusive} inconclusive`,
	);
	for (const [reason, count] of Object.entries(
		[...skipped.values()].reduce<Record<string, number>>((all, text) => {
			const label = text.split(":")[0] as string;
			all[label] = (all[label] ?? 0) + 1;
			return all;
		}, {}),
	))
		t.diagnostic(`skipped (${count}): ${reason}`);
	if (process.env.PEOPLE_BEARER_REPLAY_OUT)
		writeFileSync(
			process.env.PEOPLE_BEARER_REPLAY_OUT,
			`${JSON.stringify(
				{
					outcomes: Object.fromEntries(results),
					skipped: Object.fromEntries(skipped),
					tally,
				},
				null,
				"\t",
			)}\n`,
		);
	const drift = redDrift(Object.keys(red).sort(), [...found.keys()].sort());
	assert.deepEqual(
		drift,
		{ newRed: [], noLongerRed: [] },
		`new findings need a row in owner-bearer-replay-red.json (or a fix); a route that stopped leaking needs its row deleted. Observed: ${JSON.stringify(Object.fromEntries(found), null, 1)}`,
	);
	for (const [key, row] of Object.entries(red))
		assert.equal(found.get(key)?.kind, row.kind, `${key}: the observed kind changed (${found.get(key)?.detail})`);
});

test("the red list is well formed: real driven routes, a kind, one sentence of evidence, sorted", () => {
	const keys = Object.keys(red);
	assert.deepEqual(keys, [...keys].sort(), "keep the rows sorted by route key");
	for (const [key, row] of Object.entries(red)) {
		assert.ok(drivenKeys.includes(key), `${key}: not a route this pass sends`);
		assert.ok(FINDING_KINDS.includes(row.kind), `${key}: kind must be one of ${FINDING_KINDS.join(", ")}`);
		assert.ok(row.evidence.trim().length > 30 && !row.evidence.includes("\n"), `${key}: evidence is one sentence naming the request and what leaked or changed`);
		assert.ok(row.evidence.includes(key.split(" ")[2] as string) || /\//.test(row.evidence), `${key}: evidence must name the request`);
		assert.deepEqual(Object.keys(row).sort(), ["evidence", "kind"], `${key}: only kind and evidence`);
	}
});

test("another person's owner bearer cannot revoke a person's grant", () => {
	const key = "AS POST /grants/:grantId/revoke";
	assert.equal(red[key], undefined, "the grant revoke was fixed; its row must stay deleted");
	assert.equal(outcomes().get(key)?.outcome, "refused", "B's owner bearer must be refused on A's grant, with A's grant untouched");
});

test("the classifier: a 401 is a refusal, a changed row is a write, a marker is content, a different answer is existence", () => {
	const base: Observation = { anonLeaked: [], changedA: false, leaked: [], ownSaw: ["x"], ownSawB: [], status: 401 };
	const classify = (seen: Partial<Observation>, key = "AS GET /x") => classifyBearerAnswer("person", key, { ...base, ...seen });
	assert.deepEqual(classify({}), { outcome: "refused", status: 401 });
	assert.deepEqual(classify({ status: 404 }), { outcome: "refused", status: 404 });
	assert.deepEqual(classify({ differsFromUnknown: true, status: 404, unknownStatus: 404 }), {
		detail: "the answer for A's id (404) differs from the answer for an id that names nothing (404)",
		kind: "existence",
		outcome: "finding",
	});
	assert.equal(
		(classify({ changedRows: ["grants"], status: 200 }, "AS POST /x") as { kind?: string }).kind,
		"write",
	);
	assert.equal((classify({ leaked: ["private to a"], status: 200 }) as { kind?: string }).kind, "content");
	assert.equal((classify({ ownSawB: ["private to b"], status: 200 }) as { kind?: string }).kind, "content");
	assert.equal(classify({ ownSaw: [], status: 200 }).outcome, "empty");
	assert.equal(classify({ status: 200 }).outcome, "scoped");
	assert.equal(classify({ status: 400 }).outcome, "inconclusive");
	// A leg that did not run is never a refusal, whatever the status.
	assert.equal(classify({ unobservedLegs: ["unknown"] }).outcome, "inconclusive");
	assert.equal(classify({ observed: false, status: "error" }).outcome, "inconclusive");
	// A member who is not refused on an admin route did what the admin does.
	assert.equal(classifyBearerAnswer("admin", "AS GET /y", { ...base, ownSaw: [], status: 200 }).outcome, "finding");
	assert.equal(findingKind({ ...base, changedA: true }, { detail: "x", kind: "leak" }), "write");
});

test("the red-list ratchet rejects a new row and a stale row", () => {
	assert.deepEqual(redDrift(["old"], ["new"]), { newRed: ["new"], noLongerRed: ["old"] });
	assert.deepEqual(redDrift(["same"], ["same"]), { newRed: [], noLongerRed: [] });
});
