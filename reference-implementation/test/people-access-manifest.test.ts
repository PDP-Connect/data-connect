// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The route and job inventory. Every server route, console page, route
 * handler, server action and background job is listed by a generator, and
 * `fixtures/people/access-manifest.json` must hold an entry for each with the
 * expected result when person B acts on person A's thing. A new route or job
 * with no entry fails here. An entry for something that no longer exists fails
 * too. Entries marked `evidence: "replayed"` are also replayed against the
 * running two-person world, so a `known_red` route that stops leaking, or a
 * `refused` route that stops refusing, fails until its entry is updated.
 * Evidence binder limits: it trusts an identifier anywhere in an assertion,
 * does not prove the assertion checks the response, misses runtime template
 * interpolation, does not treat string concatenation as one route, and DOES
 * walk into nested helper statements.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import ts from "typescript";

import { replayRoutes } from "./helpers/people/access-replay.ts";
import {
	consoleKeys,
	readAuthorityRouteKeys,
	consoleProxyKeys,
	jobKeys,
	serverRouteKeys,
} from "./helpers/people/inventory.ts";
import { closeDb } from "../server/db.ts";
import { loadPeopleTestManifest, type PeopleTestEntry } from "./helpers/people/known-red.ts";
import {
	type PeopleWorld,
	startPeopleWorld,
	unclaimedServerRoutes,
} from "./helpers/people/world.ts";

/** Who the route acts for. An admin route must never show another person's content. */
type RouteClass = "person" | "admin" | "public";

type Entry = {
	class?: RouteClass;
	/**
	 * How a server route reaches the read authority function (server/read-authority.ts).
	 * `function`: its middleware chain includes it, checked against the route table.
	 * `pending:S2` or `pending:S3`: it does not yet; the named slice converts it.
	 */
	readAuthority?: "function" | "pending:S2" | "pending:S3";
	/** A wildcard proxy's upstream: listener and path prefix whose routes have their own entries. */
	upstream?: string;
	/** An admin route on the resource server: `bearer` (owner bearer) or `session` (own sign-in). people-admin-gate.test.ts replays it. */
	adminGate?: "bearer" | "session";
} & (
	| {
			kind?: string;
			evidence?: string;
			note?: string;
			result: "refused";
			status: number;
	  }
	| {
			kind?: string;
			evidence?: string;
			reason: string;
			result: "not_applicable";
			status?: number;
	  }
	| {
			kind?: string;
			evidence?: string;
			note: string;
			result: "known_red";
			slice: string;
	  }
	| {
			kind?: string;
			evidence?: string;
			/** Why the route acts only on the caller's own rows. */
			reason: string;
			result: "green_guard";
			status?: number;
			/** The two-person test that proves it: a file under test/ and a test name in that file. */
			test: { file: string; name: string };
	  }
	| {
			kind?: string;
			evidence?: string;
			/** Why the route is believed to act only on the caller's own rows. No two-person test names it yet. */
			reason: string;
			result: "claimed_not_tested";
			status?: number;
	  }
	| {
			kind?: string;
			evidence?: string;
			question: string;
			result: "needs_decision";
	  }
	| {
			kind?: string;
			evidence?: string;
			/** What this admin route returns that names a person's content or use. */
			exposes: string;
			result: "conflict";
	  }
);

interface Manifest {
	entries: Record<string, Entry>;
	jobKinds: string[];
}

const manifest = JSON.parse(
	readFileSync(
		new URL("./fixtures/people/access-manifest.json", import.meta.url),
		"utf8",
	),
) as Manifest;

/**
 * The reviewed red budget. Adding a known_red, conflict or needs_decision
 * entry, or turning one into something else, changes these counts and fails
 * `the reviewed red budget holds` until a reviewer changes the numbers here.
 */
/** Tests for console state that belongs only to the signed-in person. */
const CONSOLE_SESSION_ISOLATION_TESTS = [
	"the console hands each person's request their own bearer when two people alternate",
	"the console hands B's request B's own bearer when B arrives while A's bearer is still being issued",
	"the console hands each person their own bearer when both arrive together after A's bearer is already kept",
	"P7-token-reveal-flow-is-private-to-the-person-who-started-it",
];
const PEOPLE_TEST_START = ["people", "Test"].join("");

