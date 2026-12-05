// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Replays every route in the access manifest against the two-person world and
 * checks that the manifest says what happened.
 *
 * - `person` route: B calls it against A's things. The answer must be a refusal
 *   or hold only B's rows, and A's own reads must not change.
 * - `admin` route: member B is refused, and admin A never sees B's content.
 * - `public` route: B and a caller with no credential see none of A's things.
 * - Console pages, handlers and actions cannot be sent a request here. Their
 *   import graph says whether they reach the owner bearer, and that bearer is
 *   driven as A and then as B: one shared sign-in proof, with A's own read as its
 *   positive control. An entry that reaches only the bearer is covered by that proof
 *   (`sign_in_proof`, never counted as a driven page); one that also reads through
 *   another server path is not exercised (`cannot_drive`).
 *
 * A route that leaks is `known_red` and stays red until a slice fixes it; a
 * route that stops leaking fails here until its entry is flipped. A route the
 * replay cannot send is `cannot_drive` with a code and a reason.
 *
 * Passing this file does not mean the routes are safe. A `cannot_drive` entry gets one
 * bounded probe (a leak fails the test, a GET that now answers makes the entry stale),
 * but it stays open work unless the probe drives it, and `known_red` entries are
 * expected to leak. The report names them and `openWork` says whether anything remains.
 *
 * Runs on whichever database the world picks (SQLite, or PostgreSQL when
 * PDPP_TEST_POSTGRES_URL is set). When PEOPLE_REPLAY_OUT names a file, the
 * judged result of every driven route is written there, so a run on each
 * database can be compared.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

import { createConnectorInstallService, createFileConnectorInstallStore } from "../server/connector-install/index.ts";
import { loadManifest, type Entry } from "./helpers/people/access-manifest.ts";
import {
	classifySeamRead,
	consoleEntryProblem,
	consoleReach,
	driveConsoleSeam,
	judgeSeam,
	readAsSeam,
	type Reach,
	type SeamObservation,
} from "./helpers/people/console-reach.ts";
import {
	CANNOT_DRIVE_CODES,
	CONTRACT_HEADERS,
	COUNT_ORACLE,
	type Judgement,
	type Observation,
	type RouteClass,
	answerText,
	cannotDriveProblem,
	driveRoutes,
	judge,
	observationAfterFailure,
	openWork,
} from "./helpers/people/generic-replay.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

const manifest = loadManifest();
const isServerKey = (key: string) => /^(AS|RS) /.test(key);

let world: PeopleWorld;
let observations: Map<string, Observation>;
let seam: SeamObservation;
let installDir = "";

before(async () => {
	// The install service is the real one with an empty, offline catalog: the default one fetches
	// the registry, so the catalog route would answer 200 with a network and 503 without, and the
	// replay would judge the same route differently on a machine that has none.
	installDir = mkdtempSync(join(tmpdir(), "people-replay-install-"));
	world = await startPeopleWorld({
		connectorInstallService: createConnectorInstallService({
			catalogLoader: async () => [],
			dataDir: installDir,
			installArtifact: () => {
				throw new Error("the replay installs nothing");
			},
			registerManifest: () => Promise.resolve(),
			store: createFileConnectorInstallStore(installDir),
		}),
	});
	// First: the route replay ends sessions (logout, revoke-all), and the seam needs both people signed in.
	seam = await driveConsoleSeam(world);
	// Every server route, the cannot_drive ones too: each gets one bounded probe, so a route that
	// now answers cannot hide a leak behind its entry.
	const driven = Object.keys(manifest.entries).filter(isServerKey);
	const classOf = (key: string): RouteClass => (manifest.entries[key] as Entry).class;
	observations = await driveRoutes(world, driven, {
		admin: new Set(driven.filter((key) => classOf(key) === "admin")),
		public: new Set(driven.filter((key) => classOf(key) === "public")),
	});
});

after(async () => {
	await world?.close();
	if (installDir) rmSync(installDir, { force: true, recursive: true });
});

