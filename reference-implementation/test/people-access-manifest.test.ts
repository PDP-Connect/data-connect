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
 * The `protocol_credential` check is a request-citation ratchet (see the comment where it runs): it keeps each
 * route's citation of a test that sends the request in place. The proof of whose data came back is the cited
 * two-person test, executed.
 * Evidence binder limits: it trusts an identifier anywhere in an assertion,
 * does not prove the assertion checks the response, misses runtime template
 * interpolation, does not treat string concatenation as one route, and DOES
 * walk into nested helper statements.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import ts from "typescript";

import { type Entry, loadManifest } from "./helpers/people/access-manifest.ts";
import { CANNOT_DRIVE_CODES } from "./helpers/people/generic-replay.ts";
import { requestsInTest, sendsAssertedRequest, testAssertsText } from "./helpers/people/request-cites.ts";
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

const manifest = loadManifest();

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

const RED_BUDGET = { conflict: 0, known_red: 0, needs_decision: 0 };

/**
 * Entries that hold today. A route moves between these and the red budget only
 * with a reviewer's change to both numbers.
 */
const SETTLED_BUDGET = {
	cannot_drive: 120,
	green_guard: 187,
	not_applicable: 106,
	refused: 192,
};

/** How many entries each class holds. A route cannot change class without a reviewer changing this. */
const CLASS_BUDGET = { admin: 84, person: 443, public: 78 };

/**
 * Entries the generic replay could not send a request to, by reason code. The
 * list is short, explicit and checked: a new `cannot_drive` entry needs a
 * reviewer to raise its count here, and its reason must be the code's text.
 */
const CANNOT_DRIVE_BUDGET: Record<string, number> = {
 "capability_token": 24,
 "console_session_forward": 71,
 "needs_app_managed_password": 2,
 "needs_credential_key": 1,
 "needs_csrf_form_token": 1,
 "needs_install_service": 4,
 "needs_installed_connector": 1,
 "needs_live_interaction": 10,
 "needs_mcp_session": 1,
 "needs_other_connector_kind": 2,
 "needs_unclaimed_install": 2,
 "protocol_credential": 1
};

/**
 * Server routes still waiting to go through the read authority function, by the
 * slice that converts them. Converting a route changes its entry and lowers
 * this number; a new route cannot start as pending without a reviewer raising it.
 */

const READ_AUTHORITY_BUDGET = { function: 166, "pending:S2": 150, "pending:S3": 4 };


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

/**
 * A request-citation ratchet, not a proof; see the comment in the test below. It holds for a `cannot_drive`
 * `protocol_credential` entry, and for any other entry that cites proof tests, so a route the replay now drives
 * keeps the citation of the two-person test that shows another person's artifact cannot reach it.
 */
function citedProofsHold(key: string, entry: Entry & { keyedBy?: string; proof?: { asserts: string[]; file: string; name: string }[]; reason: string }): void {
	// A request-citation ratchet, not a proof. A `protocol_credential` entry must say which key carries
	// the person and cite a test. This check shows only that each route cites a test that exists, sends a
	// request with this method and path and uses the answer in an assertion, and that each named `asserts`
	// snippet sits inside an assert in that test. It cannot show whose data came back: a status check
	// passes the first gate and an unrelated identity assertion passes the second.
	// The proof of whose data came back is the cited two-person test, executed (for the sign-in-by-code
	// routes: people-protocol-credentials.test.ts for the token, introspection and consent routes,
	// people-name-rule.test.ts for the pairing code, people-risks.test.ts for the enrollment code,
	// people-provider-auth-callback.test.ts for the provider callback).
	// Rule: every protocol_credential proof file must contain a test that acts as person B against
	// person A's resource, and that test must fail when the binding is broken. If a cited proof lacks
	// that, fix the proof, not this check.
	assert.ok(entry.keyedBy && entry.keyedBy.length > 30, `${key}: name the key that carries the person`);
	assert.ok(entry.reason.includes(entry.keyedBy), `${key}: the reason must state the key`);
	assert.ok(entry.proof?.length, `${key}: name the test that proves it`);
	for (const proof of entry.proof ?? []) {
		let text: string;
		try {
			text = readFileSync(new URL(`../${proof.file}`, import.meta.url), "utf8");
		} catch {
			assert.fail(`${key}: proof file ${proof.file} does not exist`);
		}
		assert.ok(requestsInTest(text, proof.name), `${proof.file} has no test titled "${proof.name}"`);
		assert.ok(
			sendsAssertedRequest(text, proof.name, key),
			`${key}: the test "${proof.name}" in ${proof.file} never sends a request to the route and asserts on the answer`,
		);
		assert.ok(proof.asserts.length > 0, `${key}: name what the proof asserts`);
		for (const snippet of proof.asserts) {
			assert.ok(
				testAssertsText(text, proof.name, snippet),
				`${key}: no assert call in "${proof.name}" holds \`${snippet}\`, the binding the entry names`,
			);
		}
		assert.ok(entry.reason.includes(proof.name), `${key}: the reason must name the proof "${proof.name}"`);
	}
}