const RED_BUDGET = { conflict: 0, known_red: 17, needs_decision: 0 };

/**
 * Entries that hold today. A route moves between these and the red budget only
 * with a reviewer's change to both numbers.
 */
const SETTLED_BUDGET = {
	claimed_not_tested: 14,

	green_guard: 256,
	not_applicable: 133,
	refused: 184,
};

/**
 * Server routes still waiting to go through the read authority function, by the
 * slice that converts them. Converting a route changes its entry and lowers
 * this number; a new route cannot start as pending without a reviewer raising it.
 */

const READ_AUTHORITY_BUDGET = { function: 158, "pending:S2": 86, "pending:S3": 4 };


let world: PeopleWorld;
let inventory: string[];

before(async () => {
	// The server mounts some routes only in one configuration (`/setup`, while
	// nobody has claimed the install), so the inventory is the union of the
	// person world and the throwaway unclaimed server.
	const unclaimedRoutes = serverRouteKeys(await unclaimedServerRoutes());
	closeDb();
	world = await startPeopleWorld();
	const console_ = consoleKeys();
	inventory = [
		...new Set([
			...serverRouteKeys(world.server as never),
			...unclaimedRoutes,
		]),
		...console_.routes,
		...console_.actions,
		...jobKeys(world.server),
		...manifest.jobKinds.map((kind) => `job kind ${kind}`),
	];
});

after(async () => {
	await world.close();
});

test("every route, console page and action, and job has a manifest entry, and no entry is stale", () => {
	const entries = new Set(Object.keys(manifest.entries));
	const found = new Set(inventory);
	const missing = [...found].filter((key) => !entries.has(key));
	const stale = [...entries].filter((key) => !found.has(key));
	assert.deepEqual(
		missing,
		[],
		"add these to test/fixtures/people/access-manifest.json (refused, not_applicable, known_red or needs_decision)",
	);
	assert.deepEqual(
		stale,
		[],
		"these manifest entries name something that no longer exists",
	);
});

test("every entry states its result with the field that result requires", () => {
	for (const [key, entry] of Object.entries(manifest.entries)) {
		switch (entry.result) {
			case "refused":
				assert.ok(
					Number.isInteger(entry.status),
					`${key}: refused needs a status`,
				);
				break;
			case "not_applicable":
				assert.ok(
					entry.reason.length > 10,
					`${key}: not_applicable needs a reason`,
				);
				break;
			case "known_red":
				assert.match(
					entry.slice,
					/^S[0-6]$/,
					`${key}: known_red needs the slice that fixes it`,
				);
				break;
			case "green_guard":
				assert.equal(
					entry.class,
					"person",
					`${key}: a green guard is a person route`,
				);
				assert.ok(
					entry.reason.length > 10,
					`${key}: green_guard needs the reason it acts only on the caller's own rows`,
				);
				break;
			case "claimed_not_tested":
				assert.equal(
					entry.class,
					"person",
					`${key}: a claimed route is a person route`,
				);
				assert.ok(
					entry.reason.length > 10,
					`${key}: claimed_not_tested needs the reason it is believed to act only on the caller's own rows`,
				);
				break;
			case "needs_decision":
				assert.ok(
					entry.question.length > 15 && !entry.question.includes("\n"),
					`${key}: needs_decision needs a one-line question`,
				);
				break;
			case "conflict":
				assert.equal(entry.class, "admin", `${key}: only admin routes conflict`);
				assert.ok(
					entry.exposes.length > 15 && !entry.exposes.includes("\n"),
					`${key}: conflict needs a one-line statement of what it exposes`,
				);
				break;
			default:
				assert.fail(`${key}: unknown result`);
		}
		if (entry.class !== undefined)
			assert.ok(
				["person", "admin", "public"].includes(entry.class),
				`${key}: class must be person, admin or public`,
			);
	}
});