function describeProblem(key: string, entry: Entry, judged: Judgement): string | null {
	switch (judged.kind) {
		case "undriven":
			return `${key}: the replay request proved nothing (${judged.detail}); fix the request, or make the entry cannot_drive with a code`;
		case "leak":
			return entry.result === "known_red"
				? null
				: `${key}: ${judged.detail}, but the entry says ${entry.result}; if this is new it needs a slice: mark it known_red`;
		case "refused":
			if (entry.result !== "refused")
				return entry.result === "known_red"
					? `${key}: now refused (${judged.status}), no longer leaks; a slice fixed it: flip the entry to refused`
					: `${key}: refused ${judged.status}, but the entry says ${entry.result}`;
			if (entry.status !== judged.status)
				return `${key}: refused with ${judged.status}, the entry says ${entry.status}`;
			if ((entry.existence === "discloses") !== judged.existence)
				return `${key}: B's answer for A's id ${judged.existence ? "differs from" : "now matches"} its answer for an id that names nothing; entry says existence ${entry.existence ?? "not disclosed"}`;
			return null;
		case "green":
			return entry.result === "green_guard"
				? null
				: entry.result === "known_red"
					? `${key}: now green (${judged.detail}); a slice fixed it: flip the entry to green_guard`
					: `${key}: green (${judged.detail}), but the entry says ${entry.result}`;
		case "public_clean":
			return entry.result === "not_applicable" && entry.class === "public"
				? null
				: `${key}: public and clean, but the entry says ${entry.result} for class ${entry.class}`;
	}
}

test("every driven route behaves as its manifest entry says", (t) => {
	const problems: string[] = [];
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (!isServerKey(key) || entry.result === "cannot_drive") continue;
		const seen = observations.get(key);
		if (!seen) {
			problems.push(`${key}: replay produced no result`);
			continue;
		}
		const judged = judge(entry.class, key, seen);
		out[key] = { class: entry.class, judged };
		const problem = describeProblem(key, entry, judged);
		if (problem) problems.push(problem);
	}
	const open = openWork(manifest.entries);
	t.diagnostic(open.summary);
	if (process.env.PEOPLE_REPLAY_OUT)
		writeFileSync(
			process.env.PEOPLE_REPLAY_OUT,
			`${JSON.stringify({ ...out, _open: open }, null, "\t")}\n`,
		);
	assert.deepEqual(problems, []);
});

test("a cannot_drive entry is probed once: a leak is always a problem, and a route that now answers makes the entry stale", () => {
	const problems: string[] = [];
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (!isServerKey(key) || entry.result !== "cannot_drive") continue;
		const seen = observations.get(key);
		if (!seen) continue;
		const problem = cannotDriveProblem(key, entry.code, judge(entry.class, key, seen));
		if (problem) problems.push(problem);
	}
	assert.deepEqual(problems, []);
});

test("a cannot_drive probe: undriven stays open, a leak or a driven answer does not stay hidden", () => {
	const code = "needs_live_interaction";
	const got = (key: string, judged: Judgement) => cannotDriveProblem(key, code, judged);
	assert.equal(got("AS POST /x", { kind: "undriven", detail: "400" }), null);
	assert.match(got("AS POST /x", { kind: "leak", detail: "B read A's" }) ?? "", /leak/);
	assert.match(got("AS GET /x", { kind: "green", detail: "own rows" }) ?? "", /stale/);
	// A write that answers cleanly says nothing of whether A's things can be addressed with it.
	assert.equal(got("RS DELETE /mcp", { kind: "green", detail: "B answered 200" }), null);
	assert.equal(got("AS POST /setup", { kind: "public_clean" }), null);
	assert.match(got("AS GET /x", { kind: "public_clean" }) ?? "", /stale/);
	assert.match(got("AS GET /x", { existence: false, kind: "refused", status: 403 }) ?? "", /stale/);
	// A refused write says nothing about whether the route can now be driven: it stays open.
	assert.equal(got("AS POST /x", { existence: false, kind: "refused", status: 403 }), null);
	assert.equal(got("AS DELETE /x", { existence: false, kind: "refused", status: 404 }), null);
});

test("a route the replay does not drive says why, with a code from the list", () => {
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (entry.result !== "cannot_drive") continue;
		assert.ok(
			entry.code in CANNOT_DRIVE_CODES,
			`${key}: unknown cannot_drive code ${entry.code}`,
		);
		assert.ok(
			entry.reason.startsWith(CANNOT_DRIVE_CODES[entry.code]),
			`${key}: reason must start with the text of ${entry.code}`,
		);
	}
});

test("the console entries: the sign-in proof covers those that read only through the owner bearer", () => {
	const reach = consoleReach();
	const verdict = judgeSeam(seam);
	const problems: string[] = [];
	const counts: Record<string, number> = {};
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (!key.startsWith("console ")) continue;
		const found = reach.get(key);
		if (!found) {
			problems.push(`${key}: the import graph has no entry for it`);
			continue;
		}
		counts[entry.result] = (counts[entry.result] ?? 0) + 1;
		const problem = consoleEntryProblem(key, entry, found, verdict);
		if (problem) problems.push(problem);
	}
	assert.deepEqual(problems, []);
	assert.notEqual(verdict.kind, "undriven", `the sign-in proof proved nothing: ${verdict.detail}`);
});

