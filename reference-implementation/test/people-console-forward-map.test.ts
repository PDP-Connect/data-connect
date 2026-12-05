// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A console page, route handler or server action that forwards the owner's session cookie to the authorization
 * server cannot be replayed without the Next.js runtime, so the access manifest marks it `console_session_forward`.
 * That mark is only safe when the routes it forwards to are known and each has its own entry. This test keeps
 * `fixtures/people/console-session-forward-map.json` true:
 *
 *   - every `console_session_forward` entry has a map row, and every map row has an entry;
 *   - the map equals what the call graph reads from the console source today, so an action that starts calling a
 *     route not in the map fails here and names the route;
 *   - every route in the map has its own manifest entry, and none is itself a console entry.
 *
 * The analyzer's own rules are checked on small virtual sources so a change to it cannot quietly empty the map.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { ForwardAnalyzer, routePatternFor, type SourceFiles } from "./helpers/people/console-forward.ts";
import {
	computeMap,
	loadManifestEntries,
	loadMap,
	sessionForwardKeys,
} from "./helpers/people/console-forward-map.ts";

const REGENERATE = "regenerate with: node --import tsx test/helpers/people/console-forward-map.ts --write";

test("the forward map has a row for every console_session_forward entry and no other", () => {
	const wanted = sessionForwardKeys();
	const have = Object.keys(loadMap()).sort();
	assert.deepEqual(
		{ missing: wanted.filter((key) => !have.includes(key)), extra: have.filter((key) => !wanted.includes(key)) },
		{ extra: [], missing: [] },
		`the map and the manifest list different console entries; ${REGENERATE}`,
	);
});

test("each console entry forwards to exactly the routes the map lists", () => {
	const stored = loadMap();
	const computed = computeMap();
	const problems: string[] = [];
	for (const key of Object.keys(computed).sort()) {
		const now = computed[key] ?? [];
		const listed = stored[key] ?? [];
		const added = now.filter((route) => !listed.includes(route));
		const dropped = listed.filter((route) => !now.includes(route));
		if (added.length > 0)
			problems.push(`${key} now calls ${added.join(", ")}, which the map does not list; give each its own manifest entry, then ${REGENERATE}`);
		if (dropped.length > 0)
			problems.push(`${key} no longer calls ${dropped.join(", ")}; ${REGENERATE}`);
	}
	assert.deepEqual(problems, []);
});

test("every route a console entry forwards to has its own manifest entry", () => {
	const entries = loadManifestEntries();
	const problems: string[] = [];
	for (const [key, routes] of Object.entries(loadMap())) {
		for (const route of routes) {
			const entry = entries[route];
			if (!entry) problems.push(`${key} forwards to ${route}, which has no manifest entry`);
			else if (entry.code === "console_session_forward")
				problems.push(`${key} forwards to ${route}, which is itself a console entry`);
		}
	}
	assert.deepEqual(problems, []);
});

// ── analyzer rules, on virtual sources ───────────────────────────────────────────────────────────

function analyzerOver(sources: Record<string, string>, routes: string[]): ForwardAnalyzer {
	const files: SourceFiles = {
		exists: (path) => path in sources,
		read: (path) => sources[path] as string,
	};
	return new ForwardAnalyzer(
		files,
		"/app/src",
		routes.map((key) => routePatternFor(key)).filter((pattern) => pattern !== null),
	);
}

const ROUTES = [
	"AS POST /owner/people/invites/:inviteId/cancel",
	"AS GET /owner/people",
	"AS POST /owner/sessions/revoke-all",
];

test("a path handed to a wrapper that reaches fetch counts, through one wrapper", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `import { post } from "./client.ts";
export async function cancel(id: string) { return post(\`/owner/people/invites/\${id}/cancel\`); }`,
			"/app/client.ts": `async function send(path: string) { return fetch(\`\${getAsInternalUrl()}\${path}\`); }
export async function post(path: string) { return send(path); }`,
		},
		ROUTES,
	);
	assert.deepEqual(analyzer.routesFrom("/app/a.ts", ["cancel"]), ["AS POST /owner/people/invites/:inviteId/cancel"]);
});

test("a path in code that cannot make a server call is a link, not a forward", () => {
	const analyzer = analyzerOver(
		{ "/app/a.ts": `export function go() { return "/owner/people"; }` },
		ROUTES,
	);
	assert.deepEqual(analyzer.routesFrom("/app/a.ts", ["go"]), []);
});

test("an action reads only its own function, not its siblings in the same file", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `export async function one() { return fetch("/owner/people"); }
export async function two() { return fetch("/owner/sessions/revoke-all", { method: "POST" }); }`,
		},
		ROUTES,
	);
	assert.deepEqual(analyzer.routesFrom("/app/a.ts", ["one"]), ["AS GET /owner/people"]);
});

test("a page that only re-exports its implementation is read through the re-export", () => {
	const analyzer = analyzerOver(
		{
			"/app/page.ts": `export { default } from "./impl.ts";`,
			"/app/impl.ts": `export default async function Page() { return fetch("/owner/people"); }`,
		},
		ROUTES,
	);
	assert.deepEqual(analyzer.routesFrom("/app/page.ts", null), ["AS GET /owner/people"]);
});