test("every console proxy names an upstream whose routes are settled, or answers 404 because it has none", () => {
	const proxies = consoleProxyKeys();
	assert.ok(proxies.length >= 27, "the scan found too few console proxies");
	for (const key of proxies) {
		const entry = manifest.entries[key];
		assert.ok(entry, `${key}: no manifest entry`);
		if (entry.upstream === undefined) {
			assert.ok(
				entry.class === "public" || entry.result === "refused",
				`${key}: a proxy needs an upstream, class public, or a refused 404 for a missing upstream`,
			);
			if (entry.result === "refused")
				assert.equal(
					entry.status,
					404,
					`${key}: a proxy without an upstream route answers 404`,
				);
			continue;
		}
		const method = key.split(" ")[2];
		const path = key.split(" ")[3] as string;
		const exact = !(path.includes("*") || path.includes("["));
		const [listener, prefix] = (entry.upstream as string).split(" ");
		const upstream = Object.keys(manifest.entries).filter((candidate) => {
			const [l, m, template] = candidate.split(" ");
			return (
				l === listener &&
				(m === method || m === "*") &&
				(exact ? template === prefix : template?.startsWith(prefix as string))
			);
		});
		assert.ok(upstream.length > 0, `${key}: no ${entry.upstream} route for ${method}`);
		for (const candidate of upstream) {
			const result = manifest.entries[candidate]?.result;
			assert.ok(
				result !== "needs_decision" && result !== "conflict",
				`${key}: its upstream ${candidate} is still ${result}`,
			);
		}
	}
});

test("the reviewed red budget holds", () => {
	const count = (result: string) =>
		Object.values(manifest.entries).filter((entry) => entry.result === result)
			.length;
	assert.deepEqual(
		{
			conflict: count("conflict"),
			known_red: count("known_red"),
			needs_decision: count("needs_decision"),
		},
		RED_BUDGET,
		"the number of red entries changed: a reviewer must change RED_BUDGET in this file",
	);
});

test("the reviewed settled counts hold", () => {
	const count = (result: string) =>
		Object.values(manifest.entries).filter((entry) => entry.result === result)
			.length;
	assert.deepEqual(
		{
			claimed_not_tested: count("claimed_not_tested"),
			green_guard: count("green_guard"),
			not_applicable: count("not_applicable"),
			refused: count("refused"),
		},
		SETTLED_BUDGET,
		"the number of settled entries changed: a reviewer must change SETTLED_BUDGET in this file",
	);
});

test("each of the six background job kinds has an entry, and every job names its kind", () => {
	assert.deepEqual(manifest.jobKinds, [
		"sync",
		"schedule",
		"collector_upload",
		"webhook",
		"alert",
		"search_index",
		"person_purge",
	]);
	for (const kind of manifest.jobKinds) {
		assert.ok(
			manifest.entries[`job kind ${kind}`],
			`job kind ${kind} has no entry`,
		);
	}
	const allowed = new Set([
		...manifest.jobKinds,
		"install_maintenance",
		"live_stream",
	]);
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (key.startsWith("job "))
			assert.ok(
				entry.kind && allowed.has(entry.kind),
				`${key}: needs a kind from ${[...allowed].join(", ")}`,
			);
	}
});