function observation(over: Partial<Observation>): Observation {
	return {
		anonLeaked: [],
		anonStatus: 200,
		changedA: false,
		leaked: [],
		ownSaw: ["a"],
		ownSawB: [],
		ownStatus: 200,
		status: 200,
		...over,
	};
}

/** The same observation with one field never recorded, as when the request was never sent. */
function without(seen: Observation, field: keyof Observation): Observation {
	const copy: Partial<Observation> = { ...seen };
	delete copy[field];
	return copy as Observation;
}

test("the judge: what counts as a leak, a refusal and a green", () => {
	const key = "AS GET /example";
	assert.equal(judge("person", key, observation({ leaked: ["a"] })).kind, "leak");
	assert.equal(judge("person", key, observation({ changedA: true })).kind, "leak");
	assert.equal(judge("person", key, observation({ ownSawB: ["b"] })).kind, "leak");
	assert.equal(judge("person", key, observation({ status: 404 })).kind, "refused");
	assert.equal(judge("person", key, observation({ status: 403 })).kind, "refused");
	assert.equal(judge("person", key, observation({ bodyDiffers: true })).kind, "green");
	// B holds nothing of A's, but A's own control holds nothing either: it proves nothing.
	assert.equal(judge("person", key, observation({ ownSaw: [] })).kind, "undriven");
	// A 400 for a bad body and a 5xx are not answers about authorization.
	assert.equal(judge("person", key, observation({ status: 400 })).kind, "undriven");
	assert.equal(judge("person", key, observation({ status: 500 })).kind, "undriven");
	// A refusal that tells B the id exists is flagged.
	const existence = judge("person", key, observation({ differsFromUnknown: true, status: 404 }));
	assert.deepEqual(existence, { existence: true, kind: "refused", status: 404 });
	// B accepted A's id where an id that names nothing is refused.
	assert.equal(
		judge("person", "AS POST /example", observation({ status: 200, unknownStatus: 404 })).kind,
		"leak",
	);
	// Admin routes: a member must be refused.
	assert.equal(judge("admin", key, observation({ status: 200 })).kind, "leak");
	assert.equal(judge("admin", key, observation({ status: 403 })).kind, "refused");
	assert.equal(judge("admin", key, observation({ status: 403, ownSawB: ["b"] })).kind, "leak");
	// Public routes: nobody sees A's things.
	assert.equal(judge("public", key, observation({ anonLeaked: ["a"] })).kind, "leak");
	assert.equal(judge("public", key, observation({})).kind, "public_clean");
});

test("the replay reads contract headers for a person's names, never cookies or credentials", () => {
	const marker = "inert-marker-9f3c";
	const inHeader = (name: string) => {
		const headers = new Headers();
		headers.set(name, `value-with-${marker}`);
		return answerText({ headers, text: "{}" });
	};
	for (const name of CONTRACT_HEADERS)
		assert.ok(inHeader(name).includes(marker), `${name}: a name in it is found`);
	for (const name of ["set-cookie", "cookie", "authorization", "x-pdpp-csrf", "request-id"])
		assert.ok(!inHeader(name).includes(marker), `${name}: never read`);
	assert.equal(answerText({ headers: new Headers(), text: "body" }), "body", "no contract header: the body alone");
	assert.ok(
		answerText({ headers: new Headers({ Location: `/moved?note=${encodeURIComponent("private to a")}` }), text: "" }).includes("private to a"),
		"a name percent-encoded in a redirect is found",
	);
	const redirect = new Headers({ Location: `/owner/people/${marker}` });
	assert.equal(
		judge("person", "AS GET /example", {
			anonLeaked: [],
			changedA: false,
			leaked: [marker].filter((needle) => answerText({ headers: redirect, text: "" }).includes(needle)),
			ownSaw: ["a"],
			ownSawB: [],
			ownStatus: 200,
			status: 302,
		}).kind,
		"leak",
		"B's redirect naming A's thing is a leak",
	);
});

test("the judge reads the body and A's state before the status, for every class", () => {
	const key = "AS GET /example";
	// A refusal status does not clear a body that carries A's name.
	for (const status of [401, 403, 404]) {
		assert.equal(judge("admin", key, observation({ leaked: ["a"], status })).kind, "leak", `admin ${status}`);
		assert.equal(judge("person", key, observation({ leaked: ["a"], status })).kind, "leak", `person ${status}`);
		assert.equal(judge("public", key, observation({ leaked: ["a"], status })).kind, "leak", `public ${status}`);
	}
	// Nor does it clear a change to A's state.
	for (const cls of ["admin", "person"] as const)
		for (const status of [403, 404])
			assert.equal(
				judge(cls, "AS POST /example", observation({ changedA: true, status })).kind,
				"leak",
				`${cls} ${status} changed A`,
			);
	// A refusal that holds nothing of A's and changes nothing is still a refusal.
	assert.equal(judge("admin", key, observation({ status: 403 })).kind, "refused");
	assert.equal(judge("person", key, observation({ status: 404 })).kind, "refused");
});