/**
 * Routes the replay drives with a protocol artifact whose cross-person case only a cited test proves. The citation
 * check above validates a citation that is present; this list says which must stay present, so dropping `proof`
 * from one of them fails here, not silently.
 */
const MUST_KEEP_CITATION = [
	"AS GET /oauth/authorize",
	"AS GET /oauth/authorize/mcp-package",
	"AS POST /oauth/authorize/mcp-package",
	"AS POST /oauth/authorize/mcp-package/cancel",
	"AS POST /oauth/authorize/mcp-package/confirm",
	"AS POST /_ref/device-exporters/enroll",
	"AS POST /introspect",
	"AS POST /oauth/token",
	"AS POST /owner/desktop-pairings/redeem",
];

test("a route that is replayed with a protocol artifact keeps the citation of its cross-person proof", () => {
	for (const key of MUST_KEEP_CITATION) {
		const entry = manifest.entries[key] as { proof?: unknown[]; result?: string } | undefined;
		assert.ok(entry, `${key}: no manifest entry`);
		assert.ok(entry.proof && entry.proof.length > 0, `${key}: its citation of the two-person proof was removed`);
	}
});

test("every entry has a class, and states its result with the field that result requires", () => {
	for (const [key, entry] of Object.entries(manifest.entries)) {
		assert.ok(
			["person", "admin", "public"].includes(entry.class as string),
			`${key}: class is required and must be person, admin or public (choose person when unsure)`,
		);
		switch (entry.result) {
			case "refused":
				assert.ok(
					Number.isInteger(entry.status),
					`${key}: refused needs a status`,
				);
				assert.notEqual(entry.class, "public", `${key}: a public route has nothing to refuse`);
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
				assert.ok(entry.reads.length > 5, `${key}: known_red names the store it reads`);
				assert.ok(entry.note.length > 10, `${key}: known_red states what was observed`);
				assert.notEqual(entry.class, "public", `${key}: a route that leaks is not public`);
				break;
			case "green_guard":
				// A console entry proved at the seam may be an admin one: the server routes it calls are replayed under their own class.
				if (entry.evidence !== "seam")
					assert.equal(
						entry.class,
						"person",
						`${key}: a green guard is a person route`,
					);
				assert.ok(
					entry.reason.length > 10,
					`${key}: green_guard needs the reason it answers only the caller's own rows`,
				);
				break;
			case "cannot_drive": {
				const code = entry.code as keyof typeof CANNOT_DRIVE_CODES;
				assert.ok(
					code in CANNOT_DRIVE_CODES,
					`${key}: cannot_drive needs a code from CANNOT_DRIVE_CODES`,
				);
				assert.ok(
					entry.reason.startsWith(CANNOT_DRIVE_CODES[code]),
					`${key}: the reason must start with the text of code ${code}`,
				);
				if (code === "protocol_credential") citedProofsHold(key, entry);
				break;
			}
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
		// A route moved out of `cannot_drive` keeps the citation it carried.
		if (entry.result !== "cannot_drive" && (entry as { proof?: unknown }).proof !== undefined)
			citedProofsHold(key, entry as Parameters<typeof citedProofsHold>[1]);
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
			cannot_drive: count("cannot_drive"),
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

test("the class counts hold, and cannot_drive stays short and explicit", () => {
	const classes = { admin: 0, person: 0, public: 0 };
	const codes: Record<string, number> = {};
	for (const entry of Object.values(manifest.entries)) {
		classes[entry.class] += 1;
		if (entry.result === "cannot_drive")
			codes[entry.code] = (codes[entry.code] ?? 0) + 1;
	}
	assert.deepEqual(
		classes,
		CLASS_BUDGET,
		"the number of entries in a class changed: a reviewer must change CLASS_BUDGET in this file",
	);
	assert.deepEqual(
		Object.fromEntries(Object.entries(codes).sort()),
		CANNOT_DRIVE_BUDGET,
		"the cannot_drive entries changed: a reviewer must change CANNOT_DRIVE_BUDGET in this file",
	);
});

test("a server route that reads a person's data goes through the read authority function, and the manifest says so truthfully", () => {
	const usesFunction = new Set(readAuthorityRouteKeys(world.server as never));
	const problems: string[] = [];
	const counts: Record<string, number> = {};
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (!/^(AS|RS) /.test(key)) continue;
		const readsData = entry.class !== "public";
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
		"AS DELETE /_ref/web-push/subscriptions",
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
		"AS GET /_ref/web-push/subscriptions",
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
		"AS POST /_ref/web-push/subscriptions",
		"AS POST /_ref/web-push/test",
		"AS POST /consent/approve",
		"AS POST /consent/deny",
		"AS POST /consent/review",
		"AS POST /device/approve",
		"AS POST /device/deny",
		"AS POST /device/lookup",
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
		"RS GET /v1/owner/show-on-today",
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
		"RS POST /v1/owner/reachability/setups/abandon",
		"RS POST /v1/owner/reachability/setups/adopt",
		"RS POST /v1/owner/reachability/setups/adopt-draft",
		"RS POST /v1/owner/reachability/state-paths/fix",
		"RS POST /v1/owner/remote-access/config",
		"RS POST /v1/owner/remote-access/console-port",
		"RS POST /v1/owner/show-on-today",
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
		// A replayed green needs no named test: people-access-replay.test.ts sends
		// the request, and people-access-replay.test.ts checks the console seam. Only a green that names a test is held to that test.
		if (!named?.file || !named.name) {
			if (!["replayed", "seam"].includes((entry as { evidence?: string }).evidence ?? ""))
				problems.push(`${key}: green names no test and is not replayed`);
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

test("a proof counts only a request its test sends and asserts on", () => {
	const title = "a proof";
	const wrap = (body: string, before = "") => `${before}\ntest("${title}", async () => { ${body} });`;
	const sends = (source: string, route: string) => sendsAssertedRequest(source, title, route);
	const send = `async function send(p, i = {}) { return fetch(p, { method: i.method ?? (i.body !== undefined ? "POST" : "GET") }); }`;
	const post = "AS POST /oauth/token";
	assert.equal(sends(wrap(`const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(r.status, 200);`), post), true);
	// The wrong method, a path in a comment, an answer nothing asserts on, and another path do not count.
	assert.equal(sends(wrap(`const r = await fetch("/oauth/token"); assert.equal(r.status, 200);`), post), false);
	assert.equal(sends(wrap(`// fetch("/oauth/token", { method: "POST" })\nassert.equal(1, 1);`), post), false);
	assert.equal(sends(wrap(`const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(1, 1);`), post), false);
	assert.equal(sends(wrap(`const r = await fetch("/oauth/other", { method: "POST" }); assert.equal(r.status, 200);`), post), false);
	// A constant, a wrapper whose method comes from its argument, a loop over literal paths, and new URL(...).pathname.
	assert.equal(sends(wrap(`const u = "/oauth/token"; const r = await fetch(u, { method: "POST" }); assert.equal(r.status, 200);`), post), true);
	assert.equal(sends(wrap(`const r = await send("/oauth/token", { body: 1 }); assert.equal(r.status, 200);`, send), post), true);
	assert.equal(sends(wrap(`const r = await send("/oauth/token"); assert.equal(r.status, 200);`, send), post), false);
	assert.equal(sends(wrap(`for (const p of ["/a", "/oauth/token"]) { const r = await send2(p); assert.equal(r.status, 1); }`, `const send2 = (p) => fetch(p, { method: "POST" });`), post), true);
	assert.equal(sends(wrap(`const b = new URL("/oauth/token", base); const r = await fetch(b.pathname + b.search, { method: "POST" }); assert.equal(r.status, 1);`), post), true);
	// A request in a branch that cannot run, or in a callback nothing calls, is not sent.
	assert.equal(sends(wrap(`if (false) { const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(r.status, 1); }`), post), false);
	assert.equal(sends(wrap(`const on = false; if (on) { const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(r.status, 1); }`), post), false);
	assert.equal(sends(wrap(`const r = true ? 1 : await fetch("/oauth/token", { method: "POST" }); assert.equal(r, 1);`), post), false);
	assert.equal(sends(wrap(`const r = false && fetch("/oauth/token", { method: "POST" }); assert.equal(r, 1);`), post), false);
	assert.equal(sends(wrap(`register(async () => { const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(r.status, 1); });`), post), false);
	assert.equal(sends(wrap(`const unused = async () => { const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(r.status, 1); };`), post), false);
	// A callback its caller is known to run, an immediately invoked function and a branch that may run do count.
	assert.equal(sends(wrap(`await Promise.all([1].map(async () => { const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(r.status, 1); }));`), post), true);
	assert.equal(sends(wrap(`await (async () => { const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(r.status, 1); })();`), post), true);
	// A branch it cannot prove runs, is not cited: an unknown condition may skip it.
	assert.equal(sends(wrap(`if (flag()) { const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(r.status, 1); }`), post), false);
	// A request that must fail has no answer to assert on.
	assert.equal(sends(wrap(`await assert.rejects(() => fetch("/oauth/token", { method: "POST" }));`), post), false);
	// A name that is assigned again is read at its new value; a conditional assignment leaves both.
	assert.equal(sends(wrap(`let p = "/oauth/token"; p = "/oauth/other"; const r = await fetch(p, { method: "POST" }); assert.equal(r.status, 1);`), post), false);
	assert.equal(sends(wrap(`let p = "/oauth/other"; p = "/oauth/token"; const r = await fetch(p, { method: "POST" }); assert.equal(r.status, 1);`), post), true);
	// After an assignment on a branch it cannot decide, the name is not one value: neither path is cited.
	assert.equal(sends(wrap(`let p = "/oauth/other"; if (flag()) { p = "/oauth/token"; } const r = await fetch(p, { method: "POST" }); assert.equal(r.status, 1);`), post), false);
	assert.equal(sends(wrap(`let p = "/oauth/token"; if (flag()) { p = "/oauth/other"; } const r = await fetch(p, { method: "POST" }); assert.equal(r.status, 1);`), post), false);
	assert.equal(sends(wrap(`let p = "/oauth/token"; [1].forEach(() => { p = "/oauth/other"; }); const r = await fetch(p, { method: "POST" }); assert.equal(r.status, 1);`), post), false);
	assert.equal(sends(wrap(`let p = "/oauth/token"; unknown(() => { p = "/oauth/other"; }); const r = await fetch(p, { method: "POST" }); assert.equal(r.status, 1);`), post), false);
	assert.equal(sends(wrap(`const p = flag() ? "/oauth/token" : "/oauth/other"; const r = await fetch(p, { method: "POST" }); assert.equal(r.status, 1);`), post), false);
	assert.equal(sends(wrap(`let p = "/oauth/token"; p += "/x"; const r = await fetch(p, { method: "POST" }); assert.equal(r.status, 1);`), post), false);
	// The title may be a constant; another title is another test.
	assert.equal(sends(`const T = "a proof"; test(T, async () => { const r = await fetch("/x"); assert.equal(r.status, 1); });`, "AS GET /x"), true);
	assert.equal(sends(`test("other", async () => { const r = await fetch("/x"); assert.equal(r.status, 1); });`, "AS GET /x"), false);
	assert.equal(requestsInTest(`test("other", async () => {});`, title), null);
	// The named binding must be in an assert call, not a comment.
	assert.equal(testAssertsText(wrap(`assert.equal(seen.subject_id, B.subject);`), title, "seen.subject_id, B.subject"), true);
	assert.equal(testAssertsText(wrap(`// assert.equal(seen.subject_id, B.subject);`), title, "seen.subject_id, B.subject"), false);
});

test("a proof counts a request only where the walk can prove it runs", () => {
	const title = "a proof";
	const wrap = (body: string) => `test("${title}", async () => { ${body} });`;
	const sends = (body: string) => sendsAssertedRequest(wrap(body), title, "AS POST /oauth/token");
	const call = `const r = await fetch("/oauth/token", { method: "POST" }); assert.equal(r.status, 1);`;
	// A callback on an empty array never runs, however the array is named.
	assert.equal(sends(`[].forEach(async () => { ${call} });`), false);
	assert.equal(sends(`const none = []; await Promise.all(none.map(async () => { ${call} }));`), false);
	assert.equal(sends(`for (const p of []) { ${call} }`), false);
	// An array changed after it was written is no longer the literal.
	assert.equal(sends(`const list = ["a"]; list.pop(); list.forEach(() => { ${call} });`), false);
	assert.equal(sends(`const list = ["a"]; list.length = 0; for (const p of list) { ${call} }`), false);
	assert.equal(sends(`const list = ["a"]; list[0] = "b"; list.forEach(() => { ${call} });`), false);
	// A non-empty literal runs its callback and its loop body once for each item.
	assert.equal(sends(`["a"].forEach(() => { ${call} });`), true);
	assert.equal(sends(`for (const p of ["a", "b"]) { ${call} }`), true);
	// A list it cannot see, a loop it cannot bound and a callback it does not know may run zero times.
	assert.equal(sends(`for (const p of list()) { ${call} }`), false);
	assert.equal(sends(`while (more()) { ${call} }`), false);
	assert.equal(sends(`register(async () => { ${call} });`), false);
	assert.equal(sends(`setup().catch(async () => { ${call} });`), false);
	// A condition it cannot decide, in either branch or either side of a logical operator.
	assert.equal(sends(`if (flag()) { ${call} } else { ${call} }`), false);
	assert.equal(sends(`const ok = flag() && (await fetch("/oauth/token", { method: "POST" })); assert.equal(ok, 1);`), false);
	assert.equal(sends(`const ok = flag() || (await fetch("/oauth/token", { method: "POST" })); assert.equal(ok, 1);`), false);
	assert.equal(sends(`const ok = lookup() ?? (await fetch("/oauth/token", { method: "POST" })); assert.equal(ok, 1);`), false);
	assert.equal(sends(`switch (flag()) { case 1: ${call} }`), false);
	assert.equal(sends(`try { ${call} } catch (error) { ${call} }`), false);
	// Straight-line code, a branch decided by a constant, and a try with no catch run.
	assert.equal(sends(`const on = true; if (on) { ${call} }`), true);
	assert.equal(sends(`try { ${call} } finally { cleanup(); }`), true);
	// After code that may return, throw, break or continue, the rest may not run.
	assert.equal(sends(`if (flag()) { return; } ${call}`), false);
	assert.equal(sends(`if (flag()) { throw new Error("x"); } ${call}`), false);
	assert.equal(sends(`for (const p of ["a", "b"]) { if (flag()) { break; } } ${call}`), true);
	assert.equal(sends(`for (const p of ["a", "b"]) { if (flag()) { break; } ${call} }`), false);
	// An assertion that may not run does not read the answer.
	assert.equal(sends(`const r = await fetch("/oauth/token", { method: "POST" }); if (flag()) { assert.equal(r.status, 1); }`), false);
	assert.equal(sends(`const r = await fetch("/oauth/token", { method: "POST" }); if (false) { assert.equal(r.status, 1); }`), false);
	assert.equal(sends(`const r = await fetch("/oauth/token", { method: "POST" }); [].forEach(() => assert.equal(r.status, 1));`), false);
});

test("a request counts only as a plain call whose answer is bound with const and asserted through that const", () => {
	const title = "a proof";
	const sends = (body: string) => sendsAssertedRequest(`test("${title}", async () => { ${body} });`, title, "AS POST /oauth/token");
	const fetchIt = `fetch("/oauth/token", { method: "POST" })`;
	// The plain shape counts.
	assert.equal(sends(`const r = await ${fetchIt}; assert.equal(r.status, 1);`), true);
	assert.equal(sends(`const { status } = await ${fetchIt}; assert.equal(status, 1);`), true);
	assert.equal(sends(`const r = await client.post("/oauth/token", {}); assert.equal(r.status, 1);`), true);
	// A `?.` in the callee or the receiver: the call may send nothing.
	assert.equal(sends(`const r = await client?.post("/oauth/token", {}); assert.equal(r?.status, 1);`), false);
	assert.equal(sends(`const r = await client?.api.post("/oauth/token", {}); assert.equal(r.status, 1);`), false);
	assert.equal(sends(`const r = await (client?.api).post("/oauth/token", {}); assert.equal(r.status, 1);`), false);
	assert.equal(sends(`const r = await fetch?.("/oauth/token", { method: "POST" }); assert.equal(r.status, 1);`), false);
	assert.equal(sends(`const send = (p) => fetch(p, { method: "POST" }); const r = await send?.("/oauth/token"); assert.equal(r.status, 1);`), false);
	// A promise callback runs later, or not at all, and its request is not the answer a const holds.
	assert.equal(sends(`await ready().then(async () => { const r = await ${fetchIt}; assert.equal(r.status, 1); });`), false);
	assert.equal(sends(`await ready().catch(async () => { const r = await ${fetchIt}; assert.equal(r.status, 1); });`), false);
	assert.equal(sends(`await ready().finally(async () => { const r = await ${fetchIt}; assert.equal(r.status, 1); });`), false);
	assert.equal(sends(`const body = await ${fetchIt}.then((r) => r.json()); assert.equal(body.token, 1);`), false);
	// Only `const`: a name a later line may rebind is not the answer the assertion reads.
	assert.equal(sends(`let r = await ${fetchIt}; assert.equal(r.status, 1);`), false);
	assert.equal(sends(`var r = await ${fetchIt}; assert.equal(r.status, 1);`), false);
	assert.equal(sends(`let r = await ${fetchIt}; r = await other(); assert.equal(r.status, 1);`), false);
	// A namesake in another scope is not the bound name, before or after the assertion.
	assert.equal(sends(`const r = await ${fetchIt}; { const r = await other(); assert.equal(r.status, 1); }`), false);
	assert.equal(sends(`{ const r = await ${fetchIt}; } const r = await other(); assert.equal(r.status, 1);`), false);
	assert.equal(sends(`const r = await ${fetchIt}; [1].forEach((r) => { assert.equal(r, 1); });`), false);
	assert.equal(sends(`const r = await ${fetchIt}; assert.equal(other.r, 1);`), false);
	// The same name still counts in a nested scope that does not redeclare it.
	assert.equal(sends(`const r = await ${fetchIt}; { assert.equal(r.status, 1); }`), true);
	// A request inside the call that is bound is not the bound answer.
	assert.equal(sends(`const r = await wrap(await ${fetchIt}); assert.equal(r.status, 1);`), false);
	// An answer asserted inline holds no name and is not cited: bind it with const.
	assert.equal(sends(`assert.equal((await ${fetchIt}).status, 1);`), false);
});