test("replayed entries still behave as recorded when B acts on A's things", async () => {
	const replayedKeys = Object.entries(manifest.entries)
		.filter(
			([key, entry]) => entry.evidence === "replayed" && /^(AS|RS) /.test(key),
		)
		.map(([key]) => key);
	const results = await replayRoutes(world, replayedKeys);
	const problems: string[] = [];
	for (const key of replayedKeys) {
		const entry = manifest.entries[key] as Entry;
		const seen = results.get(key);
		if (!seen) {
			problems.push(`${key}: replay produced no result`);
			continue;
		}
		const ok2xx =
			typeof seen.status === "number" &&
			seen.status >= 200 &&
			seen.status < 300;
		// A GET that A's own call finds nothing for proves nothing about B.
		if (
			entry.evidence === "replayed" &&
			(entry.result === "green_guard" || entry.result === "refused") &&
			seen.ownStatus !== undefined
		) {
			if (seen.ownStatus < 200 || seen.ownStatus >= 300) {
				problems.push(
					`${key}: vacuous, A's own request answers ${seen.ownStatus}; use evidence "read" with the code that scopes it`,
				);
			} else if (entry.result === "green_guard" && seen.ownSaw.length === 0) {
				problems.push(
					`${key}: vacuous, A's own answer holds none of A's names, so B finding none proves nothing; seed A's row or use evidence "read"`,
				);
			}
		}
		switch (entry.result) {
			case "known_red":
				if (!((ok2xx && seen.leaked.length > 0) || seen.changedA)) {
					problems.push(
						`${key}: known_red no longer leaks or changes A's things (status ${seen.status}). ${entry.slice} fixed it: flip the entry.`,
					);
				}
				break;
			case "refused":
				if (
					seen.status !== entry.status ||
					seen.leaked.length > 0 ||
					seen.changedA
				) {
					problems.push(
						`${key}: expected refused ${entry.status}, got ${seen.status}${seen.leaked.length ? ` and leaked ${seen.leaked}` : ""}${seen.changedA ? " and changed A's things" : ""}`,
					);
				}
				break;
			case "green_guard":
			case "claimed_not_tested":
			case "not_applicable":
				// A request error or a server error proves nothing, so it is not accepted.
				if (
					seen.status === "error" ||
					seen.status >= 500 ||
					(entry.status !== undefined && seen.status !== entry.status)
				) {
					problems.push(
						`${key}: expected ${entry.status ?? "a non-error answer"}, got ${seen.status}`,
					);
				}
				if (seen.leaked.length > 0) {
					problems.push(`${key}: answered B with A's objects: ${seen.leaked}`);
				}
				if (seen.changedA) {
					problems.push(`${key}: changed A's things`);
				}
				break;
			default:
				break;
		}
	}
	assert.deepEqual(problems, []);
});

