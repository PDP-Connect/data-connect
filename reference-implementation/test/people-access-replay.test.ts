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
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { reconcileDirtyConnectorSummaryEvidence } from "../server/connector-summary-read-model.ts";
import { createLiveRevisions } from "../server/live-revisions.ts";
import { closeHttpServer } from "./helpers/close-test-server.ts";
import { loadManifest, type Entry } from "./helpers/people/access-manifest.ts";
import {
	DRIVEN_FORWARD_PATHS,
	CONSOLE_ALIAS_ROOT,
	consoleSiteOf,
	drivenSites,
	consoleReach,
	driveConsoleSeam,
	driveSessionForward,
	foreignForwards,
	serverOf,
	seamLeaks as bearerLeaks,
	sessionForwardOutcome,
	type SeamObservation,
	type SessionForwardObservation,
} from "./helpers/people/console-reach.ts";
import { loadMap, sessionForwardKeys } from "./helpers/people/console-forward-map.ts";
import {
	CANNOT_DRIVE_CODES,
	CONTRACT_HEADERS,
	EXACT_ANSWER,
	exactVerdict,
	type Judgement,
	type Targets,
	type Observation,
	type RouteClass,
	answerText,
	driveRoutes,
	guarded,
	judge,
	leakedNeedles,
	namedIds,
	openWork,
	swapIds,
} from "./helpers/people/generic-replay.ts";
import { sendActorRequest } from "./helpers/people/actors.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { type HashScope, hashPersonRows, hashScope } from "./helpers/people/row-fingerprint.ts";
import { type PeopleWorld, type Person, startPeopleWorld } from "./helpers/people/world.ts";
import { systemScope } from "../server/person-scope.ts";
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

const manifest = loadManifest();
const isServerKey = (key: string) => /^(AS|RS) /.test(key);

let world: PeopleWorld;
let observations: Map<string, Observation>;
let seam: SeamObservation;
let forwarded: SessionForwardObservation;
let seeded: Targets | undefined;
let rowScope: HashScope | undefined;

before(async () => {
	world = await startPeopleWorld({ isolateSummaryEvidenceForReplay: true });
	// First: the route replay ends sessions (logout, revoke-all), and the seam needs both people signed in.
	seam = await driveConsoleSeam(world);
	forwarded = await driveSessionForward(world);
	const driven = Object.entries(manifest.entries)
		.filter(([key, entry]) => isServerKey(key) && entry.result !== "cannot_drive")
		.map(([key]) => key);
	const classOf = (key: string): RouteClass => (manifest.entries[key] as Entry).class;
	observations = await driveRoutes(world, driven, {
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
	const seamLeaks = bearerLeaks(seam);
	assert.ok(
		seam.bearerReadsB || seamLeaks,
		"the bearer B is handed reads neither person's records: the seam probe is not working",
	);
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
					`${key}: reaches the owner bearer, and B ${seamLeaks ? "is handed a bearer that reads A's records" : "gets a bearer that reads only B's records"}; the entry says ${entry.result}`,
				);
		} else if (found.proxy) {
			// A forward to a path the server has no route for answers 404 to everyone: not_applicable, no upstream.
			if (!entry.upstream && entry.result !== "not_applicable")
				problems.push(`${key}: forwards the request but names no upstream`);
		} else if (found.server) {
			// A server call without the bearer is a session forward: the outcome test below settles it.
		} else if (entry.result !== "not_applicable") {
			problems.push(`${key}: reaches no server, so it reads no data; the entry says ${entry.result}`);
		}
	}
	assert.deepEqual(problems, []);
});

