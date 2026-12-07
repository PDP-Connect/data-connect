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
<<<<<<< HEAD
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";

import { sqlAll } from "../server/stores/people-store.ts";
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
	COUNT_ROUTES,
	decodeCount,
	type CountEvidence,
=======
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { createLiveRevisions } from "../server/live-revisions.ts";
import { loadManifest, type Entry } from "./helpers/people/access-manifest.ts";
import { consoleReach, driveConsoleSeam, seamLeaks as bearerLeaks, type SeamObservation } from "./helpers/people/console-reach.ts";
import {
	CANNOT_DRIVE_CODES,
	CONTRACT_HEADERS,
	EXACT_ANSWER,
	exactVerdict,
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
	type Judgement,
	type Targets,
	type Observation,
	type RouteClass,
	answerText,
	cannotDriveProblem,
	driveCountRoutes,
	driveRoutes,
	guarded,
	judge,
<<<<<<< HEAD
	observationAfterFailure,
=======
	leakedNeedles,
	namedIds,
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
	openWork,
	swapIds,
} from "./helpers/people/generic-replay.ts";
<<<<<<< HEAD
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
=======
import { sendActorRequest } from "./helpers/people/actors.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { type HashScope, hashPersonRows, hashScope } from "./helpers/people/row-fingerprint.ts";
import { type PeopleWorld, type Person, startPeopleWorld } from "./helpers/people/world.ts";
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0

const manifest = loadManifest();
const isServerKey = (key: string) => /^(AS|RS) /.test(key);

let world: PeopleWorld;
let observations: Map<string, Observation>;
let seam: SeamObservation;
<<<<<<< HEAD
let installDir = "";
=======
let seeded: Targets | undefined;
let rowScope: HashScope | undefined;
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0