test("a server route that reads a person's data goes through the read authority function, and the manifest says so truthfully", () => {
	const usesFunction = new Set(readAuthorityRouteKeys(world.server as never));
	const problems: string[] = [];
	const counts: Record<string, number> = {};
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (!/^(AS|RS) /.test(key)) continue;
		const readsData =
			entry.class === "person" ||
			entry.class === "admin" ||
			entry.result === "known_red" ||
			entry.result === "claimed_not_tested" ||
			entry.result === "green_guard";
		if (!readsData) {
			if (entry.readAuthority !== undefined)
				problems.push(`${key}: reads no person data, so it needs no readAuthority`);
			if (usesFunction.has(key))
				problems.push(`${key}: uses the function but the manifest calls it data-free`);
			continue;
		}
		if (entry.readAuthority === undefined) {
			problems.push(`${key}: needs readAuthority (function, pending:S2 or pending:S3)`);
			continue;
		}
		counts[entry.readAuthority] = (counts[entry.readAuthority] ?? 0) + 1;
		if (entry.readAuthority === "function" && !usesFunction.has(key))
			problems.push(`${key}: claims the function but its middleware chain lacks readAuthorityMiddleware`);
		if (entry.readAuthority !== "function" && usesFunction.has(key))
			problems.push(`${key}: uses the function, so mark it readAuthority "function"`);
	}
	for (const key of usesFunction)
		if (!manifest.entries[key]) problems.push(`${key}: uses the function but has no manifest entry`);
	assert.deepEqual(problems, []);
	assert.deepEqual(
		[...usesFunction].sort(),
		[
		"AS DELETE /_ref/cimd-client-documents/:documentId",
		"AS DELETE /_ref/clients/:clientId/tokens/:tokenIdPublic",
		"AS DELETE /_ref/connections/:connectorInstanceId",
		"AS DELETE /_ref/connections/:connectorInstanceId/schedule",
		"AS DELETE /_ref/connectors/:connectorId/schedule",
		"AS DELETE /oauth/register/:clientId",
		"AS GET /_ref/approvals",
		"AS GET /_ref/approvals/:approvalId",
		"AS GET /_ref/approvals/:approvalId/outcome",
		"AS GET /_ref/cimd-client-documents",
		"AS GET /_ref/clients/:clientId/tokens",
		"AS GET /_ref/connections",
		"AS GET /_ref/connections/:connectorInstanceId",
		"AS GET /_ref/connections/:connectorInstanceId/setup-status",
		"AS GET /_ref/connector-instances",
		"AS GET /_ref/connector-instances/:connectorInstanceId",
		"AS GET /_ref/connectors",
		"AS GET /_ref/connectors/:connectorId",
		"AS GET /_ref/connectors/:connectorId/schedule",
		"AS GET /_ref/dataset/size",
		"AS GET /_ref/dataset/summary",
		"AS GET /_ref/dataset/summary/streams",
		"AS GET /_ref/dataset/top",
		"AS GET /_ref/deployment",
		"AS GET /_ref/event-subscriptions",
		"AS GET /_ref/event-subscriptions/:subscription_id",
		"AS GET /_ref/explore/records",
		"AS GET /_ref/explore/records/buckets",
		"AS GET /_ref/fleet-health",
		"AS GET /_ref/grant-packages",
		"AS GET /_ref/grant-packages/:id",
		"AS GET /_ref/grant-packages/:id/cumulative",
		"AS GET /_ref/grant-packages/count",
		"AS GET /_ref/grants",
		"AS GET /_ref/grants/:grantId/timeline",
		"AS GET /_ref/inbox/:runId",
		"AS GET /_ref/inbox/:runId.json",
		"AS GET /_ref/owner-live/:token/events",
		"AS GET /_ref/provider-app-config",
		"AS GET /_ref/records/timeline",
		"AS GET /_ref/records/version-stats",
		"AS GET /_ref/runs",
		"AS GET /_ref/runs/:runId",
		"AS GET /_ref/runs/:runId/timeline",
		"AS GET /_ref/schedules",
		"AS GET /_ref/search",
		"AS GET /_ref/sync-history",
		"AS GET /_ref/traces",
		"AS GET /_ref/traces/:traceId",
		"AS GET /consent",
		"AS GET /device",
		"AS GET /oauth/client-metadata/:id",
		"AS GET /owner/people",
		"AS GET /owner/people/first-invite",
		"AS GET /owner/people/invites",
		"AS GET /owner/provider/config",
		"AS PATCH /_ref/connections/:connectorInstanceId",
		"AS PATCH /oauth/register/:clientId",
		"AS POST /_ref/cimd-client-documents",
		"AS POST /_ref/connections/:connectorInstanceId/acknowledge-loss",
		"AS POST /_ref/connections/:connectorInstanceId/browser-profile/purge",
		"AS POST /_ref/connections/:connectorInstanceId/coverage-horizon",
		"AS POST /_ref/connections/:connectorInstanceId/pause",
		"AS POST /_ref/connections/:connectorInstanceId/reactivate",
		"AS POST /_ref/connections/:connectorInstanceId/reset-state",
		"AS POST /_ref/connections/:connectorInstanceId/resume",
		"AS POST /_ref/connections/:connectorInstanceId/revoke",
		"AS POST /_ref/connections/:connectorInstanceId/run",
		"AS POST /_ref/connections/:connectorInstanceId/schedule/pause",
		"AS POST /_ref/connections/:connectorInstanceId/schedule/resume",
		"AS POST /_ref/connections/:connectorInstanceId/search-index/:stream/park",
		"AS POST /_ref/connections/:connectorInstanceId/search-index/:stream/rearm",
		"AS POST /_ref/connections/:connectorInstanceId/static-secret-credential",
		"AS POST /_ref/connectors/:connectorId/run",
		"AS POST /_ref/connectors/:connectorId/schedule/pause",
		"AS POST /_ref/connectors/:connectorId/schedule/resume",
		"AS POST /_ref/dataset/size/rebuild",
		"AS POST /_ref/dataset/size/reconcile",
		"AS POST /_ref/dataset/summary/rebuild",
		"AS POST /_ref/dataset/summary/reconcile",
		"AS POST /_ref/dev/playground/session",
		"AS POST /_ref/event-subscriptions/:subscription_id/disable",
		"AS POST /_ref/grant-packages/:id/revoke",
		"AS POST /_ref/inbox/:runId/dismiss",
		"AS POST /_ref/inbox/:runId/respond",
		"AS POST /_ref/owner-live/sessions",
		"AS POST /_ref/provider-app-config",
		"AS POST /_ref/runs/:runId/cancel",
		"AS POST /_ref/runs/:runId/interaction",
		"AS POST /_ref/runs/:runId/run-interaction-stream",
		"AS POST /_ref/runs/:runId/run-interaction-stream/reach-failure",
		"AS POST /consent/approve",
		"AS POST /consent/deny",
		"AS POST /consent/review",
		"AS POST /device/approve",
		"AS POST /device/deny",
		"AS POST /oauth/owner_bearer",
		"AS POST /owner/people/:personId/access",
		"AS POST /owner/people/:personId/role",
		"AS POST /owner/people/first-invite",
		"AS POST /owner/people/invites",
		"AS POST /owner/people/invites/:inviteId/cancel",
		"AS POST /owner/provider/config",
		"AS POST /owner/provider/enable",
		"AS POST /owner/provider/test",
		"AS PUT /_ref/connections/:connectorInstanceId/schedule",
		"AS PUT /_ref/connectors/:connectorId/schedule",
		"RS GET /v1/owner/app-config",
		"RS GET /v1/owner/autostart",
		"RS GET /v1/owner/connector-install/local-sources",
		"RS GET /v1/owner/credential/reveal",
		"RS GET /v1/owner/reachability/catalog",
		"RS GET /v1/owner/reachability/drafts/:id",
		"RS GET /v1/owner/reachability/events",
		"RS GET /v1/owner/reachability/host-capabilities",
		"RS GET /v1/owner/reachability/host-settings",
		"RS GET /v1/owner/reachability/operations/:id",
		"RS GET /v1/owner/reachability/setup-operations/:id",
		"RS GET /v1/owner/reachability/state",
		"RS GET /v1/owner/reachability/state-paths",
		"RS GET /v1/owner/remote-access/config",
		"RS GET /v1/owner/remote-access/inspect",
		"RS GET /v1/owner/remote-access/inspect/:providerId",
		"RS POST /v1/owner/app-config",
		"RS POST /v1/owner/autostart",
		"RS POST /v1/owner/connector-install/install",
		"RS POST /v1/owner/connector-install/install-for-add",
		"RS POST /v1/owner/connector-install/local-sources/add",
		"RS POST /v1/owner/connector-install/local-sources/reload",
		"RS POST /v1/owner/connector-install/local-sources/remove",
		"RS POST /v1/owner/connector-install/local-sources/select",
		"RS POST /v1/owner/connector-install/uninstall",
		"RS POST /v1/owner/connector-install/update",
		"RS POST /v1/owner/reachability/drafts",
		"RS POST /v1/owner/reachability/drafts/:id/actions/:actionId",
		"RS POST /v1/owner/reachability/drafts/:id/clear/:actionId",
		"RS POST /v1/owner/reachability/drafts/:id/commit",
		"RS POST /v1/owner/reachability/drafts/:id/discard",
		"RS POST /v1/owner/reachability/drafts/:id/discard-if-stale",
		"RS POST /v1/owner/reachability/drafts/:id/review",
		"RS POST /v1/owner/reachability/host-settings",
		"RS POST /v1/owner/reachability/operations",
		"RS POST /v1/owner/reachability/operations/:id/reconcile",
		"RS POST /v1/owner/reachability/providers/:providerId/earlier-drafts/:draftId/discard",
		"RS POST /v1/owner/reachability/recovery/check",
		"RS POST /v1/owner/reachability/routes/:id/approve",
		"RS POST /v1/owner/reachability/routes/:id/check",
		"RS POST /v1/owner/reachability/routes/:id/review",
		"RS POST /v1/owner/reachability/routes/:id/stop",
		"RS POST /v1/owner/reachability/setup-operations/:id",
		"RS POST /v1/owner/reachability/setup-operations/:id/cancel",
		"RS POST /v1/owner/reachability/setup-operations/:id/handoff",
		"RS POST /v1/owner/reachability/setups",
		"RS POST /v1/owner/reachability/setups/adopt",
		"RS POST /v1/owner/reachability/setups/adopt-draft",
		"RS POST /v1/owner/reachability/state-paths/fix",
		"RS POST /v1/owner/remote-access/config",
		"RS POST /v1/owner/remote-access/console-port",
		],
		"the routes on the read authority function changed: a reviewer must update this list, and each new one needs its own two-person response test",
	);
	assert.deepEqual(
		{ function: 0, "pending:S2": 0, "pending:S3": 0, ...counts },
		READ_AUTHORITY_BUDGET,
		"the pending read-authority routes changed: a reviewer must change READ_AUTHORITY_BUDGET in this file",
	);
});