/** Every console entry the call walk finds forwarding the session takes the result its forwards and their routes give. */
function sessionForwardProblems(
	entries: Record<string, Entry>,
	keys: readonly string[],
	stored: Record<string, string[]>,
	unread: Record<string, string[]>,
	sendSites: Record<string, string[]>,
	facts: { driven: ReadonlyMap<string, ReadonlySet<string>>; cookieIsOwn: boolean; bearerLeaks: boolean; reachesBearer: (key: string) => boolean },
): string[] {
	const problems: string[] = [];
	for (const key of keys) {
		const entry = entries[key];
		if (!entry) {
			problems.push(`${key}: the call walk finds it forwarding the session, but it has no manifest entry`);
			continue;
		}
		if (!(key in stored)) {
			problems.push(`${key}: the call walk finds it forwarding the session, but the forward map has no row for it`);
			continue;
		}
		const targets = (stored[key] ?? []).map((route) => ({
			evidence: (entries[route] as { evidence?: string } | undefined)?.evidence,
			key: route,
			result: entries[route]?.result ?? "missing",
		}));
		const reachesBearer = facts.reachesBearer(key);
		// An entry whose owner bearer reads A's records is known_red; the bearer test above holds that.
		if (reachesBearer && facts.bearerLeaks) continue;
		const want = sessionForwardOutcome({ bearerLeaks: false, cookieIsOwn: facts.cookieIsOwn, driven: facts.driven.get(key) ?? new Set<string>(), sites: sendSites[key] ?? [], targets, unread: unread[key] ?? [] });
		if (want.result === "green_guard") {
			if (entry.result !== "green_guard" || entry.evidence !== "seam")
				problems.push(
					`${key}: its forwards carry only the caller's own cookie to routes that each have a replayed answer, so it is green_guard with evidence seam; the entry says ${entry.result}${entry.evidence ? ` (${entry.evidence})` : ""}`,
				);
		} else if (entry.result !== "cannot_drive" || entry.code !== "console_session_forward") {
			problems.push(`${key}: unproven (${want.unproven}), so it must be cannot_drive console_session_forward; the entry says ${entry.result}`);
		}
	}
	return problems;
}

test("every console entry the call walk finds forwarding the session takes what its forwards and their routes show", () => {
	const reach = consoleReach();
	const keys = sessionForwardKeys();
	assert.ok(keys.length > 100, "the walk finds too few console entries forwarding the session");
	assert.deepEqual(
		sessionForwardProblems(manifest.entries, keys, loadMap().routes, loadMap().unread, loadMap().sendSites, {
			driven: drivenSites(forwarded),
			bearerLeaks: bearerLeaks(seam),
			cookieIsOwn: foreignForwards(forwarded).length === 0,
			reachesBearer: (key) => reach.get(key)?.bearer === true,
		}),
		[],
	);
});

test("an entry the walk finds forwarding the session cannot leave itself out of the check", () => {
	const entry = (result: string, extra: object = {}) => ({ class: "person", result, ...extra }) as unknown as Entry;
	const entries: Record<string, Entry> = {
		"AS GET /ok": entry("refused", { evidence: "replayed", status: 403 }),
		"AS POST /open": entry("cannot_drive", { evidence: "read", code: "needs_install_service" }),
		"console action green": entry("green_guard", { evidence: "seam" }),
		"console action red": entry("cannot_drive", { code: "console_session_forward" }),
		"console action wrongly green": entry("green_guard", { evidence: "seam" }),
	};
	const stored = { "console action green": ["AS GET /ok"], "console action red": ["AS POST /open"], "console action wrongly green": ["AS POST /open"] };
	const sends = { "console action green": ["lib/a.ts#a@1"], "console action red": ["lib/a.ts#a@1"], "console action wrongly green": ["lib/a.ts#a@1"], "console action unlisted": ["lib/a.ts#a@1"] };
	const seen = new Set(["lib/a.ts#a@1"]);
	const facts = { bearerLeaks: false, cookieIsOwn: true, driven: new Map([...Object.keys(sends)].map((key) => [key, seen] as const)), reachesBearer: () => true };
	const keys = Object.keys(stored);
	// An entry that reaches the owner bearer too is held to the same rule; one the walk finds with no row, or no entry, is a problem.
	assert.equal(sessionForwardProblems(entries, keys, stored, {}, sends, facts).length, 1);
	assert.match(sessionForwardProblems(entries, keys, stored, {}, sends, facts)[0] as string, /wrongly green/);
	assert.equal(sessionForwardProblems(entries, [...keys, "console action unlisted"], stored, {}, sends, facts).length, 2);
	assert.equal(sessionForwardProblems({ ...entries, "console action unlisted": entry("green_guard") }, [...keys, "console action unlisted"], stored, {}, sends, facts).length, 2);
});