test("the judge never calls an answer green when A's own control saw none of A's data", () => {
	const key = "AS GET /example";
	// An empty 200 and a different 200, both with a control that saw nothing of A's.
	assert.deepEqual(
		judge("person", key, observation({ bodyEmpty: true, ownSaw: [] })),
		{
			detail: "A's own answer holds none of A's names, so B's holding none proves nothing",
			kind: "undriven",
		},
	);
	assert.equal(judge("person", key, observation({ bodyDiffers: true, ownSaw: [] })).kind, "undriven");
	// With a control that saw A's data, the same answers are green.
	assert.equal(judge("person", key, observation({ bodyEmpty: true })).kind, "green");
});

test("a count route is green only when each person's decoded count is the one the seed gives them", () => {
	for (const [key, oracle] of COUNT_ORACLE) {
		assert.notEqual(oracle.A, oracle.B, `${key}: the seed gives the two people different amounts`);
		const seen = (over: Partial<Observation>): Observation =>
			observation({ bodyDiffers: true, countA: oracle.A, countB: oracle.B, ownSaw: [], ...over });
		assert.equal(judge("person", key, seen({})).kind, "green", `${key}: both counts are the seed's`);
		// B's count is A's: B reads A's scope, whatever else differs in the text.
		assert.equal(judge("person", key, seen({ countB: oracle.A })).kind, "leak", `${key}: B holds A's amount`);
		// Unrelated metadata differs, the counts are equal or missing: never a pass.
		assert.equal(judge("person", key, seen({ countA: oracle.B, countB: oracle.B })).kind, "undriven", `${key}: A's control is not A's amount`);
		assert.equal(judge("person", key, without(without(seen({}), "countA"), "countB")).kind, "undriven", `${key}: no count at all`);
		assert.equal(judge("person", key, without(seen({}), "countB")).kind, "undriven", `${key}: B's count is missing`);
		assert.equal(judge("person", key, seen({ countB: oracle.B + 100 })).kind, "undriven", `${key}: B's count is nobody's`);
		assert.equal(judge("person", key, seen({ bodyDiffers: false })).kind, "green", `${key}: the text is not the proof, the counts are`);
		// A's names in the control do not stand in for the count.
		assert.equal(judge("person", key, without(seen({ ownSaw: ["a"] }), "countA")).kind, "undriven", `${key}: the names are not the count`);
		// A refusal needs A's own count to have matched the seed.
		assert.equal(judge("person", key, observation({ countA: oracle.A, ownSaw: [], status: 404 })).kind, "refused", `${key}: refused with A's count seen`);
		assert.equal(judge("person", key, observation({ ownSaw: ["a"], status: 404 })).kind, "undriven", `${key}: refused, A's count never seen`);
		assert.equal(judge("person", key, observation({ countA: oracle.B, ownSaw: [], status: 404 })).kind, "undriven", `${key}: refused, A's count is not A's`);
	}
});

test("a count is decoded from the body the route sends, and from nothing else", () => {
	const decode = (key: string, body: unknown) => (COUNT_ORACLE.get(key) as { decode(body: unknown): number | undefined }).decode(body);
	assert.equal(decode("AS GET /_ref/dataset/summary", { record_count: 3 }), 3);
	assert.equal(decode("AS GET /_ref/dataset/summary", { record_count: "3" }), undefined);
	assert.equal(decode("AS GET /_ref/dataset/summary", null), undefined);
	assert.equal(decode("AS GET /_ref/dataset/summary/streams", { streams: [{ record_count: 1 }, { record_count: 2 }] }), 3);
	assert.equal(decode("AS GET /_ref/dataset/summary/streams", { streams: [{ record_count: 1 }, {}] }), undefined);
	assert.equal(decode("AS GET /_ref/dataset/top", { rows: [{ record_count: 3, scope: "connection" }, { record_count: 9, scope: "stream" }] }), 3);
	assert.equal(decode("AS GET /_ref/dataset/size", { rows: [{ record_count: 2 }] }), 2);
	assert.equal(decode("AS GET /_ref/grant-packages/count", { count: 2 }), 2);
	assert.equal(decode("AS GET /_ref/explore/records/buckets", { buckets: [{ count: 7 }], extent: { count: 2 } }), 2);
	assert.equal(decode("AS GET /_ref/explore/records/buckets", { buckets: [{ count: 7 }] }), undefined);
});

