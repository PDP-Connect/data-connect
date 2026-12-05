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
 *   driven as A and then as B.
 *
 * A route that leaks is `known_red` and stays red until a slice fixes it; a
 * route that stops leaking fails here until its entry is flipped. A route the
 * replay cannot send is `cannot_drive` with a code and a reason.
 *
 * Passing this file does not mean the routes are safe. The test skips
 * `cannot_drive` entries because it cannot send them, and expects `known_red`
 * ones to leak. Both are open work: the report names them and `openWork` says
 * whether anything remains.
 *
 * Runs on whichever database the world picks (SQLite, or PostgreSQL when
 * PDPP_TEST_POSTGRES_URL is set). When PEOPLE_REPLAY_OUT names a file, the
 * judged result of every driven route is written there, so a run on each
 * database can be compared.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { after, before, test } from "node:test";

import { loadManifest, type Entry } from "./helpers/people/access-manifest.ts";
import { consoleReach, driveConsoleSeam, judgeSeam, type SeamObservation } from "./helpers/people/console-reach.ts";
import {
	CANNOT_DRIVE_CODES,
	CONTRACT_HEADERS,
	type Judgement,
	type Observation,
	type RouteClass,
	answerText,
	driveRoutes,
	judge,
	openWork,
} from "./helpers/people/generic-replay.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

const manifest = loadManifest();
const isServerKey = (key: string) => /^(AS|RS) /.test(key);

let world: PeopleWorld;
let observations: Map<string, Observation>;
let seam: SeamObservation;

before(async () => {
	world = await startPeopleWorld();
	// First: the route replay ends sessions (logout, revoke-all), and the seam needs both people signed in.
	seam = await driveConsoleSeam(world);
	const driven = Object.entries(manifest.entries)
		.filter(([key, entry]) => isServerKey(key) && entry.result !== "cannot_drive")
		.map(([key]) => key);
	const classOf = (key: string): RouteClass => (manifest.entries[key] as Entry).class;
	observations = await driveRoutes(world, driven, {
		admin: new Set(driven.filter((key) => classOf(key) === "admin")),
		public: new Set(driven.filter((key) => classOf(key) === "public")),
	});
});

after(async () => {
	await world?.close();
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

test("the console's owner bearer: whose data it reads decides every console entry that reaches it", () => {
	const reach = consoleReach();
	const { leaks: seamLeaks, working } = judgeSeam(seam);
	assert.ok(working, "the bearer B is handed reads neither person's records: the seam probe is not working");
	const problems: string[] = [];
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (!key.startsWith("console ")) continue;
		const found = reach.get(key);
		if (!found) {
			problems.push(`${key}: the import graph has no entry for it`);
			continue;
		}
		if (found.bearer) {
			const want = seamLeaks ? "known_red" : null;
			if (want ? entry.result !== want : entry.result === "known_red")
				problems.push(
					`${key}: reaches the owner bearer, and B's session ${seamLeaks ? "reads A's records" : "reads only B's"}; the entry says ${entry.result}`,
				);
		} else if (found.proxy) {
			// A forward to a path the server has no route for answers 404 to everyone: not_applicable, no upstream.
			if (!entry.upstream && entry.result !== "not_applicable")
				problems.push(`${key}: forwards the request but names no upstream`);
		} else if (found.server) {
			if (entry.result !== "cannot_drive" || entry.code !== "console_session_forward")
				problems.push(
					`${key}: calls a server without the bearer; the entry must be cannot_drive console_session_forward, it says ${entry.result}`,
				);
		} else if (entry.result !== "not_applicable") {
			problems.push(`${key}: reaches no server, so it reads no data; the entry says ${entry.result}`);
		}
	}
	assert.deepEqual(problems, []);
});

function observation(over: Partial<Observation>): Observation {
	return {
		anonLeaked: [],
		changedA: false,
		leaked: [],
		ownSaw: ["a"],
		ownSawB: [],
		ownStatus: 200,
		status: 200,
		...over,
	};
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
	// A count route proves its scope from the amounts, so a differing answer is green and an equal one leaks.
	const count = "AS GET /_ref/dataset/summary";
	assert.equal(judge("person", count, observation({ bodyDiffers: true, ownSaw: [] })).kind, "green");
	assert.equal(judge("person", count, observation({ bodyDiffers: false, ownSaw: [] })).kind, "leak");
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
	// An answer, a redirect and a refusal each say what the server meant.
	for (const status of [200, 204, 302, 401, 403, 404])
		assert.equal(judge("public", key, observation({ anonStatus: status, status })).kind, "public_clean", `public ${status}`);
	// What the body holds is still read first.
	assert.equal(judge("public", key, observation({ leaked: ["a"], status: 500 })).kind, "leak");
});

test("an admin GET whose own control fails is undriven, not refused", () => {
	const key = "AS GET /example";
	for (const ownStatus of [400, 401, 404, 500])
		assert.equal(judge("admin", key, observation({ ownStatus, status: 403 })).kind, "undriven", `control ${ownStatus}`);
	assert.equal(judge("admin", key, observation({ ownStatus: 200, status: 403 })).kind, "refused");
	// A member that is not refused is a leak whatever the control did: the handler ran for B.
	for (const status of [200, 409, 500])
		assert.equal(judge("admin", key, observation({ ownStatus: status === 200 ? 200 : 409, status })).kind, "leak", `member ${status}`);
	// A write has no control GET: the refusal stands.
	assert.equal(judge("admin", "AS POST /example", observation({ status: 403 })).kind, "refused");
	// The same for a person route: a failed control is never a refusal or a green.
	for (const status of [200, 403, 404])
		assert.equal(judge("person", key, observation({ ownStatus: 404, status })).kind, "undriven", `person ${status}`);
});

test("the console seam leaks when B's session reads A's records, whatever the token text", () => {
	// B was handed a different token that still reads A's records.
	assert.deepEqual(judgeSeam({ bHoldsAsBearer: false, bearerReadsA: true, bearerReadsB: true }), { leaks: true, working: true });
	// The same token, and it reads A's.
	assert.deepEqual(judgeSeam({ bHoldsAsBearer: true, bearerReadsA: true, bearerReadsB: false }), { leaks: true, working: true });
	// The same token text that reads none of A's records is no leak.
	assert.deepEqual(judgeSeam({ bHoldsAsBearer: true, bearerReadsA: false, bearerReadsB: true }), { leaks: false, working: true });
	// B's own bearer reading B's records.
	assert.deepEqual(judgeSeam({ bHoldsAsBearer: false, bearerReadsA: false, bearerReadsB: true }), { leaks: false, working: true });
	// A bearer that reads nobody's records means the probe itself is broken.
	assert.deepEqual(judgeSeam({ bHoldsAsBearer: false, bearerReadsA: false, bearerReadsB: false }), { leaks: false, working: false });
});