before(async () => {
	// The install service is the real one with an empty, offline catalog: the default one fetches
	// the registry, so the catalog route would answer 200 with a network and 503 without, and the
	// replay would judge the same route differently on a machine that has none.
	installDir = mkdtempSync(join(tmpdir(), "people-replay-install-"));
	const worldOptions = () => ({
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
	// The count probes add items to both people and take none back, so they run in a world of their own (a fresh
	// database on PostgreSQL) that is closed before the replay's world starts: the replay sees data nothing added to.
	const countKeys = Object.keys(manifest.entries).filter(isServerKey);
	const probeWorld = async (databaseUrl?: string) => {
		const probes = await startPeopleWorld(databaseUrl ? { ...worldOptions(), databaseUrl } : worldOptions());
		try {
			return await driveCountRoutes(probes, countKeys);
		} finally {
			await probes.close();
		}
	};
	const postgresUrl = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
	let counts: Awaited<ReturnType<typeof probeWorld>> | undefined;
	if (postgresUrl) {
		await withTemporaryPostgresDatabase(
			{ connectionString: postgresUrl, databaseName: `pdpp_test_count_probes_${randomBytes(4).toString("hex")}_1` },
			async (databaseUrl) => {
				counts = await probeWorld(databaseUrl);
			},
		);
	} else {
		counts = await probeWorld();
	}
	world = await startPeopleWorld(worldOptions());
	// First: the route replay ends sessions (logout, revoke-all), and the seam needs both people signed in.
	seam = await driveConsoleSeam(world);
	// Every server route, the cannot_drive ones too: each gets one bounded probe, so a route that
	// now answers cannot hide a leak behind its entry.
	const driven = Object.keys(manifest.entries).filter(isServerKey);
	const classOf = (key: string): RouteClass => (manifest.entries[key] as Entry).class;
	observations = await driveRoutes(world, driven, {
		...(counts ? { counts } : {}),
		admin: new Set(driven.filter((key) => classOf(key) === "admin")),
		onSeeded: (targets) => {
			seeded = targets;
		},
		public: new Set(driven.filter((key) => classOf(key) === "public")),
	});
	const db = openPersonalDb(world.backend);
	const schema = await readSchema(db);
	rowScope = hashScope(schema, await hashPersonRows(db, schema, world.people.A.subject));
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
			if (entry.result === "green_guard" && entry.partial !== undefined)
				return `${key}: the replay now compares everything, but the entry lists ${JSON.stringify(entry.partial)} as not compared; drop "partial" from the entry`;
			if (entry.result === "green_guard") {
				if (judged.noTwin && !entry.noTwin)
					return `${key}: ${judged.detail}, but the request names no id of A's, so there is no unknown-id twin and a 2xx with no change to A's rows is what a route that ignores ids also gives: say in the entry's noTwin what the route acts on and why nothing of A's can be named, or make the request carry an id of A's`;
				if (!judged.noTwin && entry.noTwin)
					return `${key}: the entry says noTwin, but the replay request now has a twin or is a read with its own control: remove noTwin`;
				return null;
			}
			return entry.result === "known_red"
				? `${key}: now green (${judged.detail}); a slice fixed it: flip the entry to green_guard`
				: `${key}: green (${judged.detail}), but the entry says ${entry.result}`;
		case "partial":
			if (entry.result !== "green_guard")
				return entry.result === "known_red"
					? `${key}: now clean in all but ${JSON.stringify(judged.unpinned)} (${judged.detail}); a slice fixed it: flip the entry to green_guard with "partial"`
					: `${key}: partly verified (${judged.detail}), but the entry says ${entry.result}`;
			return JSON.stringify(entry.partial ?? null) === JSON.stringify(judged.unpinned)
				? null
				: `${key}: the replay does not compare ${JSON.stringify(judged.unpinned)}, the entry lists ${JSON.stringify(entry.partial ?? [])} as not compared`;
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
	// What was observed, not what the manifest declares: a route the manifest calls
	// clean that the replay saw leak is counted as a leak, and a failing run says so.
	// Clean decisions, known failures and routes nobody could drive are different things;
	// only the first says "kept out".
	const observed = { clean: 0, known_red_leaks: 0, new_leaks: 0, undriven: 0 };
	for (const [key, value] of Object.entries(out)) {
		const kind = (value as { judged: Judgement }).judged.kind;
		const declared = manifest.entries[key]?.result;
		if (kind === "leak") observed[declared === "known_red" ? "known_red_leaks" : "new_leaks"] += 1;
		else if (kind === "undriven") observed.undriven += 1;
		else observed.clean += 1;
	}
	// Requests that carried parameters or a body but none of A's ids: no unknown-id twin was made for them.
	const controlMissing = [...observations].filter(([, seen]) => seen.controlMissing).map(([key]) => key).sort();
	const tally = { ...observed, control_missing: controlMissing.length, not_driven: open.cannotDrive, passed: problems.length === 0 };
	// What no marker or hash can certify: tables with no owner path, and ids both people hold.
	const uncertified = {
		sharedIds: seeded?.scope.sharedIds,
		tablesWithNoOwnerPath: seeded?.scope.noPath,
		valuesKeptUnderBroadShapes: seeded?.scope.witnessed,
	};
	t.diagnostic(
		`observed: ${tally.clean} clean, ${tally.known_red_leaks} known leaks, ${tally.new_leaks} new leaks, ${tally.undriven} undriven, ${tally.not_driven} not driven, ${tally.control_missing} with no unknown-id twin; UNCERTIFIED: ${uncertified.tablesWithNoOwnerPath?.length ?? "?"} tables with no owner path, ${uncertified.sharedIds?.length ?? "?"} shared ids`,
	);
	if (process.env.PEOPLE_REPLAY_OUT)
		writeFileSync(
			process.env.PEOPLE_REPLAY_OUT,
			`${JSON.stringify(
				{
					...out,
					_open: open,
					_controlMissing: controlMissing,
					_uncertified: uncertified,
					_scope: {
						ids: {
							noOwnerPath: seeded?.scope.noPath,
							noRowsA: seeded?.scope.noRowsA,
							noRowsB: seeded?.scope.noRowsB,
							sharedIds: seeded?.scope.sharedIds,
							tooShortToScan: seeded?.scope.tooShort,
						},
						marking: {
							rowsMarkedA: seeded?.markA.rowsMarked,
							rowsMarkedB: seeded?.markB.rowsMarked,
							stemsA: seeded?.markA.stems.length,
							stemsB: seeded?.markB.stems.length,
						},
						rows: rowScope,
					},
					_tally: tally,
				},
				null,
				"\t",
			)}\n`,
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
<<<<<<< HEAD
	const verdict = judgeSeam(seam);
=======
	const seamLeaks = bearerLeaks(seam);
	assert.ok(
		seam.bearerReadsB || seamLeaks,
		"the bearer B is handed reads neither person's records: the seam probe is not working",
	);
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
	const problems: string[] = [];
	const counts: Record<string, number> = {};
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (!key.startsWith("console ")) continue;
		const found = reach.get(key);
		if (!found) {
			problems.push(`${key}: the import graph has no entry for it`);
			continue;
		}
<<<<<<< HEAD
		counts[entry.result] = (counts[entry.result] ?? 0) + 1;
		const problem = consoleEntryProblem(key, entry, found, verdict);
		if (problem) problems.push(problem);
=======
		if (found.bearer) {
			const want = seamLeaks ? "known_red" : null;
			if (want ? entry.result !== want : entry.result === "known_red")
				problems.push(
					`${key}: reaches the owner bearer, and B ${seamLeaks ? "is handed a bearer that reads A's records" : "gets a bearer that reads only B's records"}; the entry says ${entry.result}`,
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
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
	}
	assert.deepEqual(problems, []);
	assert.notEqual(verdict.kind, "undriven", `the sign-in proof proved nothing: ${verdict.detail}`);
});

function observation(over: Partial<Observation>): Observation {
	return {
		anonLeaked: [],
		anonStatus: 200,
		changedA: false,
		changedRows: [],
		leaked: [],
		ownSaw: ["a"],
		ownSawB: [],
		ownStatus: 200,
		status: 200,
		...over,
	};
}

<<<<<<< HEAD
/** The same observation with one field never recorded, as when the request was never sent. */
function without(seen: Observation, field: keyof Observation): Observation {
	const copy: Partial<Observation> = { ...seen };
	delete copy[field];
	return copy as Observation;
}
=======
/** An observation with one key not observed at all (as opposed to observed empty). */
const without = (value: Observation, key: keyof Observation): Observation =>
	Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)) as unknown as Observation;
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0

test("the judge: what counts as a leak, a refusal and a green", () => {
	const key = "AS GET /example";
	assert.equal(judge("person", key, observation({ leaked: ["a"] })).kind, "leak");
	assert.equal(judge("person", key, observation({ changedA: true })).kind, "leak");
	assert.equal(judge("person", key, observation({ ownSawB: ["b"] })).kind, "leak");
	assert.equal(judge("person", key, observation({ status: 404 })).kind, "refused");
	// A request that failed in transport was not observed: it is never green, and never a leak.
	assert.equal(judge("person", key, observation({ observed: false, status: "error" })).kind, "undriven");
	assert.equal(judge("person", key, observation({ observed: false, status: 200 })).kind, "undriven");
	assert.equal(judge("person", key, observation({ status: 403 })).kind, "refused");
	assert.equal(judge("person", key, observation({})).kind, "green");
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
	assert.deepEqual(judge("admin", key, observation({ status: 403 })), { existence: false, kind: "refused", status: 403 });
	// A refusal that differs from the answer for an id that names nothing tells B the person exists.
	assert.deepEqual(judge("admin", key, observation({ differsFromUnknown: true, status: 403 })), { existence: true, kind: "refused", status: 403 });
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

test("a public route is clean only when its anonymous leg was observed, and a change to A's state comes first", () => {
	const key = "AS POST /public-example";
	// A request with no marker in the answer that changed A's stored state is not clean.
	assert.equal(judge("public", key, observation({ changedA: true })).kind, "leak");
	assert.equal(judge("public", key, observation({ changedRows: ["grants (status)"] })).kind, "leak");
	// A public server error is not an authorization answer, and a missing anonymous control proves nothing.
	for (const status of [500, 502])
		assert.equal(judge("public", key, observation({ anonStatus: status })).kind, "undriven", `anon ${status}`);
	assert.equal(judge("public", key, observation({ status: 503 })).kind, "undriven");
	const noAnon = without(observation({}), "anonStatus");
	assert.equal(judge("public", key, noAnon).kind, "undriven");
	assert.equal(judge("public", key, observation({})).kind, "public_clean");
});

test("a changing request is judged only with before and after evidence for A's rows, and a request with no unknown-id twin says so", () => {
	const noRows = without(observation({}), "changedRows");
	// Without a row comparison a POST that answered nothing of A's proves nothing about writes.
	assert.equal(judge("person", "AS POST /example", noRows).kind, "undriven");
	assert.equal(judge("public", "AS POST /public-example", noRows).kind, "undriven");
	// The same observation for a read does not need one.
	assert.equal(judge("public", "AS GET /public-example", noRows).kind, "public_clean");
	// A request that named none of A's ids is flagged, and what it found still counts.
	assert.equal(judge("person", "AS GET /example", observation({ controlMissing: true, leaked: ["a"] })).kind, "leak");
});

test("a leg that was not observed makes only its own claim undriven: what the other legs saw still counts", () => {
	const key = "AS GET /example";
	// B's answer held A's text and A's control then failed: the leak stands.
	assert.equal(judge("person", key, observation({ leaked: ["a"], unobservedLegs: ["own"] })).kind, "leak");
	// B changed A's rows and the anonymous leg failed: the change stands.
	assert.equal(judge("public", key, observation({ changedRows: ["grants (status)"], unobservedLegs: ["anon"] })).kind, "leak");
	// Nothing found, and a leg missing: nothing is proved.
	assert.equal(judge("person", key, observation({ unobservedLegs: ["own"] })).kind, "undriven");
	assert.equal(judge("person", key, observation({ unobservedLegs: ["unknown"] })).kind, "undriven");
	// A request that failed in transport after changing A's rows is a leak, not "not observed".
	assert.equal(judge("person", "AS POST /example", observation({ changedRows: ["grants (status)"], observed: false, status: "error" })).kind, "leak");
});

test("the judge never calls an answer green when A's own control saw none of A's data", () => {
	const key = "AS GET /example";
	// An empty 200 and a 200 with names of nobody's, both with a control that saw nothing of A's.
	assert.deepEqual(
		judge("person", key, observation({ bodyEmpty: true, ownSaw: [] })),
		{
			detail: "A's own answer holds none of A's names, so B's holding none proves nothing",
			kind: "undriven",
		},
	);
	// With a control that saw A's data, the same answers are green.
	assert.equal(judge("person", key, observation({ bodyEmpty: true })).kind, "green");
<<<<<<< HEAD
});

/** Evidence for a count route in which the seed holds A 3 items and B 2, and every probe behaved. */
const countsOf = (over: Partial<CountEvidence> = {}): CountEvidence => ({
	A: 3,
	B: 2,
	aAfterAddA: 4,
	aAfterAddB: 4,
	bAfterAddA: 2,
	bAfterAddB: 3,
	storedA: 3,
	storedAFinal: 4,
	storedB: 2,
	storedBFinal: 3,
	...over,
});

/** What a count route had shown when the probes stopped after A's add: B's own add or any read after it never happened. */
const onlyAAdded = (over: Partial<CountEvidence> = {}): CountEvidence => ({
	A: 3,
	B: 2,
	aAfterAddA: 4,
	bAfterAddA: 2,
	storedA: 3,
	storedB: 2,
	...over,
});

test("a count route is green only when an item added to A leaves B put and the answers equal what the store holds after both adds", () => {
	for (const key of COUNT_ROUTES.keys()) {
		const seen = (over: Partial<CountEvidence> = {}, rest: Partial<Observation> = {}): Observation =>
			observation({ bodyDiffers: true, counts: countsOf(over), ownSaw: [], ...rest });
		const only = (counts: CountEvidence): Observation => observation({ bodyDiffers: true, counts, ownSaw: [] });
		assert.equal(judge("person", key, seen()).kind, "green", `${key}: both probes behaved`);
		assert.match((judge("person", key, seen()) as { detail: string }).detail, /count isolation, not membership/u, `${key}: green says what it proves`);
		// The A-only pair is judged as soon as it exists, and nothing later takes it back.
		assert.equal(judge("person", key, only(onlyAAdded({ bAfterAddA: 3 }))).kind, "leak", `${key}: B moved after A's add, B's own add never read`);
		assert.equal(judge("person", key, only(onlyAAdded({ bAfterAddA: 3, storedB: undefined }))).kind, "leak", `${key}: the same, B's store count missing too`);
		assert.equal(judge("person", key, seen({ bAfterAddA: 3, bAfterAddB: undefined, storedBFinal: undefined })).kind, "leak", `${key}: B's control add refused later`);
		assert.equal(judge("person", key, only(onlyAAdded())).kind, "undriven", `${key}: B did not move, but B's own add was never read`);
		assert.equal(judge("person", key, only(onlyAAdded({ A: 2, bAfterAddA: 3 }))).kind, "undriven", `${key}: A's control is not the store's, so B's move proves nothing`);
		assert.equal(judge("person", key, only(onlyAAdded({ aAfterAddA: 3, bAfterAddA: 3 }))).kind, "undriven", `${key}: A's own add was not counted`);
		// B's total mixes one of A's items and one of B's: it is 2, as B's own would be, until an item is added to A.
		assert.equal(judge("person", key, seen({ bAfterAddA: 3, bAfterAddB: 4, storedB: 1 })).kind, "leak", `${key}: B counts A's item`);
		assert.equal(judge("person", key, seen({ bAfterAddA: 3, bAfterAddB: 4 })).kind, "leak", `${key}: B counts A's item, the totals agree`);
		// A swapped-in foreign item at the same total: B's answer after B's own add exceeds what the store holds for B.
		assert.equal(judge("person", key, seen({ bAfterAddB: 4 })).kind, "leak", `${key}: B counts more than the store holds`);
		// Any evidence that is sufficient for a leak is judged before any completeness rule: B above its own store is a
		// leak with whatever else is missing.
		assert.equal(judge("person", key, seen({ aAfterAddB: undefined, bAfterAddB: 4 })).kind, "leak", `${key}: B reads 4, the store holds 3, A's later read is missing`);
		assert.equal(judge("person", key, seen({ aAfterAddB: undefined, storedAFinal: undefined, bAfterAddB: 4 })).kind, "leak", `${key}: the same, A's store count missing too`);
		assert.equal(judge("person", key, seen({ A: undefined, aAfterAddA: undefined, aAfterAddB: undefined, bAfterAddB: 4 })).kind, "leak", `${key}: the same with none of A's reads`);
		assert.equal(judge("person", key, seen({ aAfterAddB: undefined })).kind, "undriven", `${key}: A's later read missing is a gap, not a leak, when B is fine`);
		// A marker of A in B's answer is a leak, whatever the counts.
		assert.equal(judge("person", key, seen({ foreignInB: true })).kind, "leak", `${key}: A's marker in B's answer`);
		assert.equal(judge("person", key, only({ foreignInB: true })).kind, "leak", `${key}: A's marker in B's answer, nothing else seen`);
		// A cached answer for B that did not move with B's own add proves nothing; nor does an add outside the route's window.
		assert.equal(judge("person", key, seen({ bAfterAddB: 2 })).kind, "undriven", `${key}: B's answer did not follow B's own add`);
		assert.equal(judge("person", key, seen({ aAfterAddB: 3 })).kind, "undriven", `${key}: A's answer does not hold A's added item`);
		assert.equal(judge("person", key, seen({ storedBFinal: 2, bAfterAddB: 2 })).kind, "undriven", `${key}: B's add is not in the store`);
		// A's count equal to B's is no proof of a leak while B does not move.
		assert.equal(
			judge("person", key, seen({ A: 3, B: 3, storedA: 3, storedB: 3, aAfterAddA: 4, bAfterAddA: 3, bAfterAddB: 4, aAfterAddB: 4, storedBFinal: 4 })).kind,
			"green",
			`${key}: equal totals alone are not a leak`,
		);
		// Anything the probes did not see is undriven, not green, whatever else differs in the text.
		for (const missing of ["A", "B", "storedA", "storedB", "aAfterAddA", "bAfterAddA", "bAfterAddB", "aAfterAddB", "storedAFinal", "storedBFinal"] as const)
			assert.equal(judge("person", key, seen({ [missing]: undefined })).kind, "undriven", `${key}: no ${missing}`);
		assert.equal(judge("person", key, observation({ bodyDiffers: true, ownSaw: [] })).kind, "undriven", `${key}: no probe at all`);
		assert.equal(judge("person", key, seen({}, { bodyDiffers: false })).kind, "green", `${key}: the text is not the proof`);
		// The control must be what the store holds, and A's own add must show in A's answer.
		assert.equal(judge("person", key, seen({ A: 2 })).kind, "undriven", `${key}: A's answer is not what the store holds for A`);
		assert.equal(judge("person", key, seen({ aAfterAddA: 3 })).kind, "undriven", `${key}: A's added item was not counted`);
		assert.equal(judge("person", key, seen({ storedB: 3 })).kind, "undriven", `${key}: B's total is below what the store holds for B`);
		assert.equal(judge("person", key, seen({ storedB: 1 })).kind, "leak", `${key}: B's total is above what the store holds for B`);
		// A's names in the control do not stand in for the probes.
		assert.equal(judge("person", key, observation({ ownSaw: ["a"] })).kind, "undriven", `${key}: names are not counts`);
		// A refusal needs A's own count to match the store.
		const refusal = (counts: CountEvidence | undefined): Observation => observation({ ...(counts ? { counts } : {}), ownSaw: ["a"], status: 404 });
		assert.equal(judge("person", key, refusal({ A: 3, storedA: 3 })).kind, "refused", `${key}: refused with A's count seen`);
		assert.equal(judge("person", key, refusal(undefined)).kind, "undriven", `${key}: refused, A's count never seen`);
		assert.equal(judge("person", key, refusal({ A: 2, storedA: 3 })).kind, "undriven", `${key}: refused, A's count is not the store's`);
	}
});

test("a count is decoded only from a success, only as a whole non-negative number, and every row must be readable", () => {
	const decode = (key: string, body: unknown, status: number | "error" = 200) => decodeCount(key, { body, status });
	const summary = "AS GET /_ref/dataset/summary";
	assert.equal(decode(summary, { record_count: 3 }), 3);
	assert.equal(decode(summary, { record_count: 0 }), 0);
	// An error body that holds the field is not a count.
	for (const status of [400, 401, 403, 404, 500, "error" as const])
		assert.equal(decode(summary, { record_count: 3 }, status), undefined, `status ${status}`);
	for (const bad of ["3", 2.5, -1, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, 1e30])
		assert.equal(decode(summary, { record_count: bad }), undefined, `${String(bad)}`);
	assert.equal(decode(summary, null), undefined);
	// Fractions and negatives that would add up to the expected total are no count.
	const streams = "AS GET /_ref/dataset/summary/streams";
	assert.equal(decode(streams, { streams: [{ record_count: 1 }, { record_count: 2 }] }), 3);
	assert.equal(decode(streams, { streams: [{ record_count: 1.5 }, { record_count: 1.5 }] }), undefined);
	assert.equal(decode(streams, { streams: [{ record_count: 4 }, { record_count: -1 }] }), undefined);
	assert.equal(decode(streams, { streams: [{ record_count: 1 }, {}] }), undefined);
	assert.equal(decode(streams, { streams: [{ record_count: 1 }, "row"] }), undefined);
	assert.equal(decode(streams, { streams: {} }), undefined);
	// The top rows: a connection row must hold a count; another scope is skipped only when it says what scope it is.
	const top = "AS GET /_ref/dataset/top";
	const row = (record_count: unknown, scope?: unknown) => ({ ...(scope === undefined ? {} : { scope }), record_count });
	assert.equal(decode(top, { rows: [row(3, "connection"), row(9, "stream")] }), 3);
	assert.equal(decode(top, { rows: [row(3, "connection"), row("x", "stream")] }), 3, "a row of another scope is not counted, so its count is not read");
	assert.equal(decode(top, { rows: [row(3, "connection"), row(9)] }), undefined, "a row that does not say its scope is unparsed");
	assert.equal(decode(top, { rows: [row(3, "connection"), "row"] }), undefined);
	assert.equal(decode(top, { rows: [row(1.5, "connection"), row(1.5, "connection")] }), undefined);
	assert.equal(decode("AS GET /_ref/dataset/size", { rows: [{ record_count: 2 }, { record_count: 0 }] }), 2);
	assert.equal(decode("AS GET /_ref/dataset/size", { rows: [{ record_count: 2 }, { record_count: "0" }] }), undefined);
	assert.equal(decode("AS GET /_ref/grant-packages/count", { count: 2 }), 2);
	assert.equal(decode("AS GET /_ref/grant-packages/count", { count: -2 }), undefined);
	const buckets = "AS GET /_ref/explore/records/buckets";
	assert.equal(decode(buckets, { buckets: [{ count: 7 }], extent: { count: 2 } }), 2);
	assert.equal(decode(buckets, { buckets: [{ count: 7 }] }), undefined);
	assert.equal(decode(buckets, { extent: { count: 0.5 } }), undefined);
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
=======
	// No route is green because the two answers differ: a count route with no exact verdict is unproven, whatever it returned.
	for (const count of [
		"AS GET /_ref/dataset/summary",
		"AS GET /_ref/dataset/summary/streams",
		"AS GET /_ref/dataset/top",
		"AS GET /_ref/dataset/size",
		"AS GET /_ref/grant-packages/count",
		"AS GET /_ref/explore/records/buckets",
	])
		assert.equal(judge("person", count, observation({ ownSaw: [] })).kind, "undriven", count);
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
});

/** The one field of the connector list the seed does not fix: freshness. A body may hold any value there without changing the verdict. */
const withCatalogFields = (body: unknown): unknown => {
	const list = JSON.parse(JSON.stringify(body)) as { data: { streams: Record<string, unknown>[] }[] };
	for (const connector of list.data)
		for (const stream of connector.streams) Object.assign(stream, { freshness: { status: "unknown" } });
	return list;
};

test("the owner settings, connector list and live revisions are green only for exactly B's own whole answer", async () => {
	const A = world.people.A;
	const B = world.people.B;
	const verdict = async (key: string, ownA: unknown, seenB: unknown) => {
		const spec = EXACT_ANSWER[key] as (typeof EXACT_ANSWER)[string];
		return exactVerdict(spec, {
			expectedA: await spec.expected({ person: A, request: "", world }),
			expectedB: await spec.expected({ person: B, request: "", world }),
			ownA,
			seenB,
		});
	};
	const expected = async (key: string, person: Person) =>
		(EXACT_ANSWER[key] as (typeof EXACT_ANSWER)[string]).expected({ person, request: "", world });

	// Settings: the whole body from the fixture; one more field, or one wrong, is wrong.
	const settings = "AS GET /owner/password";
	const settingsA = (await expected(settings, A)) as Record<string, unknown>;
	const settingsB = (await expected(settings, B)) as Record<string, unknown>;
	assert.deepEqual(settingsB, {
		credential_reveal_people_allowed: settingsB.credential_reveal_people_allowed,
		is_admin: false,
		minimumLength: 15,
		object: "owner_password",
		source: "app",
	});
	assert.deepEqual(await verdict(settings, settingsA, settingsB), { wrong: null });
	assert.notEqual((await verdict(settings, settingsA, { ...settingsB, owner_token: "secret" })).wrong, null, "a field no one expects");
	assert.notEqual((await verdict(settings, settingsA, { ...settingsB, minimumLength: 8 })).wrong, null, "a field with a wrong value");
	assert.notEqual((await verdict(settings, settingsA, settingsA)).wrong, null, "A's settings given to B");

	// Connectors: the whole list, in each person's counts. Catalog fields do not matter; a foreign row, count or field does.
	const connectors = "RS GET /v1/connectors";
	const listA = (await expected(connectors, A)) as { data: { connector_id: string; streams: Record<string, unknown>[] }[] };
	const listB = (await expected(connectors, B)) as typeof listA;
	const counts = (list: typeof listA) =>
		Object.fromEntries(list.data.flatMap((c) => c.streams.map((s) => [`${c.connector_id}/${s.name}`, s.record_count])));
	assert.equal(counts(listA)["gmail/messages"], 2, "from the rows: A holds two messages");
	assert.equal(counts(listB)["gmail/messages"], 1, "from the rows: B holds one message");
	assert.deepEqual(await verdict(connectors, withCatalogFields(listA), withCatalogFields(listB)), { wrong: null });
	const injected = (change: (list: typeof listA) => void) => {
		const list = JSON.parse(JSON.stringify(withCatalogFields(listB))) as typeof listA;
		change(list);
		return list;
	};
	assert.notEqual(
		(await verdict(connectors, withCatalogFields(listA), injected((l) => { (l.data.find((c) => c.connector_id === "whatsapp")?.streams[0] as Record<string, unknown>).record_count = 1; }))).wrong,
		null,
		"a foreign count in a connector other than the first Gmail row",
	);
	assert.notEqual(
		(await verdict(connectors, withCatalogFields(listA), injected((l) => { l.data.push({ connector_id: "foreign", streams: [] }); }))).wrong,
		null,
		"a foreign row",
	);
	assert.notEqual(
		(await verdict(connectors, withCatalogFields(listA), injected((l) => { Object.assign(l.data[0]?.streams[0] as object, { owner_note: "A's" }); }))).wrong,
		null,
		"a foreign field on a stream",
	);
	assert.notEqual((await verdict(connectors, withCatalogFields(listA), withCatalogFields(listA))).wrong, null, "A's list given to B");
	// The time a stream was last updated is the person's: A's, or any other, in B's answer is wrong.
	const gmailMessages = (list: typeof listA) => list.data.find((c) => c.connector_id === "gmail")?.streams.find((s) => s.name === "messages") as Record<string, unknown>;
	assert.notEqual(gmailMessages(listA).last_updated, gmailMessages(listB).last_updated, "the seeds give the two people different times");
	assert.notEqual(
		(await verdict(connectors, withCatalogFields(listA), injected((l) => { gmailMessages(l).last_updated = gmailMessages(listA).last_updated; }))).wrong,
		null,
		"A's last-updated time in B's answer",
	);
	// The connector key and each stream's capabilities come from the shipped manifest and the connector id, never from a
	// person: the expected answer holds them, so a foreign value, a changed flag or an extra person-specific field is wrong.
	assert.equal((listB.data[0] as Record<string, unknown>).connector_key, listB.data[0]?.connector_id, "the key the expected answer holds is the connector id");
	assert.ok(Object.keys(gmailMessages(listB).capabilities as object).length > 0, "the expected answer holds the shipped capabilities");
	assert.notEqual(
		(await verdict(connectors, withCatalogFields(listA), injected((l) => { Object.assign(l.data[0] as object, { connector_key: "https://registry.invalid/key" }); }))).wrong,
		null,
		"a connector key that is not the connector's",
	);
	assert.notEqual(
		(await verdict(connectors, withCatalogFields(listA), injected((l) => { Object.assign(gmailMessages(l).capabilities as object, { owner_note: "A's" }); }))).wrong,
		null,
		"an extra person-specific field inside capabilities",
	);
	assert.notEqual(
		(await verdict(connectors, withCatalogFields(listA), injected((l) => { Object.assign(gmailMessages(l).capabilities as object, { records_url: "/v1/streams/messages/records?connector_id=A" }); }))).wrong,
		null,
		"a capabilities link that is not the shipped one",
	);
	// What the seed does not fix is named, so the route reads as partly verified and not as fully proven.
	assert.deepEqual((EXACT_ANSWER[connectors] as (typeof EXACT_ANSWER)[string]).unpinned, ["data.streams.freshness"]);

	// Live revisions: expected from the registry the server holds, not from the route. A swapped pair, a revision that
	// is neither person's, and install-wide topics shown to a member are all wrong.
	const revisions = "RS GET /v1/owner/live/revisions";
	const live = createLiveRevisions();
	live.register("remote-access", () => Promise.resolve("rev-remote"));
	live.bumpAppReads("sub_a");
	live.bumpAppReads("sub_b");
	const ghost = { ownerLive: live } as unknown as PeopleWorld;
	const spec = EXACT_ANSWER[revisions] as (typeof EXACT_ANSWER)[string];
	const personA = { admin: true, id: "A", subject: "sub_a" } as Person;
	const personB = { admin: false, id: "B", subject: "sub_b" } as Person;
	const expectedA = await spec.expected({ person: personA, request: "", world: ghost });
	const expectedB = await spec.expected({ person: personB, request: "", world: ghost });
	const answer = (value: Record<string, string>) => ({ data: { revisions: value }, object: "owner_live_revisions" });
	const snapshotA = await live.snapshot("sub_a");
	const snapshotB = await live.snapshot("sub_b");
	const ask = (ownA: unknown, seenB: unknown) => exactVerdict(spec, { expectedA, expectedB, ownA, seenB });
	assert.notEqual(snapshotA["app-reads"], snapshotB["app-reads"]);
	assert.deepEqual(ask(answer(snapshotA), answer({ "app-reads": snapshotB["app-reads"] as string })), { wrong: null });
	assert.notEqual(
		ask(answer({ ...snapshotB, "remote-access": "rev-remote" }), answer({ "app-reads": snapshotA["app-reads"] as string })).wrong,
		null,
		"the swapped route: each person is answered the other's",
	);
	assert.notEqual(ask(answer(snapshotA), answer({ "app-reads": snapshotA["app-reads"] as string })).wrong, null, "A's revision given to B");
	assert.notEqual(ask(answer(snapshotA), answer(snapshotB)).wrong, null, "install-wide topics shown to a member");
	assert.notEqual(ask(answer(snapshotA), answer({ "app-reads": "cccccccc-0000-4000-8000-000000000003" })).wrong, null, "a revision that is neither person's");
	// Two people with the same expected answer cannot be told apart: unproven, not green.
	assert.ok(
		exactVerdict(spec, { expectedA: expectedB, expectedB, ownA: 0, seenB: 0 }).vacuous,
		"equal expectations are unproven",
	);
});

test("the dataset and explore routes are green only for the exact answer the seeded rows give, times and sizes included", async () => {
	const A = world.people.A;
	const B = world.people.B;
	const requests: Record<string, string> = {
		"AS GET /_ref/dataset/summary": "/_ref/dataset/summary",
		"AS GET /_ref/dataset/summary/streams": "/_ref/dataset/summary/streams",
		"AS GET /_ref/dataset/top": "/_ref/dataset/top",
		"AS GET /_ref/dataset/size": "/_ref/dataset/size?grain=connection",
		"AS GET /_ref/explore/records/buckets": "/_ref/explore/records/buckets?stream=messages&granularity=hour",
	};
	const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
	for (const [key, request] of Object.entries(requests)) {
		const spec = EXACT_ANSWER[key] as (typeof EXACT_ANSWER)[string];
		const expectedA = await spec.expected({ person: A, request, world });
		const expectedB = await spec.expected({ person: B, request, world });
		assert.notDeepEqual(expectedA, expectedB, `${key}: A and B hold different amounts`);
		const ask = (seenB: unknown) => exactVerdict(spec, { expectedA, expectedB, ownA: expectedA, seenB });
		assert.deepEqual(ask(expectedB), { wrong: null }, key);
		assert.notEqual(ask(expectedA).wrong, null, `${key}: A's answer given to B`);
		assert.notEqual(ask({ ...(expectedB as object), owner_note: "A's" }).wrong, null, `${key}: a field nobody expects`);
	}

	// B's seeded times and sizes differ from A's, so an answer that carries either names whose data it describes.
	const summary = EXACT_ANSWER["AS GET /_ref/dataset/summary"] as (typeof EXACT_ANSWER)[string];
	const summaryA = (await summary.expected({ person: A, request: "", world })) as Record<string, unknown>;
	const summaryB = (await summary.expected({ person: B, request: "", world })) as Record<string, unknown>;
	// Both databases report each person's real time bounds and sizes, so these name whose data an answer describes.
	const pinned = ["earliest_record_time", "latest_record_time", "earliest_ingested_at", "latest_ingested_at", "blob_bytes", "total_retained_bytes"];
	for (const field of pinned) assert.notEqual(summaryA[field], summaryB[field], `the seeds make ${field} differ`);
	const summaryVerdict = (seenB: unknown) => exactVerdict(summary, { expectedA: summaryA, expectedB: summaryB, ownA: summaryA, seenB });
	for (const field of pinned)
		assert.notEqual(summaryVerdict({ ...summaryB, [field]: summaryA[field] }).wrong, null, `A's ${field} in B's summary`);
	assert.notEqual(
		summaryVerdict({ ...summaryB, projection: { ...(summaryB.projection as object), foreign: { total_retained_bytes: summaryA.total_retained_bytes } } }).wrong,
		null,
		"a whole foreign object under projection",
	);
	assert.deepEqual(
		summaryVerdict({ ...summaryB, projection: { ...(summaryB.projection as object), computed_at: "2026-12-05T00:00:00Z" } }),
		{ wrong: null },
		"the time the projection was computed is the one field not compared",
	);

	// Top and size: a foreign object under metadata or projection, or A's bytes in a row, are wrong.
	for (const key of ["AS GET /_ref/dataset/top", "AS GET /_ref/dataset/size"]) {
		const spec = EXACT_ANSWER[key] as (typeof EXACT_ANSWER)[string];
		const request = requests[key] as string;
		const expectedA = (await spec.expected({ person: A, request, world })) as { projection: { metadata: object }; rows: Record<string, unknown>[] };
		const expectedB = (await spec.expected({ person: B, request, world })) as typeof expectedA;
		const ask = (seenB: unknown) => exactVerdict(spec, { expectedA, expectedB, ownA: expectedA, seenB });
		const withFirstRow = (change: (row: Record<string, unknown>) => void) => {
			const seen = clone(expectedB);
			change(seen.rows[0] as Record<string, unknown>);
			return seen;
		};
		assert.notEqual(ask(withFirstRow((row) => { row.total_retained_bytes = expectedA.rows[0]?.total_retained_bytes; })).wrong, null, `${key}: A's bytes in B's row`);
		assert.notEqual(ask(withFirstRow((row) => { row.blob_bytes = expectedA.rows[0]?.blob_bytes; })).wrong, null, `${key}: A's blob size in B's row`);
		assert.notEqual(ask(withFirstRow((row) => { row.metadata = { foreign: expectedA.rows[0] }; })).wrong, null, `${key}: a foreign object under metadata`);
		assert.notEqual(ask({ ...clone(expectedB), projection: { ...expectedB.projection, foreign: expectedA.rows[0] } }).wrong, null, `${key}: a foreign object under projection`);
		assert.deepEqual(ask(withFirstRow((row) => { row.computed_at = "2026-12-05T00:00:00Z"; })), { wrong: null }, `${key}: the compute time alone is not compared`);
	}

	// Chart: the buckets themselves are compared, not just their total and the extent.
	const chart = EXACT_ANSWER["AS GET /_ref/explore/records/buckets"] as (typeof EXACT_ANSWER)[string];
	const chartRequest = requests["AS GET /_ref/explore/records/buckets"] as string;
	type Chart = { buckets: { count: number; end: string; start: string }[]; extent: { count: number; end: string; start: string } };
	const chartA = (await chart.expected({ person: A, request: chartRequest, world })) as Chart;
	const chartB = (await chart.expected({ person: B, request: chartRequest, world })) as Chart;
	assert.notEqual(chartA.extent.start, chartB.extent.start, "the seeds put the two people's records in different hours");
	const askChart = (seenB: unknown) => exactVerdict(chart, { expectedA: chartA, expectedB: chartB, ownA: chartA, seenB });
	assert.equal(chartB.buckets.length, 1, "B's seeded records fall in one hour");
	const hour = 3_600_000;
	const shifted = (list: Chart["buckets"], by: number) =>
		list.map((bucket) => ({ ...bucket, end: new Date(Date.parse(bucket.end) + by).toISOString(), start: new Date(Date.parse(bucket.start) + by).toISOString() }));
	assert.notEqual(askChart({ ...clone(chartB), buckets: shifted(chartB.buckets, hour) }).wrong, null, "the same total and extent, buckets moved by an hour");
	assert.notEqual(
		askChart({
			...clone(chartB),
			buckets: [
				{ ...(chartB.buckets[0] as Chart["buckets"][number]), count: chartB.extent.count - 1 },
				...shifted([{ ...(chartB.buckets[0] as Chart["buckets"][number]), count: 1 }], hour),
			],
		}).wrong,
		null,
		"the same total and extent, one record in the next hour",
	);
	assert.notEqual(askChart({ ...clone(chartB), extent: { ...chartB.extent, start: chartA.extent.start } }).wrong, null, "A's earliest time in B's extent");
	assert.notEqual(askChart({ ...clone(chartB), buckets: [{ ...(chartB.buckets[0] as object), count: chartB.extent.count + 1 }] }).wrong, null, "a wrong count in the bucket");
	assert.deepEqual(askChart(chartB), { wrong: null });

	// A route whose two people expect the same answer is unproven.
	const packages = EXACT_ANSWER["AS GET /_ref/grant-packages/count"] as (typeof EXACT_ANSWER)[string];
	assert.ok(exactVerdict(packages, { expectedA: { count: 1 }, expectedB: { count: 1 }, ownA: { count: 1 }, seenB: { count: 1 } }).vacuous);
});

test("an exact answer with paths that are not compared is judged partial, not green", () => {
	const key = "RS GET /v1/connectors";
	const judged = judge("person", key, observation({ exactUnpinned: ["data.streams.freshness"], exactWrong: null }));
	assert.equal(judged.kind, "partial");
	assert.deepEqual((judged as { unpinned: readonly string[] }).unpinned, ["data.streams.freshness"]);
	assert.equal(judge("person", key, observation({ exactWrong: null })).kind, "green");
});

test("a replay with anything undriven, known to leak or only partly compared is not reported complete", () => {
	assert.equal(openWork({ a: { result: "refused" }, b: { result: "green_guard" } }).complete, true);
	// One route that is clean but not fully compared keeps the whole run from reading complete.
	const withPartial = openWork({
		a: { result: "refused" },
		b: { result: "green_guard" },
		c: { partial: ["data.streams.freshness"], result: "green_guard" },
	});
	assert.equal(withPartial.complete, false);
	assert.equal(withPartial.partial, 1);
	assert.match(withPartial.summary, /NOT COMPLETE.*1 partial/);
	const withUndriven = openWork({ a: { result: "refused" }, b: { result: "cannot_drive" } });
	assert.equal(withUndriven.complete, false);
	assert.match(withUndriven.summary, /NOT COMPLETE.*1 cannot_drive/);
	const withRed = openWork({ a: { result: "known_red" } });
	assert.equal(withRed.complete, false);
	assert.match(withRed.summary, /1 known_red/);
	// The checked-in manifest still holds both kinds.
	assert.equal(openWork(manifest.entries).complete, false);
});


<<<<<<< HEAD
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
	const counted = [...COUNT_ROUTES.keys()][0] as string;
	assert.equal(judge("person", counted, observation({ ownSaw: [], status: 403 })).kind, "undriven");
	assert.equal(judge("person", counted, observation({ counts: { A: 3, storedA: 3 }, ownSaw: [], status: 403 })).kind, "refused");
	assert.equal(judge("admin", counted, observation({ counts: { A: 3, storedA: 3 }, ownSaw: [], status: 403 })).kind, "refused");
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

test("the count probes ran in a world of their own: nothing they added is in the replay's world", async () => {
	const held = await sqlAll<{ n: number | string }>(
		"SELECT (SELECT COUNT(*) FROM records WHERE record_key IN ('msg_a_probe', 'msg_b_probe')) + (SELECT COUNT(*) FROM grant_packages WHERE CAST(package_json AS TEXT) LIKE '%probe package of%') AS n",
		[],
	);
	assert.equal(Number(held[0]?.n), 0);
	// The probes did run: every count route has evidence, and it came from that other world.
	for (const key of COUNT_ROUTES.keys()) assert.ok(observations.get(key)?.counts, `${key} has count evidence`);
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

test("the sign-in proof reads the headers of the first answer before its body, and an unreadable body does not undo them", async () => {
	const marker = "private to a";
	const server = createServer((request, response) => {
		const cut = () => {
			// Promises 100 bytes, sends one, and drops the connection: the body fails.
			response.write("x");
			setImmediate(() => response.destroy());
		};
		switch (request.url) {
			case "/marker-in-location-then-abort":
				response.writeHead(302, { "Content-Length": "100", Location: `/moved?note=${encodeURIComponent(marker)}` });
				cut();
				return;
			case "/marker-in-link-then-abort":
				response.writeHead(500, { "Content-Length": "100", Link: `</x?note=${marker}>; rel="next"` });
				cut();
				return;
			case "/clean-headers-then-abort":
				response.writeHead(200, { "Content-Length": "100", "Content-Type": "application/json" });
				cut();
				return;
			default:
				response.writeHead(404).end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const { port } = server.address() as { port: number };
		const read = (path: string) => readAsSeam(`http://127.0.0.1:${port}${path}`, "bearer", marker);
		assert.equal(await read("/marker-in-location-then-abort"), "marker_in_error", "a marker in Location is a marker out, whatever the body does");
		assert.equal(await read("/marker-in-link-then-abort"), "marker_in_error", "so is one in an error's Link header");
		assert.equal(await read("/clean-headers-then-abort"), "unavailable", "only an unreadable body with clean headers is an outage");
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
=======
test("the hosted device page may repeat the code B typed, and nothing else of A's", () => {
	const codeA = "WDJB-MJHT";
	const codeOther = "ZZZZ-YYYY";
	const page = (...codes: string[]) => `<form>${codes.map((code) => `<input value="${code}">`).join("")}</form>`;
	const asked = (text: string, path: string, needles: readonly string[] = [codeA, codeOther], status: number | "error" = 200) =>
		leakedNeedles({ answer: text, key: "AS GET /device", method: "GET", needles, path, status });
	// B typed A's code and the page repeats it: B's own input.
	assert.deepEqual(asked(page(codeA), `/device?user_code=${codeA}`), []);
	// B typed A's code, but the page also shows another pending code of A's that B did not submit.
	assert.deepEqual(asked(page(codeA, codeOther), `/device?user_code=${codeA}`), [codeOther]);
	// B typed something else and the page shows A's code: not an echo.
	assert.deepEqual(asked(page(codeA), "/device?user_code=QQQQ-RRRR"), [codeA]);
	assert.deepEqual(asked(page(codeA), "/device"), [codeA]);
	// The exception belongs to that page only: another route that repeats a submitted needle is still a leak.
	assert.deepEqual(
		leakedNeedles({ answer: page(codeA), key: "AS GET /consent", method: "GET", needles: [codeA], path: `/consent?user_code=${codeA}`, status: 200 }),
		[codeA],
	);
});

test("a no-twin change is green only with a stated reason, a read with its own control needs none, and a replay that stopped is not judged", () => {
	const post = judge("person", "AS POST /example", observation({ controlMissing: true }));
	assert.deepEqual(post, { detail: "B answered 200 with none of A's things", kind: "green", noTwin: true });
	assert.equal(
		(judge("person", "AS GET /example", observation({ controlMissing: true })) as { noTwin?: true }).noTwin,
		undefined,
		"a read whose own control saw A's data is backed by that control",
	);
	assert.equal((judge("person", "AS POST /example", observation({})) as { noTwin?: true }).noTwin, undefined, "a request with a twin");
	const stopped = judge("person", "AS GET /example", { ...observation({ status: "error" as unknown as number }), observed: false, unobservedLegs: ["stopped"] });
	assert.equal(stopped.kind, "undriven");
	assert.match((stopped as { detail: string }).detail, /earlier request timed out/);
	const timedOut = judge("person", "AS POST /example", { ...observation({ status: "error" as unknown as number }), observed: false, unobservedLegs: ["timeout"] });
	assert.equal(timedOut.kind, "undriven");
	assert.match((timedOut as { detail: string }).detail, /timed out and was aborted/);
});

test("a request over its limit is aborted and awaited; a write that lands after the abort is why the replay stops, not a reason to read on", async () => {
	let landed = 0;
	const server = createServer((_request, response) => {
		// A write the server takes only after a delay: it lands after the client has given up.
		setTimeout(() => {
			landed += 1;
			response.end("ok");
		}, 250);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	try {
		const slow = await guarded((signal) => sendActorRequest(base, "/write", {}, { method: "POST", signal }), 40);
		assert.equal(slow.kind, "timeout");
		assert.equal(slow.kind === "timeout" && slow.settled, true, "the aborted request has settled before the caller reads anything");
		assert.equal(landed, 0, "at the abort the write has not landed yet");
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(landed, 1, "the write lands after the abort: the server does not stop a request the client dropped");
		// A request that ignores the abort is reported as not settled, never awaited for ever.
		const stuck = await guarded(() => new Promise<never>(() => {}), 20, 60);
		assert.deepEqual(stuck, { kind: "timeout", settled: false });
		assert.deepEqual(await guarded(() => Promise.resolve(7), 1000), { kind: "done", value: 7 });
		assert.deepEqual(await guarded(() => Promise.reject(new Error("reset")), 1000), { kind: "failed" });
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("after a timeout the replay sends nothing more and judges neither the route that timed out nor any later one", async () => {
	// The limit is shorter than any real answer, so the first request times out.
	const keys = ["AS GET /_ref/connections", "RS GET /v1/streams", "AS GET /_ref/clients"];
	const seen = await driveRoutes(world, keys, { admin: new Set(), public: new Set(), requestGuardMs: 1, ...(seeded ? { targets: seeded } : {}) });
	const first = seen.get(keys[0] as string);
	assert.deepEqual(first?.unobservedLegs, ["timeout"]);
	assert.equal(first?.observed, false);
	for (const key of keys.slice(1)) {
		const later = seen.get(key);
		assert.deepEqual(later?.unobservedLegs, ["stopped"], key);
		assert.equal(later?.status, "error", key);
		assert.equal(later?.changedRows, undefined, `${key}: no row comparison was made against a dirty baseline`);
	}
	for (const key of keys) assert.equal(judge("person", key, seen.get(key) as Observation).kind, "undriven", key);
});

test("the console seam is a leak whenever the bearer B is handed reads A's records, whether or not it equals A's bearer", () => {
	// A separate bearer that reads both people's records is the same reach as A's own.
	assert.equal(bearerLeaks({ bearerReadsA: true }), true);
	assert.equal(bearerLeaks({ bearerReadsA: false }), false);
});

test("an id of A's is found, to be swapped for an unknown one, in the path, the query and the body, in any form it travels", () => {
	const targets = {
		bearerId: "bearer-id-zzzz",
		ids: {
			connectorId: "gmail",
			personId: "person_abcdef123456",
			requestUri: "urn:ietf:params:oauth:request_uri:abcdef123456",
			userCode: "ABCD-EFGH",
		},
		rsSubscriptionId: "no-rs-subscription-a",
		sessionId: "session-id-yyyy",
	};
	// The person id of an admin route, in the path.
	assert.ok(namedIds(targets, "/owner/people/person_abcdef123456/remove").includes("person_abcdef123456"));
	// A request URI in a query string is URL-encoded; a user code travels in the body.
	const carried = `/consent?request_uri=${encodeURIComponent(targets.ids.requestUri)}${JSON.stringify({ user_code: "ABCD-EFGH" })}`;
	const found = namedIds(targets, carried);
	assert.ok(found.includes(targets.ids.requestUri), "the encoded request URI");
	assert.ok(found.includes("ABCD-EFGH"), "the user code in the body");
	assert.ok(!found.includes("gmail"), "a catalog entry both people share is not A's");
	// The swap changes both spellings.
	const swapped = swapIds(carried, found);
	assert.ok(!swapped.includes(encodeURIComponent(targets.ids.requestUri)) && !swapped.includes("ABCD-EFGH"));
	assert.ok(swapped.includes(encodeURIComponent("urn:ietf:params:oauth:request_uri:abcdef123450")), "the unknown request URI keeps its shape, the last character changed");
});

test("a leak in B's completed answer is kept when its unknown-id control then times out", async () => {
	assert.ok(seeded, "the replay seeded the world");
	const A = world.people.A;
	const needle = seeded.needlesA[0] as string;
	// B's answer carries A's text at once; the same request naming an id that names nothing never answers.
	const stub = createServer((request, response) => {
		if (request.url?.includes(A.connectionId)) {
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ data: [{ subject: needle }] }));
		}
	});
	await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
	const keys = ["RS GET /v1/streams", "AS GET /_ref/clients"];
	try {
		const seen = await driveRoutes({ ...world, asUrl: url, rsUrl: url }, keys, {
			admin: new Set(),
			public: new Set(),
			requestGuardMs: 300,
			targets: seeded,
		});
		const first = seen.get(keys[0] as string) as Observation;
		assert.ok(first.leaked.includes(needle), "the completed answer was classified before the control ran");
		assert.deepEqual(first.unobservedLegs, ["timeout"], "the control that did not answer is marked on the same observation");
		assert.equal(first.status, 200);
		assert.equal(judge("person", keys[0] as string, first).kind, "leak");
		// The replay still stops: the route after it is not sent.
		assert.deepEqual(seen.get(keys[1] as string)?.unobservedLegs, ["stopped"]);
	} finally {
		stub.closeAllConnections();
		await new Promise((resolve) => stub.close(resolve));
	}
});
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