test("a state that could not be read after a call is undriven unless a leak was seen on its own", () => {
	for (const cls of ["person", "admin"] as const) {
		const unread = observationAfterFailure({ status: 404 }, "unknown");
		assert.equal(unread.stateUnknown, true);
		assert.equal(judge(cls, "AS POST /example", unread).kind, "undriven", `${cls}: a refusal with A's state unread`);
		assert.equal(judge(cls, "AS POST /example", observationAfterFailure({ status: 200 }, "unknown")).kind, "undriven", `${cls}: an answer with A's state unread`);
		assert.equal(judge(cls, "AS POST /example", observationAfterFailure({ changedA: true, status: 404 }, "unknown")).kind, "leak", `${cls}: a change seen before the failure`);
		assert.equal(judge(cls, "AS POST /example", observationAfterFailure({ leaked: ["a"], status: 404 }, "unknown")).kind, "leak", `${cls}: A's name in the answer`);
	}
	assert.equal(judge("public", "AS POST /example", observationAfterFailure({ anonStatus: 200, status: 200 }, "unknown")).kind, "undriven");
	// The state was read and holds: a refusal stands.
	assert.equal(observationAfterFailure({ status: 404 }, false).stateUnknown, undefined);
});

test("a replay with anything undriven or known to leak is not reported complete", () => {
	assert.equal(openWork({ a: { result: "refused" }, b: { result: "green_guard" } }).complete, true);
	const withUndriven = openWork({ a: { result: "refused" }, b: { result: "cannot_drive" } });
	assert.equal(withUndriven.complete, false);
	assert.match(withUndriven.summary, /NOT COMPLETE.*1 cannot_drive/);
	const withRed = openWork({ a: { result: "known_red" } });
	assert.equal(withRed.complete, false);
	assert.match(withRed.summary, /1 known_red/);
	// The checked-in manifest still holds both kinds.
	assert.equal(openWork(manifest.entries).complete, false);
});


test("a public route that changes A's things is a leak, whatever it answers", () => {
	const key = "AS POST /example";
	for (const status of [200, 204, 302, 401, 403, 404])
		assert.equal(judge("public", key, observation({ changedA: true, status })).kind, "leak", `public ${status} changed A`);
	assert.equal(judge("public", key, observation({ status: 200 })).kind, "public_clean");
});

test("a public answer that is no authorization answer proves nothing", () => {
	const key = "AS GET /example";
	for (const status of [400, 405, 409, 422, 429, 500, 502, 503])
		assert.equal(judge("public", key, observation({ status })).kind, "undriven", `B ${status}`);
	for (const anonStatus of [400, 500, 503])
		assert.equal(judge("public", key, observation({ anonStatus })).kind, "undriven", `anon ${anonStatus}`);
	// No answer from the caller with no credential: the route was never asked as them.
	assert.equal(judge("public", key, without(observation({}), "anonStatus")).kind, "undriven", "missing anonymous answer");
	// An answer, a redirect and a refusal each say what the server meant.
	for (const status of [200, 204, 302, 401, 403, 404])
		assert.equal(judge("public", key, observation({ anonStatus: status, status })).kind, "public_clean", `public ${status}`);
	// What the body holds is still read first.
	assert.equal(judge("public", key, observation({ leaked: ["a"], status: 500 })).kind, "leak");
});

test("an admin GET whose own control fails or is missing is undriven, not refused", () => {
	const key = "AS GET /example";
	for (const ownStatus of [400, 401, 404, 500])
		assert.equal(judge("admin", key, observation({ ownStatus, status: 403 })).kind, "undriven", `control ${ownStatus}`);
	assert.equal(judge("admin", key, observation({ ownStatus: 200, status: 403 })).kind, "refused");
	// No control answer at all is no positive control: the refusal proves nothing.
	assert.equal(judge("admin", key, without(observation({ status: 403 }), "ownStatus")).kind, "undriven", "missing control");
	// A member that is answered with a success is a leak whatever the control did: the handler ran for B.
	for (const ownStatus of [200, 409])
		assert.equal(judge("admin", key, observation({ ownStatus, status: 200 })).kind, "leak", `member 200, control ${ownStatus}`);
	// A write has no control GET: the refusal stands.
	assert.equal(judge("admin", "AS POST /example", observation({ status: 403 })).kind, "refused");
	// The same for a person route: a failed or missing control is never a refusal or a green.
	for (const status of [200, 403, 404])
		assert.equal(judge("person", key, observation({ ownStatus: 404, status })).kind, "undriven", `person ${status}`);
	assert.equal(judge("person", key, without(observation({ status: 404 }), "ownStatus")).kind, "undriven", "person, missing control");
});

