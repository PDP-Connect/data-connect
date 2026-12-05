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

import { loadManifest } from "./helpers/people/access-manifest.ts";
import { CANNOT_DRIVE_CODES } from "./helpers/people/generic-replay.ts";
import {
	consoleKeys,
	readAuthorityRouteKeys,
	consoleProxyKeys,
	jobKeys,
	serverRouteKeys,
} from "./helpers/people/inventory.ts";
import { closeDb } from "../server/db.ts";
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
const RED_BUDGET = { conflict: 0, known_red: 21, needs_decision: 0 };

/**
 * Entries that hold today. A route moves between these and the red budget only
 * with a reviewer's change to both numbers.
 */
const SETTLED_BUDGET = {
	cannot_drive: 245,
	green_guard: 70,
	not_applicable: 82,
	refused: 145,
	sign_in_proof: 21,
};

/** How many entries each class holds. A route cannot change class without a reviewer changing this. */
const CLASS_BUDGET = { admin: 77, person: 443, public: 64 };

/**
 * Entries the generic replay could not send a request to, by reason code. The
 * list is short, explicit and checked: a new `cannot_drive` entry needs a
 * reviewer to raise its count here, and its reason must be the code's text.
 */
const CANNOT_DRIVE_BUDGET: Record<string, number> = {
 "capability_token": 24,
 "console_other_server_path": 84,
 "console_session_forward": 63,
 "host_state_unavailable": 15,
 "control_sees_no_seed": 14,
 "needs_app_managed_password": 2,
 "needs_credential_key": 1,
 "needs_csrf_form_token": 1,
 "needs_install_service": 3,
 "needs_installed_connector": 1,
 "needs_live_interaction": 10,
 "needs_mcp_session": 2,
 "needs_other_connector_kind": 7,
 "needs_read_audit_events": 1,
 "needs_unclaimed_install": 1,
 "protocol_credential": 15,
 "webhook_signature": 1
};

/**
 * Server routes still waiting to go through the read authority function, by the
 * slice that converts them. Converting a route changes its entry and lowers
 * this number; a new route cannot start as pending without a reviewer raising it.
 */

const READ_AUTHORITY_BUDGET = { function: 98, "pending:S2": 161, "pending:S3": 61 };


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
			case "sign_in_proof":
				assert.ok(
					entry.reason.length > 10,
					`${key}: sign_in_proof needs a reason`,
				);
				assert.ok(key.startsWith("console "), `${key}: only a console entry is covered by the sign-in proof`);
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
			sign_in_proof: count("sign_in_proof"),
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
		"AS GET /_ref/records/timeline",
		"AS GET /_ref/records/version-stats",
		"AS GET /_ref/runs",
		"AS GET /_ref/runs/:runId",
		"AS GET /_ref/runs/:runId/timeline",
		"AS GET /_ref/schedules",
		"AS GET /_ref/search",
		"AS GET /_ref/traces",
		"AS GET /_ref/traces/:traceId",
		"AS GET /consent",
		"AS GET /device",
		"AS GET /oauth/client-metadata/:id",

		"AS GET /owner/people",

		"AS GET /owner/people/first-invite",
		"AS GET /owner/people/invites",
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
		"AS POST /_ref/event-subscriptions/:subscription_id/disable",
		"AS POST /_ref/grant-packages/:id/revoke",
		"AS POST /_ref/inbox/:runId/dismiss",
		"AS POST /_ref/inbox/:runId/respond",
		"AS POST /_ref/owner-live/sessions",
		"AS POST /_ref/runs/:runId/cancel",
		"AS POST /_ref/runs/:runId/interaction",
		"AS POST /_ref/runs/:runId/run-interaction-stream",
		"AS POST /_ref/runs/:runId/run-interaction-stream/reach-failure",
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
		"AS PUT /_ref/connections/:connectorInstanceId/schedule",
		"AS PUT /_ref/connectors/:connectorId/schedule",
		],
		"the routes on the read authority function changed: a reviewer must update this list, and each new one needs its own two-person response test",
	);
	assert.deepEqual(
		{ function: 0, "pending:S2": 0, "pending:S3": 0, ...counts },
		READ_AUTHORITY_BUDGET,
		"the pending read-authority routes changed: a reviewer must change READ_AUTHORITY_BUDGET in this file",
	);
});

/** Find an asserted request to this route inside the named registered test. */
function citesRoute(source: string, name: string, route: string): boolean {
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
		if (ts.isCallExpression(node) && node.expression.getText(file) === "test" && node.arguments.length === 2 &&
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

test("a green entry names a test that asserts a request to its route", () => {
	const isolationGreen = JSON.parse(
		readFileSync(new URL("./fixtures/people/server-expected-green.json", import.meta.url), "utf8"),
	) as Record<string, { key: string }[]>;
	const isolationKeys = new Set(Object.values(isolationGreen).flat().map((row) => row.key));
	const problems: string[] = [];
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (entry.result !== "green_guard") continue;
		const named = (entry as { test?: { file?: string; name?: string } }).test;
		// A replayed green needs no named test: people-access-replay.test.ts sends
		// the request. Only a green that names a test is held to that test.
		if (!named?.file || !named.name) {
			if ((entry as { evidence?: string }).evidence !== "replayed")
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
		if (!citesRoute(text, named.name, key))
			problems.push(`${key}: ${named.file} does not assert a request to this route in test "${named.name}"`);
	}
	assert.deepEqual(problems, []);
});