test("an entry with one destination the walk cannot resolve next to a settled one is not green; so is one that attaches the session elsewhere", () => {
	const entry = (result: string, extra: object = {}) => ({ class: "person", result, ...extra }) as unknown as Entry;
	const entries: Record<string, Entry> = {
		"AS GET /ok": entry("refused", { evidence: "replayed", status: 403 }),
		"console action masked": entry("green_guard", { evidence: "seam" }),
		"console action elsewhere": entry("green_guard", { evidence: "seam" }),
		"console action honest": entry("cannot_drive", { code: "console_session_forward" }),
	};
	const stored = { "console action masked": ["AS GET /ok"], "console action elsewhere": ["AS GET /ok"], "console action honest": ["AS GET /ok"] };
	const shared = new Set(["lib/shared.ts#shared@1"]);
	const facts = { bearerLeaks: false, cookieIsOwn: true, driven: new Map([["console action masked", shared], ["console action elsewhere", shared], ["console action honest", shared]]), reachesBearer: () => false };
	// The walk read one destination, and could not read another in the same entry: the settled one must not make it green.
	const unread = { "console action masked": ["a fetch to an address the walk cannot read (lib/x.ts#send)"], "console action honest": ["a path handed to send that the walk cannot read (lib/x.ts#act)"] };
	// The entry attaches the session in a function the cookie check did not run, next to a driven one.
	const sendSites = { "console action elsewhere": ["lib/shared.ts#shared@1", "lib/other.ts#other@1"], "console action honest": ["lib/shared.ts#shared@1"] };
	const found = sessionForwardProblems(entries, Object.keys(stored), stored, unread, sendSites, facts);
	assert.equal(found.length, 2, found.join("\n"));
	assert.match(found.find((line) => line.includes("masked")) as string, /cannot place or follow/);
	assert.match(found.find((line) => line.includes("elsewhere")) as string, /lib\/other\.ts#other@1/);
	// Once the other place is driven, and nothing is unread, the same entry is green.
	assert.deepEqual(
		sessionForwardProblems(entries, ["console action elsewhere"], stored, {}, sendSites, { ...facts, driven: new Map([["console action elsewhere", new Set(["lib/shared.ts#shared@1", "lib/other.ts#other@1"])]]) }),
		[],
	);
	// A send another entry's call saw does not credit this entry: evidence stays with the entry whose own call produced it.
	const borrowed = sessionForwardProblems(entries, ["console action elsewhere"], stored, {}, sendSites, { ...facts, driven: new Map([["console action masked", new Set(["lib/shared.ts#shared@1", "lib/other.ts#other@1"])]]) });
	assert.equal(borrowed.length, 1, borrowed.join("\n"));
	assert.match(borrowed[0] as string, /which sends a request/);
	// An entry with no observed send is not green, however well its routes are settled.
	const unseen = sessionForwardProblems({ ...entries, "console action elsewhere": entry("green_guard", { evidence: "seam" }) }, ["console action elsewhere"], stored, {}, { "console action elsewhere": [] }, facts);
	assert.equal(unseen.length, 1, unseen.join("\n"));
	assert.match(unseen[0] as string, /names no send/);
});

test("a site counts when its own request carried exactly the caller's own session, paired by driven call, not when a call is labelled with it", () => {
	const sessions = { A: "pdpp_owner_session=aaa", B: "pdpp_owner_session=bbb" };
	const request = (path: string, site: string | null, cookie: string | null = "pdpp_owner_session=aaa", origin: "AS" | "RS" = "RS") => ({
		authorization: null,
		cookie,
		csrfHeader: null,
		method: "POST",
		origin,
		path,
		site,
	});
	const expect = { method: "POST", origin: "RS" as const, path: "/v1/owner/app-config" };
	const other = { method: "POST", origin: "RS" as const, path: "/v1/owner/other" };
	const operation = (entry: string | null, call: typeof expect, a: ReturnType<typeof request>[], b: ReturnType<typeof request>[]) => ({ entry, expect: call, requests: { A: a, B: b } });
	const observed = (operations: ReturnType<typeof operation>[]) => ({ issuedCsrf: [], operations, sent: { A: [], B: [] }, sessions });
	const own = (path: string, site: string | null) => ({ a: request(path, site, "pdpp_owner_session=aaa"), b: request(path, site, "pdpp_owner_session=bbb") });
	const credited = (operations: ReturnType<typeof operation>[]) => Object.fromEntries([...drivenSites(observed(operations))].map(([entry, sites]) => [entry, [...sites].sort()]));
	// A send credits the entry whose own call produced it, and only that entry.
	const moved = own(expect.path, "lib/new.ts#newSender@1");
	assert.deepEqual(credited([operation("entry one", expect, [moved.a], [moved.b])]), { "entry one": ["lib/new.ts#newSender@1"] });
	// A call that runs no entry credits no one; an entry whose call saw no request for A or for B, or not its expected one, gets nothing.
	assert.deepEqual(credited([operation(null, expect, [moved.a], [moved.b])]), {});
	const one = own(expect.path, "lib/x.ts#x@1");
	assert.deepEqual(credited([operation("entry one", expect, [one.a], [])]), {});
	assert.deepEqual(credited([operation("entry one", expect, [], [])]), {});
	assert.deepEqual(credited([operation("entry one", expect, [one.a], [one.b])]), { "entry one": ["lib/x.ts#x@1"] });
	const elsewhere = own("/v1/owner/else", "lib/x.ts#x@1");
	assert.deepEqual(credited([operation("entry one", expect, [elsewhere.a], [elsewhere.b])]), {}, "the call's expected method, origin and exact path must be seen");
	assert.deepEqual(credited([operation("entry one", expect, [{ ...one.a, origin: "AS" as const }], [{ ...one.b, origin: "AS" as const }])]), {}, "another origin is not the expected one");
	// Sent without a site (a Request object, or a line that does not name exactly one send): never credited.
	const none = own(expect.path, null);
	assert.deepEqual(credited([operation("entry one", expect, [none.a], [none.b])]), { "entry one": [] });
	// Evidence stays with its entry: what another entry's call saw does not credit this one, even for the same send.
	const first = own(expect.path, "lib/y.ts#y@1");
	const second = own(other.path, "lib/y.ts#y@1");
	assert.deepEqual(credited([operation("entry one", expect, [first.a], [first.b]), operation("entry two", other, [], [])]), { "entry one": ["lib/y.ts#y@1"] });
	// A and B are paired inside one entry's own call: a send seen for A in one call and for B in another is not credited.
	assert.deepEqual(credited([operation("entry one", expect, [first.a], []), operation("entry one", other, [], [second.b])]), {});
	assert.deepEqual(credited([operation("entry one", expect, [first.a, { ...first.a, site: "lib/y.ts#y@2" }], [first.b])]), { "entry one": ["lib/y.ts#y@1"] }, "a send only A's run made is not credited");
	// The value is the proof: a request that carried B's session for A, a second session pair, or no cookie credits nothing.
	const z = (cookie: string | null) => request(expect.path, "lib/z.ts#z@1", cookie);
	assert.deepEqual(credited([operation("entry one", expect, [z("pdpp_owner_session=bbb")], [z("pdpp_owner_session=bbb")])]), {});
	assert.deepEqual(credited([operation("entry one", expect, [z("pdpp_owner_session=aaa; pdpp_owner_session=aaa")], [z("pdpp_owner_session=bbb")])]), {});
	assert.deepEqual(credited([operation("entry one", expect, [z(null)], [z(null)])]), {});
	// A server is named by its parsed origin, never by a prefix of the URL.
	assert.equal(serverOf("http://127.0.0.1:4000/owner/session", "http://127.0.0.1:4000", "http://127.0.0.1:5000"), "AS");
	assert.equal(serverOf("http://127.0.0.1:5000/v1/x", "http://127.0.0.1:4000", "http://127.0.0.1:5000"), "RS");
	assert.equal(serverOf("http://127.0.0.1:40001/owner/session", "http://127.0.0.1:4000", "http://127.0.0.1:5000"), null);
	assert.equal(serverOf("http://127.0.0.1:4000.evil.test/owner/session", "http://127.0.0.1:4000", "http://127.0.0.1:5000"), null);
	// The site comes from the innermost frame in the console's own source, mapped to its one send; test and harness frames do not count.
	const root = CONSOLE_ALIAS_ROOT;
	const stack = [
		"Error",
		`    at wrapper (${root}/../../../reference-implementation/test/helpers/people/console-reach.ts:10:3)`,
		`    at sample (${root}/app/(console)/lib/x.harness.ts:5:1)`,
		// The console's server fetch is the transport; the send is its caller.
		`    at referenceFetch (${root}/app/(console)/lib/owner-token.ts:179:10)`,
		`    at build (file://${root}/app/(console)/lib/builder.ts:42:7)`,
		`    at async outer (${root}/app/(console)/lib/outer.ts:9:1)`,
	].join("\n");
	const lines: string[] = [];
	assert.equal(
		consoleSiteOf(stack, (file, line) => {
			lines.push(`${file}:${line}`);
			return "lib/builder.ts#build";
		}),
		"lib/builder.ts#build",
	);
	assert.deepEqual(lines, [`${root}/app/(console)/lib/builder.ts:42`]);
	assert.equal(consoleSiteOf("Error\n    at x (/elsewhere/file.ts:1:1)", () => "never"), null);
});

test("the console forwards only the caller's own session cookie, whichever way it builds the forward", () => {
	assert.deepEqual(foreignForwards(forwarded), []);
	// Every way the console builds a forward ran for both people, more than once, and reached the server.
	for (const person of ["A", "B"] as const)
		for (const path of DRIVEN_FORWARD_PATHS)
			assert.ok(
				forwarded.sent[person].filter((sent) => sent.path.includes(path)).length >= 2,
				`${person}'s forward to ${path} was not observed twice`,
			);
	assert.notEqual(forwarded.sessions.A, forwarded.sessions.B);
	// Each entry the drive runs is credited by its own call with the sends that carried exactly the caller's own session, for both people.
	const driven = drivenSites(forwarded);
	const ACTIONS = "console action (console)/settings";
	const sends = (entry: string) => [...(driven.get(entry) ?? [])];
	assert.ok(sends(`${ACTIONS}/owner-sessions-actions.ts#revokeOwnerBearerAction`).some((site) => site.includes("postOwnerSessionAction@")));
	assert.ok(sends(`${ACTIONS}/owner-sessions-actions.ts#revokeOwnerSessionAction`).some((site) => site.includes("postOwnerSessionAction@")));
	assert.ok(sends(`${ACTIONS}/recovery-key-actions.ts#exportRecoveryKitAction`).some((site) => site.includes("exportRecoveryKitCode@")));
	// An entry nobody ran gets no credit, though it shares a send with one that was run.
	assert.deepEqual(sends(`${ACTIONS}/owner-sessions-actions.ts#revokeAllOwnerSessionsAction`), []);
});

test("the forward check names a request that carries the wrong cookie, no cookie, or another cookie", () => {
	const sessions = { A: "pdpp_owner_session=aaa", B: "pdpp_owner_session=bbb" };
	// The server issues a CSRF value to whoever asks and does not bind it to a session: the check claims a value it issued, once, repeated by the header.
	const issuedCsrf = ["cc", "dd"];
	const sent = (cookie: string | null, authorization: string | null = null, csrfHeader: string | null = null) => ({
		authorization,
		cookie,
		csrfHeader,
		method: "GET",
		origin: "AS" as const,
		path: "/owner/session",
		site: null,
	});
	const observed = (over: Partial<Record<"A" | "B", ReturnType<typeof sent>[]>>) => ({ issuedCsrf, operations: [], sent: { ...own, ...over }, sessions });
	const own = { A: [sent("pdpp_owner_session=aaa; pdpp_owner_csrf=cc", null, "cc")], B: [sent("pdpp_owner_session=bbb")] };
	assert.deepEqual(foreignForwards(observed({})), []);
	const problems = (over: Partial<Record<"A" | "B", ReturnType<typeof sent>[]>>) => foreignForwards(observed(over)).length;
	assert.ok(problems({ B: [sent("pdpp_owner_session=aaa")] }) >= 1, "B sent A's session");
	assert.equal(problems({ B: [sent(null)] }), 1, "no cookie");
	assert.equal(problems({ B: [sent("pdpp_owner_session=bbb; other=1")] }), 1, "another cookie");
	assert.ok(problems({ B: [sent("pdpp_owner_session=bbb", "Bearer aaa")] }) >= 1, "A's value in a bearer");
	assert.ok(problems({ B: [sent("pdpp_owner_session=bbb", "Bearer anything")] }) >= 1, "any bearer on a session forward");
	assert.ok(problems({ B: [sent("pdpp_owner_csrf=dd")] }) >= 1, "a CSRF pair alone names no person");
	assert.ok(problems({ B: [sent("pdpp_owner_session=bbb; pdpp_owner_session=aaa")] }) >= 1, "a second session pair");
	// The CSRF twin: at most one pair, one the server issued during the drive, repeated by its header. It is not tied to a person.
	assert.equal(problems({ B: [sent("pdpp_owner_session=bbb; pdpp_owner_csrf=dd", null, "dd")] }), 0, "B's own CSRF twin");
	assert.ok(problems({ B: [sent("pdpp_owner_session=bbb; pdpp_owner_csrf=dd; pdpp_owner_csrf=dd")] }) >= 1, "two CSRF pairs");
	assert.equal(problems({ B: [sent("pdpp_owner_session=bbb; pdpp_owner_csrf=cc")] }), 0, "an issued CSRF value is not bound to a session, so none is claimed");
	assert.ok(problems({ B: [sent("pdpp_owner_session=bbb; pdpp_owner_csrf=zz")] }) >= 1, "a CSRF value the server never issued");
	assert.ok(problems({ B: [sent("pdpp_owner_session=bbb; pdpp_owner_csrf=dd", null, "cc")] }) >= 1, "a CSRF header that is not its cookie");
	assert.ok(problems({ B: [sent("pdpp_owner_session=bbb", null, "dd")] }) >= 1, "a CSRF header with no CSRF cookie");
	// What the forwards reach decides the entry: an unreplayed route, a leaking bearer, a foreign cookie and no route each keep it unproven.
	const settled = [{ key: "AS GET /x", result: "refused", evidence: "replayed" }, { key: "AS GET /y", result: "green_guard", evidence: "isolation" }];
	assert.deepEqual(sessionForwardOutcome({ bearerLeaks: false, cookieIsOwn: true, unread: [], sites: ["lib/a.ts#a@1"], driven: new Set(["lib/a.ts#a@1"]), targets: settled }), { result: "green_guard" });
	assert.equal(sessionForwardOutcome({ bearerLeaks: false, cookieIsOwn: true, unread: [], sites: ["lib/a.ts#a@1"], driven: new Set(["lib/a.ts#a@1"]), targets: [...settled, { key: "AS POST /z", result: "cannot_drive", evidence: "read" }] }).result, "cannot_drive");
	// A route settled only by reading code carries no proof.
	assert.equal(sessionForwardOutcome({ bearerLeaks: false, cookieIsOwn: true, unread: [], sites: ["lib/a.ts#a@1"], driven: new Set(["lib/a.ts#a@1"]), targets: [...settled, { key: "AS GET /w", result: "not_applicable", evidence: "read" }] }).result, "cannot_drive");
	assert.equal(sessionForwardOutcome({ bearerLeaks: true, cookieIsOwn: true, unread: [], sites: ["lib/a.ts#a@1"], driven: new Set(["lib/a.ts#a@1"]), targets: settled }).result, "cannot_drive");
	assert.equal(sessionForwardOutcome({ bearerLeaks: false, cookieIsOwn: false, unread: [], sites: ["lib/a.ts#a@1"], driven: new Set(["lib/a.ts#a@1"]), targets: settled }).result, "cannot_drive");
	assert.equal(sessionForwardOutcome({ bearerLeaks: false, cookieIsOwn: true, unread: [], sites: ["lib/a.ts#a@1"], driven: new Set(["lib/a.ts#a@1"]), targets: [] }).result, "cannot_drive");
	// An entry with no observed send is open, however well its routes are settled.
	assert.equal(sessionForwardOutcome({ bearerLeaks: false, cookieIsOwn: true, unread: [], sites: [], driven: new Set<string>(), targets: settled }).result, "cannot_drive");
	// A path the walk cannot place keeps the entry unproven however well its other routes are settled.
	assert.equal(sessionForwardOutcome({ bearerLeaks: false, cookieIsOwn: true, unread: ["/run"], sites: ["lib/a.ts#a@1"], driven: new Set(["lib/a.ts#a@1"]), targets: settled }).result, "cannot_drive");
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

/** An observation with one key not observed at all (as opposed to observed empty). */
const without = (value: Observation, key: keyof Observation): Observation =>
	Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)) as unknown as Observation;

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

test("a route that must do its work for B is green only when B's own data shows exactly the expected record", () => {
	const key = "RS POST /example";
	const what = "the delivered record reaching B's connection";
	const expect = "labels/cin_b/the record";
	const effect = (over: { after?: string[]; before?: string[] }) => ({ expect, what, ...over });
	const judged = (over: { after?: string[]; before?: string[] }) =>
		judge("person", key, observation({ effect: effect(over) }));
	assert.equal(judged({ after: [expect], before: [] }).kind, "green");
	assert.equal(judged({ after: [expect, "labels/cin_b/other"], before: ["labels/cin_b/other"] }).kind, "green");
	// The route did nothing.
	assert.match((judged({ after: [], before: [] }) as { detail: string }).detail, /did nothing proves nothing/);
	assert.equal(judged({ after: [], before: [] }).kind, "undriven");
	// A different record appeared: not the one the route was sent to deliver.
	assert.equal(judged({ after: ["labels/cin_b/another record"], before: [] }).kind, "undriven");
	// The same key under another connection is not the expected record.
	assert.equal(judged({ after: ["labels/cin_a/the record"], before: [] }).kind, "undriven");
	// The record was there before the request: its presence after shows nothing.
	assert.equal(judged({ after: [expect], before: [expect] }).kind, "undriven");
	// A baseline that was not read cannot be taken as an absence; nor can a missing read after.
	const noBaseline = judged({ after: [expect] });
	assert.equal(noBaseline.kind, "undriven");
	assert.match((noBaseline as { detail: string }).detail, /before the request/);
	const noAfter = judged({ before: [] });
	assert.equal(noAfter.kind, "undriven");
	assert.match((noAfter as { detail: string }).detail, /after the request/);
	// A leak is still a leak whatever the effect says.
	assert.equal(
		judge("person", key, observation({ changedRows: ["grants"], effect: effect({ after: [], before: [] }) })).kind,
		"leak",
	);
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
		several_people: settingsB.several_people,
		is_admin: false,
		minimumLength: 15,
		object: "owner_password",
		sign_in_name: "bea",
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

test("a request over its limit is aborted and awaited; a write that lands after the abort is why the replay stops, not a reason to read on", { timeout: 5_000 }, async () => {
	let landed = 0;
	let notifyAccepted: (finishWrite: () => void) => void = () => assert.fail("acceptance promise was not initialized");
	const accepted = new Promise<() => void>((resolve) => {
		notifyAccepted = resolve;
	});
	const server = createServer((_request, response) => {
		notifyAccepted(() => {
			landed += 1;
			response.end("ok");
		});
	});
	const client = new AbortController();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	try {
		const pending = sendActorRequest(base, "/write", {}, { method: "POST", signal: client.signal });
		// Arm the guard after the server accepts the request, so startup time does not race it.
		const finishWrite = await Promise.race([
			accepted,
			pending.then(() => assert.fail("the request finished before the server accepted it")),
		]);
		const slow = await guarded(async (signal) => {
			const abort = () => client.abort(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
			try {
				return await pending;
			} finally {
				signal.removeEventListener("abort", abort);
			}
		}, 40);
		assert.equal(slow.kind, "timeout");
		assert.equal(slow.kind === "timeout" && slow.settled, true, "the aborted request has settled before the caller reads anything");
		assert.equal(landed, 0, "at the abort the write has not landed yet");
		finishWrite();
		assert.equal(landed, 1, "the write lands after the abort: the server does not stop a request the client dropped");
		// A request that ignores the abort is reported as not settled, never awaited for ever.
		const stuck = await guarded(() => new Promise<never>(() => {}), 20, 60);
		assert.deepEqual(stuck, { kind: "timeout", settled: false });
		assert.deepEqual(await guarded(() => Promise.resolve(7), 1000), { kind: "done", value: 7 });
		assert.deepEqual(await guarded(() => Promise.reject(new Error("reset")), 1000), { kind: "failed" });
	} finally {
		client.abort();
		await closeHttpServer(server);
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

// Use the same replay observer, with a refused-looking endpoint that really
// writes A's evidence. Quiescing maintenance must never hide a request write.
test("a refused B request that writes A's connector summary evidence is still a leak", async () => {
	assert.ok(seeded, "the replay seeded the world");
	const targets = seeded;
	const documentId = targets.ids.documentId;
	assert.ok(documentId, "the probe names A's document");
	const connectionId = world.people.A.connectionId;
	const db = openPersonalDb(world.backend);
	await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, [connectionId]);
	const [original] = await db.all(
		"SELECT display_name FROM connector_summary_evidence WHERE connector_instance_id = ?",
		[connectionId],
	);
	assert.ok(original, "the explicit reconciliation planted A's evidence row");
	const key = "AS DELETE /_ref/cimd-client-documents/:documentId";
	const target = `/_ref/cimd-client-documents/${documentId}`;
	let inject = false;
	let writes = 0;
	const stub = createServer(async (request, response) => {
		try {
			if (
				inject &&
				request.method === "DELETE" &&
				request.url === target &&
				request.headers.cookie === world.people.B.sessionCookie
			) {
				writes += await db.run(
					"UPDATE connector_summary_evidence SET display_name = ? WHERE connector_instance_id = ?",
					["changed by a refused B request", connectionId],
				);
			}
			response.statusCode = 404;
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ error: "not_found" }));
		} catch {
			response.statusCode = 500;
			response.end();
		}
	});
	await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
	try {
		const probe = () => driveRoutes({ ...world, asUrl: url }, [key], {
			admin: new Set(),
			public: new Set(),
			targets,
		});
		const clean = (await probe()).get(key);
		assert.ok(clean);
		assert.equal(judge("person", key, clean).kind, "refused");
		assert.deepEqual(clean.changedRows, []);
		inject = true;
		const observation = (await probe()).get(key);
		assert.ok(observation);
		assert.equal(observation.status, 404);
		assert.equal(writes, 1, "only the B request for A's real id planted a write");
		assert.ok(observation.changedRows?.some((row) => row.startsWith("connector_summary_evidence")));
		assert.equal(judge("person", key, observation).kind, "leak");
	} finally {
		await closeHttpServer(stub);
		await db.run("UPDATE connector_summary_evidence SET display_name = ? WHERE connector_instance_id = ?", [
			original.display_name,
			connectionId,
		]);
	}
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
		await closeHttpServer(stub);
	}
});