test("an admin request that gets no authorization answer is undriven, never a leak", () => {
	for (const key of ["AS GET /example", "AS POST /example"])
		for (const status of [400, 405, 409, 422, 429, 500, 502, 503, "error" as const])
			assert.equal(judge("admin", key, observation({ ownStatus: 200, status })).kind, "undriven", `${key} ${status}`);
	// A redirect says nothing about whether the member was refused or served.
	assert.equal(judge("admin", "AS GET /example", observation({ ownStatus: 200, status: 302 })).kind, "undriven");
	// What the member's answer holds, and what it changed, still win over any status.
	for (const status of [400, 409, 500, 503]) {
		assert.equal(judge("admin", "AS GET /example", observation({ leaked: ["a"], status })).kind, "leak", `data ${status}`);
		assert.equal(judge("admin", "AS POST /example", observation({ changedA: true, status })).kind, "leak", `state ${status}`);
		assert.equal(judge("admin", "AS GET /example", observation({ ownSawB: ["b"], status })).kind, "leak", `own ${status}`);
	}
	assert.equal(judge("admin", "AS POST /example", observation({ status: 204 })).kind, "leak", "a write served to a member");
});

test("a GET is refused or green only when A's own answer on this route held A's marker", () => {
	const key = "AS GET /example";
	for (const cls of ["person", "admin"] as const)
		for (const status of [401, 403, 404]) {
			if (cls === "person" && status === 401) continue;
			assert.equal(judge(cls, key, observation({ ownSaw: [], status })).kind, "undriven", `${cls} ${status}: an empty control proves no refusal`);
			assert.equal(judge(cls, key, observation({ ownSaw: ["a"], status })).kind, "refused", `${cls} ${status}: the control saw A's marker`);
		}
	// A person route that refuses B for a missing record, with an empty control, is just as undriven.
	assert.equal(
		judge("person", key, observation({ errorCode: "not_found", ownSaw: [], status: 400 })).kind,
		"undriven",
	);
	assert.equal(
		judge("person", key, observation({ errorCode: "not_found", ownSaw: [], status: 410 })).kind,
		"undriven",
	);
	// The only exception is a route with a declared count oracle, and its witness is A's decoded count, not a marker.
	const counted = [...COUNT_ORACLE.keys()][0] as string;
	const countedA = (COUNT_ORACLE.get(counted) as { A: number }).A;
	assert.equal(judge("person", counted, observation({ ownSaw: [], status: 403 })).kind, "undriven");
	assert.equal(judge("person", counted, observation({ ownSaw: [], status: 403, countA: countedA })).kind, "refused");
	assert.equal(judge("admin", counted, observation({ ownSaw: [], status: 403, countA: countedA })).kind, "refused");
	// A write has no own control to read; its proof is A's state and the unknown-id comparison.
	assert.equal(judge("person", "AS POST /example", observation({ ownSaw: [], status: 404 })).kind, "refused");
	assert.equal(judge("admin", "AS POST /example", observation({ ownSaw: [], status: 403 })).kind, "refused");
});

test("an error or a timeout does not hide a leak or a change to A's state that was seen on its own", () => {
	for (const cls of ["person", "admin", "public"] as const) {
		const key = "AS GET /example";
		assert.equal(judge(cls, key, observation({ leaked: ["a"], status: "error" })).kind, "leak", `${cls}: a name in the body`);
		assert.equal(judge(cls, "AS POST /example", observation({ changedA: true, status: "error" })).kind, "leak", `${cls}: a change to A's state`);
	}
	assert.equal(judge("person", "AS GET /example", observation({ ownSawB: ["b"], status: "error" })).kind, "leak");
	assert.equal(judge("admin", "AS GET /example", observation({ ownSawB: ["b"], status: "error" })).kind, "leak");
	assert.equal(judge("public", "AS GET /example", observation({ anonLeaked: ["a"], status: "error" })).kind, "leak");
	// Nothing seen: still undriven, for every class.
	for (const cls of ["person", "admin", "public"] as const)
		assert.equal(judge(cls, "AS GET /example", observation({ status: "error" })).kind, "undriven", `${cls}: nothing seen`);
	// The probe for a cannot_drive entry calls the same judge, so it reports the leak as a problem.
	assert.match(
		cannotDriveProblem("AS POST /x", "needs_live_interaction", judge("person", "AS POST /x", observation({ changedA: true, status: "error" }))) ?? "",
		/leak/,
	);
});