function isRegisteredGreenTest(file: string, entry: PeopleTestEntry | undefined): boolean {
	return entry?.status === "green_guard" && file === `test/${entry.file}`;
}

/** Find an asserted request to this route inside the named registered test. */
function citesRoute(source: string, name: string, route: string, allowPeopleTest = false): boolean {
	const file = ts.createSourceFile("evidence.ts", source, ts.ScriptTarget.Latest, true);
	const [, method, path] = route.split(" ");
	if (!path) return false;
	const pattern = new RegExp(
		path.split("/").map((part) => part.startsWith(":") ? "[^/\\s'\"`?]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/") + "(?=[\\s'\"`?]|$)",
	);
	let matches = false;
	function hasRequest(node: ts.Node): boolean {
		let found = false;
		function find(child: ts.Node): void {
			if (ts.isCallExpression(child)) {
				const fn = child.expression.getText(file);
				const isRequest = /(?:^|\.)(?:fetch|get|post|as|rs)$/.test(fn);
				let actualMethod = /(?:^|\.)post$/.test(fn) ? "POST" : "GET";
				for (const arg of child.arguments) {
					if (!ts.isObjectLiteralExpression(arg)) continue;
					for (const property of arg.properties) {
						if (ts.isPropertyAssignment(property) && property.name.getText(file) === "method")
							actualMethod = ts.isStringLiteral(property.initializer) ? property.initializer.text : "unknown";
					}
				}
				const hasPath = child.arguments.some((arg) =>
					(ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg) || ts.isTemplateExpression(arg)) && pattern.test(arg.getText(file)),
				);
				if (isRequest && method === actualMethod && hasPath) found = true;
			}
			ts.forEachChild(child, find);
		}
		find(node);
		return found;
	}
	function visit(node: ts.Node): void {
		if (!ts.isCallExpression(node)) {
			ts.forEachChild(node, visit);
			return;
		}
		const callee = node.expression.getText(file);
		if ((callee === "test" || (allowPeopleTest && callee === PEOPLE_TEST_START)) && node.arguments.length === 2 &&
			node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === name) {
			const callback = node.arguments.find((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
			if (!callback) return;
			const requests = new Set<string>();
			const assertions: ts.CallExpression[] = [];
			function inspect(child: ts.Node): void {
				if (ts.isVariableDeclaration(child) && ts.isIdentifier(child.name) && child.initializer && hasRequest(child.initializer)) requests.add(child.name.text);
				if (ts.isCallExpression(child) && child.expression.getText(file).startsWith("assert.")) assertions.push(child);
				ts.forEachChild(child, inspect);
			}
			inspect(callback);
			matches = assertions.some((assertion) => {
				let usesResponse = false;
				function findResponse(child: ts.Node): void {
					if (ts.isIdentifier(child) && requests.has(child.text)) usesResponse = true;
					ts.forEachChild(child, findResponse);
				}
				findResponse(assertion);
				return hasRequest(assertion) || usesResponse;
			});
			return;
		}
		ts.forEachChild(node, visit);
	}
	visit(file);
	return matches;
}

test("route citations require an assertion on the named test's request", () => {
	const source = `test("covers", async () => { const reply = await fetch("/owner/sessions"); assert.equal(reply.status, 200); });`;
	assert.equal(citesRoute(source, "covers", "AS GET /owner/sessions"), true);
	assert.equal(citesRoute(source, "covers", "AS GET /owner/password"), false);
	assert.equal(citesRoute(`test("covers", async () => { const reply = await fetch("/owner/sessions/extra"); assert.equal(reply.status, 200); });`, "covers", "AS GET /owner/sessions"), false);
	assert.equal(citesRoute(source, "covers", "AS POST /owner/sessions"), false);
	assert.equal(citesRoute(source, "other", "AS GET /owner/sessions"), false);
	assert.equal(citesRoute(`const x = "covers"; // /owner/sessions`, "covers", "AS GET /owner/sessions"), false);
	assert.equal(citesRoute(`test("covers", async () => { await fetch("/owner/sessions"); assert.equal(1, 1); });`, "covers", "AS GET /owner/sessions"), false);
	assert.equal(citesRoute(`test("covers", async () => { const reply = await fetch(url /* /owner/sessions */); assert.equal(reply.status, 200); });`, "covers", "AS GET /owner/sessions"), false);
	assert.equal(citesRoute(`test("covers", { skip: true }, async () => { assert.equal((await fetch("/owner/sessions")).status, 200); });`, "covers", "AS GET /owner/sessions"), false);
});

test("only a green People test registered to the cited file can supply route evidence", () => {
	const source = `${PEOPLE_TEST_START}("covers", async () => { const reply = await fetch("/owner/sessions"); assert.equal(reply.status, 200); });`;
	const route = "AS GET /owner/sessions";
	const file = "test/example.test.ts";
	const green: PeopleTestEntry = { file: "example.test.ts", reason: "Person-scoped evidence", slice: "S2", status: "green_guard" };
	const red: PeopleTestEntry = { ...green, status: "known_red", failsWith: "wrong person" };
	assert.equal(citesRoute(source, "covers", route, isRegisteredGreenTest(file, green)), true);
	assert.equal(citesRoute(source, "covers", route, isRegisteredGreenTest(file, red)), false);
	assert.equal(citesRoute(source, "covers", route, isRegisteredGreenTest(file, undefined)), false);
	assert.equal(citesRoute(source, "covers", route, isRegisteredGreenTest("test/other.test.ts", green)), false);
	assert.equal(citesRoute(source, "covers", "AS POST /owner/sessions", isRegisteredGreenTest(file, green)), false);
});

test("a green entry names a test that asserts a request to its route", () => {
	const isolationGreen = JSON.parse(
		readFileSync(new URL("./fixtures/people/server-expected-green.json", import.meta.url), "utf8"),
	) as Record<string, { key: string }[]>;
	const isolationKeys = new Set(Object.values(isolationGreen).flat().map((row) => row.key));
	const peopleTests = loadPeopleTestManifest();
	const problems: string[] = [];
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (entry.result !== "green_guard") continue;
		const named = (entry as { test?: { file?: string; name?: string } }).test;
		if (!named?.file || !named.name) {
			problems.push(`${key}: green names no test; name one, or mark it claimed_not_tested`);
			continue;
		}
		let text: string;
		try {
			text = readFileSync(new URL(`../${named.file}`, import.meta.url), "utf8");
		} catch {
			problems.push(`${key}: names ${named.file}, which does not exist`);
			continue;
		}
		// The manifest-driven isolation suite runs the named assertions for
		// its route keys, without duplicating literal requests in test source.
		if (
			named.file === "test/people-server-isolation.test.ts" &&
			text.includes(`test("${named.name}"`) &&
			isolationKeys.has(key)
		) {
			continue;
		}
		// A console entry names a two-person console-state test: a console module is not a route, so there is no request path to find.
		const registeredGreen = isRegisteredGreenTest(named.file, peopleTests[named.name]);
		if (
			key.startsWith("console ") &&
			named.file === "test/people-risks.test.ts" &&
			CONSOLE_SESSION_ISOLATION_TESTS.includes(named.name) &&
			(text.includes(`test("${named.name}"`) || (registeredGreen && new RegExp(`${PEOPLE_TEST_START}\\(\\s*"${named.name}"`).test(text)))
		) {
			continue;
		}
		if (!citesRoute(text, named.name, key, registeredGreen))
			problems.push(`${key}: ${named.file} does not assert a request to this route in test "${named.name}"`);
	}
	assert.deepEqual(problems, []);
});