test("a failure part way through a route keeps what was already seen of it", () => {
	const kept = observationAfterFailure({ leaked: ["a"], ownSaw: ["a"], status: 200 }, false);
	assert.deepEqual([kept.leaked, kept.ownSaw, kept.status], [["a"], ["a"], 200]);
	assert.equal(judge("person", "AS GET /example", kept).kind, "leak", "B's answer held A's name and a later call failed");
	const changed = observationAfterFailure({}, true);
	assert.equal(changed.status, "error", "B's own call never answered");
	assert.equal(changed.changedA, true);
	assert.equal(judge("person", "AS POST /example", changed).kind, "leak", "B's call timed out after it changed A's things");
	assert.equal(judge("person", "AS POST /example", observationAfterFailure({}, false)).kind, "undriven");
	// A change seen before the failure is never lost to the snapshot taken after it.
	assert.equal(observationAfterFailure({ changedA: true, status: 200 }, false).changedA, true);
});

test("a marker in any answer is a read, whatever the status or the shape of the body", () => {
	for (const status of [400, 401, 403, 404, 409, 500, 503])
		assert.equal(
			classifySeamRead(status, '{"error":{"code":"forbidden","detail":"private to a"}}', "private to a"),
			"marker_in_error",
			`${status}: a refusal-shaped answer that holds A's marker is not a refusal`,
		);
	assert.equal(classifySeamRead(200, "private to a", "private to a"), "read");
	assert.equal(classifySeamRead(403, '{"error":"forbidden"}', "private to a"), "kept_out");
	assert.equal(classifySeamRead(500, "boom", "private to a"), "unavailable");
	const seen = (over: Partial<SeamObservation>): SeamObservation => ({
		aReadsA: "read",
		bHoldsAsBearer: false,
		bReadsA: "kept_out",
		bReadsB: "read",
		...over,
	});
	assert.equal(judgeSeam(seen({ bReadsA: "marker_in_error" })).kind, "leak", "B was handed A's marker in an error");
	assert.equal(judgeSeam(seen({ aReadsA: "marker_in_error", bReadsA: "marker_in_error" })).kind, "leak", "an observed marker wins even when the control is broken");
	for (const bad of ["aReadsA", "bReadsB"] as const)
		assert.equal(judgeSeam(seen({ [bad]: "marker_in_error" })).kind, "undriven", `${bad}: a control that only read the marker in an error is not a read`);
});

test("a read through a bearer is classified by what it shows, and an outage is not a refusal", () => {
	assert.equal(classifySeamRead(200, "... private to a ...", "private to a"), "read");
	assert.equal(classifySeamRead(200, "{\"data\":[]}", "private to a"), "kept_out");
	for (const status of [401, 403, 404]) assert.equal(classifySeamRead(status, "", "private to a"), "kept_out", `${status}`);
	for (const status of [400, 409, 429, 500, 502, 503, "error" as const])
		assert.equal(classifySeamRead(status, "", "private to a"), "unavailable", `${status}`);
});

test("the sign-in proof reads the first answer, redirect included, and never follows it", async () => {
	const marker = "private to a";
	const server = createServer((request, response) => {
		switch (request.url) {
			case "/marker-in-location":
				response.writeHead(302, { Location: `/moved?note=${encodeURIComponent(marker)}` }).end();
				return;
			case "/marker-in-redirect-body":
				response.writeHead(302, { Location: "/moved" }).end(marker);
				return;
			case "/redirect-with-nothing":
				response.writeHead(302, { Location: "/moved" }).end();
				return;
			case "/moved":
				// What a followed redirect would read: an ordinary answer with no marker.
				response.writeHead(200, { "Content-Type": "application/json" }).end('{"data":[]}');
				return;
			default:
				response.writeHead(404).end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const { port } = server.address() as { port: number };
		const read = (path: string) => readAsSeam(`http://127.0.0.1:${port}${path}`, "bearer", marker);
		assert.equal(await read("/marker-in-location"), "marker_in_error", "a marker only in Location is a marker out");
		assert.equal(await read("/marker-in-redirect-body"), "marker_in_error", "a marker only in the redirect's body is a marker out");
		assert.equal(await read("/redirect-with-nothing"), "unavailable", "a redirect with no marker is no answer, not a refusal");
		assert.equal(await read("/moved"), "kept_out", "a plain answer with none of the marker kept the reader out");
		assert.equal(judgeSeam({ aReadsA: "read", bHoldsAsBearer: false, bReadsA: await read("/marker-in-location"), bReadsB: "read" }).kind, "leak");
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("the sign-in proof: A's bearer must read A's records before B's failing to is a result", () => {
	const seen = (over: Partial<SeamObservation>): SeamObservation => ({
		aReadsA: "read",
		bHoldsAsBearer: false,
		bReadsA: "kept_out",
		bReadsB: "read",
		...over,
	});
	// B's bearer reads A's records: a leak, whatever the token text.
	assert.equal(judgeSeam(seen({ bReadsA: "read" })).kind, "leak");
	assert.equal(judgeSeam(seen({ bHoldsAsBearer: true, bReadsA: "read" })).kind, "leak");
	// An observed read wins even when the control failed.
	assert.equal(judgeSeam(seen({ aReadsA: "unavailable", bReadsA: "read" })).kind, "leak");
	// Both controls read their own records and B is kept out: clean.
	assert.equal(judgeSeam(seen({})).kind, "clean");
	assert.equal(judgeSeam(seen({ bHoldsAsBearer: true })).kind, "clean", "the same token text that reads none of A's is no leak");
	// A's own bearer does not read A's marker: B being kept out proves nothing.
	for (const aReadsA of ["kept_out", "unavailable"] as const)
		assert.equal(judgeSeam(seen({ aReadsA })).kind, "undriven", `control ${aReadsA}`);
	// B's request was not answered: an outage, not a refusal.
	assert.equal(judgeSeam(seen({ bReadsA: "unavailable" })).kind, "undriven");
	// B's bearer reads nobody's records: the probe itself is broken.
	for (const bReadsB of ["kept_out", "unavailable"] as const)
		assert.equal(judgeSeam(seen({ bReadsB })).kind, "undriven", `B's own ${bReadsB}`);
});

test("a console entry is covered by the sign-in proof only when every call it makes goes through the bearer", () => {
	const reach = (over: Partial<Reach>): Reach => ({
		bearer: true,
		otherServerPaths: [],
		paths: [],
		proxy: false,
		server: true,
		...over,
	});
	const clean = judgeSeam({ aReadsA: "read", bHoldsAsBearer: false, bReadsA: "kept_out", bReadsB: "read" });
	const leaking = judgeSeam({ aReadsA: "read", bHoldsAsBearer: true, bReadsA: "read", bReadsB: "read" });
	const broken = judgeSeam({ aReadsA: "unavailable", bHoldsAsBearer: false, bReadsA: "unavailable", bReadsB: "read" });
	const covered = { evidence: "sign_in_proof", reason: "covered by the sign-in proof", result: "sign_in_proof" } as never;
	const notApplicable = { reason: "the import graph reaches no server", result: "not_applicable" } as never;
	const known_red = { class: "person", note: "shares one bearer", reads: "owner bearer", result: "known_red", slice: "S2" } as never;
	const otherPath = {
		code: "console_other_server_path",
		reason: "x",
		result: "cannot_drive",
	} as never;

	// Only the bearer: covered, and nothing else may carry the proof's name or stand in for it.
	assert.equal(consoleEntryProblem("console page /a", covered, reach({}), clean), null);
	assert.match(consoleEntryProblem("console page /a", notApplicable, reach({}), clean) ?? "", /sign_in_proof/);
	assert.match(consoleEntryProblem("console page /a", otherPath, reach({}), clean) ?? "", /sign_in_proof/);
	// A bearer entry that also reads through another path is not exercised, and is never not_applicable or covered.
	const mixed = reach({ otherServerPaths: ["src/lib/ref-client.ts"] });
	assert.equal(consoleEntryProblem("console page /a", otherPath, mixed, clean), null);
	assert.match(consoleEntryProblem("console page /a", covered, mixed, clean) ?? "", /another path/);
	assert.match(consoleEntryProblem("console page /a", notApplicable, mixed, clean) ?? "", /another path/);
	// A proof that read nothing, or got no answer, covers nothing.
	assert.match(consoleEntryProblem("console page /a", covered, reach({}), broken) ?? "", /proved nothing/);
	assert.equal(consoleEntryProblem("console page /a", otherPath, mixed, broken), null, "an uncovered entry does not rest on the proof");
	// A leaking seam makes every entry that reaches the bearer known_red.
	assert.equal(consoleEntryProblem("console page /a", known_red, reach({}), leaking), null);
	assert.match(consoleEntryProblem("console page /a", covered, reach({}), leaking) ?? "", /known_red/);
	assert.equal(consoleEntryProblem("console page /a", known_red, mixed, leaking), null);
	// An entry that does not reach the bearer takes no part in the proof, and may not carry its name.
	const noBearer = reach({ bearer: false });
	assert.match(consoleEntryProblem("console page /a", covered, noBearer, clean) ?? "", /does not reach the owner bearer/);
	assert.equal(
		consoleEntryProblem("console page /a", { code: "console_session_forward", reason: "x", result: "cannot_drive" } as never, noBearer, clean),
		null,
	);
	assert.match(consoleEntryProblem("console page /a", notApplicable, noBearer, clean) ?? "", /calls a server/);
	assert.equal(consoleEntryProblem("console page /a", notApplicable, reach({ bearer: false, server: false }), clean), null);
});
