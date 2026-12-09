// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A console page, route handler or server action that forwards the owner's session cookie to the authorization
 * server cannot be replayed without the Next.js runtime, so the access manifest settles it through the routes it
 * forwards to. The call walk, not the manifest, says which console entries do that (`sessionForwardKeys`). That is
 * only safe when the routes it forwards to are known and each has its own entry. This test keeps
 * `fixtures/people/console-session-forward-map.json` true:
 *
 *   - every console entry the walk finds forwarding the session has a map row, and every map row has an entry;
 *   - the map equals what the call graph reads from the console source today, so an action that starts calling a
 *     route not in the map fails here and names the route;
 *   - every route in the map has its own manifest entry, and none is itself a console entry;
 *   - every path the walk finds that no mounted route, console page or public file serves is in `reviewed` with a
 *     reason, and every `reviewed` path is still found.
 *
 * The walk is seeded with the routes the running server mounts, not with the manifest, so a console call to a route
 * that has no manifest row is still found. It then fails the "map lists exactly" check below (and the manifest
 * test fails on the missing row). A call whose path the analyzer cannot read statically appears as an `other` path,
 * which fails until a reviewer writes a reason.
 *
 * The analyzer's own rules are checked on small virtual sources so a change to it cannot quietly empty the map.
 */

import assert from "node:assert/strict";
import { before, test } from "node:test";

import { closeDb } from "../server/db.ts";
import { ForwardAnalyzer, pagePatternFor, routePatternFor, type SourceFiles } from "./helpers/people/console-forward.ts";
import {
	computeMap,
	type Computed,
	type StoredMap,
	loadManifestEntries,
	loadMap,
	sessionForwardKeys,
} from "./helpers/people/console-forward-map.ts";
import { serverRouteKeys } from "./helpers/people/inventory.ts";
import { type PeopleWorld, startPeopleWorld, unclaimedServerRoutes } from "./helpers/people/world.ts";

const REGENERATE = "regenerate with: node --import tsx test/helpers/people/console-forward-map.ts --write";

type Entries = Record<string, { result: string; code?: string }>;

/** Where the walk and the stored map disagree about the server routes an entry calls. */
function listedProblems(computed: Computed["routes"], stored: StoredMap["routes"]): string[] {
	const problems: string[] = [];
	for (const key of Object.keys(computed).sort()) {
		const now = computed[key] ?? [];
		const listed = stored[key] ?? [];
		const added = now.filter((route) => !listed.includes(route));
		const dropped = listed.filter((route) => !now.includes(route));
		if (added.length > 0)
			problems.push(`${key} now calls ${added.join(", ")}, which the map does not list; give each its own manifest entry, then ${REGENERATE}`);
		if (dropped.length > 0) problems.push(`${key} no longer calls ${dropped.join(", ")}; ${REGENERATE}`);
	}
	return problems;
}

/** A route an entry forwards to with no manifest entry, or one that is itself a console entry. */
function entryProblems(routes: StoredMap["routes"], entries: Entries): string[] {
	const problems: string[] = [];
	for (const [key, list] of Object.entries(routes)) {
		for (const route of list) {
			const entry = entries[route];
			if (!entry) problems.push(`${key} forwards to ${route}, which has no manifest entry`);
			else if (route.startsWith("console ")) problems.push(`${key} forwards to ${route}, which is itself a console entry`);
		}
	}
	return problems;
}

/**
 * A path the walk found that nothing serves, in neither `reviewed` (with a reason) nor `unread`; or a `reviewed` or
 * `unread` path the walk no longer finds, or one listed in both.
 */
function reviewedProblems(other: Computed["other"], stored: StoredMap): string[] {
	const { reviewed, unread } = stored;
	const problems: string[] = [];
	for (const [key, paths] of Object.entries(other))
		for (const path of paths) {
			const reason = reviewed[key]?.[path]?.trim();
			const listed = unread[key]?.includes(path) === true;
			if (!reason && !listed)
				problems.push(`${key} reaches ${path}, which no mounted route, console page or public file serves; review it and write why in \`reviewed\`, or leave it unread, then ${REGENERATE}`);
			if (reason && listed) problems.push(`${key} lists ${path} as both reviewed and unread; ${REGENERATE}`);
		}
	for (const [key, paths] of Object.entries(reviewed))
		for (const path of Object.keys(paths))
			if (!other[key]?.includes(path)) problems.push(`${key} lists reviewed path ${path}, which the walk no longer finds; ${REGENERATE}`);
	for (const [key, paths] of Object.entries(unread))
		for (const path of paths)
			if (!other[key]?.includes(path)) problems.push(`${key} lists unread path ${path}, which the walk no longer finds; ${REGENERATE}`);
	return problems;
}

let live: Computed;

before(async () => {
	// The same inventory the manifest test uses: the person world plus the unclaimed server's `/setup` routes.
	const unclaimed = serverRouteKeys(await unclaimedServerRoutes());
	closeDb();
	const world: PeopleWorld = await startPeopleWorld();
	try {
		live = computeMap([...new Set([...serverRouteKeys(world.server as never), ...unclaimed])]);
	} finally {
		await world.close();
	}
});

test("the forward map has a row for every entry the walk finds forwarding the session, and no other", () => {
	const wanted = sessionForwardKeys();
	const have = Object.keys(loadMap().routes).sort();
	assert.deepEqual(
		{ missing: wanted.filter((key) => !have.includes(key)), extra: have.filter((key) => !wanted.includes(key)) },
		{ extra: [], missing: [] },
		`the map and the manifest list different console entries; ${REGENERATE}`,
	);
});

test("each console entry forwards to exactly the routes the map lists, over the routes the server mounts", () => {
	assert.deepEqual(listedProblems(live.routes, loadMap().routes), []);
});

test("each console entry reaches exactly the session-attaching functions the map lists", () => {
	const stored = loadMap().sendSites;
	const problems: string[] = [];
	for (const key of Object.keys(live.sites).sort()) {
		const now = live.sites[key] ?? [];
		const listed = stored[key] ?? [];
		if (now.join("|") !== listed.join("|")) problems.push(`${key} now reaches ${JSON.stringify(now)}, the map lists ${JSON.stringify(listed)}; ${REGENERATE}`);
	}
	assert.deepEqual(problems, []);
});

test("every route a console entry forwards to has its own manifest entry", () => {
	assert.deepEqual(entryProblems(loadMap().routes, loadManifestEntries()), []);
});

test("every path the walk finds that nothing serves is reviewed with a reason or listed as unread", () => {
	assert.deepEqual(reviewedProblems(live.other, loadMap()), []);
});

// ── analyzer rules, on virtual sources ───────────────────────────────────────────────────────────

function analyzerOver(sources: Record<string, string>, routes: string[], pages: string[] = []): ForwardAnalyzer {
	const files: SourceFiles = {
		exists: (path) => path in sources,
		read: (path) => sources[path] as string,
	};
	return new ForwardAnalyzer(
		files,
		"/app/src",
		routes.map((key) => routePatternFor(key)).filter((pattern) => pattern !== null),
		pages.map((key) => pagePatternFor(key)).filter((pattern) => pattern !== null),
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

test("a call to the console's server fetch is a send at its call site, read like fetch", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `import { referenceFetch } from "./owner-token.ts";
export async function cancel(id: string) { return referenceFetch(\`\${getAsInternalUrl()}/owner/people/invites/\${id}/cancel\`, await withOwnerSessionCookie({})); }`,
			"/app/owner-token.ts": `export async function referenceFetch(input: string, init: RequestInit = {}) { return fetch(input, { ...init, headers: new Headers(init.headers) }); }`,
		},
		ROUTES,
	);
	const found = analyzer.targetsFrom("/app/a.ts", ["cancel"]);
	assert.deepEqual(found.routes, ["AS POST /owner/people/invites/:inviteId/cancel"]);
	assert.deepEqual(found.other, [], "the walk does not step into the console's server fetch");
});

test("a module constant handed to a wrapper by name is the path it holds", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `import { install } from "./client.ts";
export async function act() { return install(); }`,
			"/app/client.ts": `const INSTALL_PATH = "/owner/sessions/revoke-all";
async function send(path: string) { return fetch(\`\${getAsInternalUrl()}\${path}\`); }
export async function install() { return send(INSTALL_PATH); }`,
		},
		ROUTES,
	);
	assert.deepEqual(analyzer.routesFrom("/app/a.ts", ["act"]), ["AS POST /owner/sessions/revoke-all"]);
});

test("a destination the walk cannot read is left over beside one it can, and a call it cannot follow is too", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `import { send, other } from "./client.ts";
import { missing } from "./not-there.ts";
export async function act(url: string, path: string) {
	await send("/owner/sessions/revoke-all");
	await fetch(url, await withOwnerSessionCookie({}));
	await send(build(path));
	await other();
	await missing();
	const handlers: Record<string, () => void> = {};
	handlers["x"]();
}`,
			"/app/client.ts": `async function post(path: string) { return fetch(\`\${getAsInternalUrl()}\${path}\`, await withOwnerSessionCookie({})); }
export async function send(path: string) { return post(path); }
export async function other() { return import(somewhere); }`,
		},
		ROUTES,
	);
	const found = analyzer.targetsFrom("/app/a.ts", ["act"]);
	assert.deepEqual(found.routes, ["AS POST /owner/sessions/revoke-all"]);
	const text = found.other.join("\n");
	assert.match(text, /a fetch to an address the walk cannot read \(a\.ts#act\)|a fetch to an address the walk cannot read/);
	assert.match(text, /a path handed to send that the walk cannot read/);
	// An entry whose own argument names the path leaves the destination to the browser.
	assert.match(analyzerOver({ "/app/b.ts": `export async function act(path: string) { return fetch(\`\${getAsInternalUrl()}\${path}\`); }` }, ROUTES).targetsFrom("/app/b.ts", ["act"]).other.join(), /the caller chooses the path/);
	assert.match(text, /a call to missing, imported from a file the walk cannot find/);
	assert.match(text, /a dynamic import\(\) the walk does not follow/);
	assert.match(text, /a call through a computed property/);
});

test("a send the walk cannot read is open: an unknown destination, a Request, or a header source it cannot resolve", () => {
	const analyzer = analyzerOver(
		{
			"/app/src/a.ts": `import { transport, bearerOnly } from "./transport.ts";
import { headersFor } from "./headers.ts";
export async function act() { return transport(unknownUrl(), await headersFor()); }
export async function reads() { return bearerOnly(unknownUrl()); }`,
			"/app/src/headers.ts": `export async function headersFor() { return withOwnerSessionCookie({}); }`,
			"/app/src/transport.ts": `export async function transport(url: string, init: RequestInit) { return fetch(url, init); }
export async function bearerOnly(url: string) { return fetch(url, { headers: { Authorization: "Bearer x" } }); }`,
		},
		ROUTES,
	);
	// Unresolved is not proof of anonymous: a transport with an unknown destination is open whatever its headers, since the address may be a Request.
	assert.match(analyzer.targetsFrom("/app/src/a.ts", ["act"]).other.join("\n"), /a fetch to an address the walk cannot read.*\(transport\.ts#transport\)/);
	assert.match(analyzer.targetsFrom("/app/src/a.ts", ["reads"]).other.join("\n"), /a fetch to an address the walk cannot read.*\(transport\.ts#bearerOnly\)/);
	// With a readable address, only a header source the walk can read in full keeps an entry closed to this rule.
	const open = (call: string) =>
		analyzerOver({ "/app/src/t.ts": `export async function t(init: RequestInit, extra: HeadersInit, request: Request) { return ${call}; }` }, ROUTES)
			.targetsFrom("/app/src/t.ts", ["t"]).other.length > 0;
	const to = "`${getAsInternalUrl()}/owner/people`";
	assert.equal(open(`fetch(${to}, { ...init })`), true, "a spread of a parameter");
	assert.equal(open(`fetch(${to}, { headers: init.headers })`), true, "headers from a parameter");
	assert.equal(open(`fetch(${to}, { headers: extra })`), true, "headers held in a variable");
	assert.equal(open(`fetch(${to}, init)`), true, "options that are a parameter");
	assert.equal(open(`fetch(${to}, { headers: { [to]: 'x' } })`), true, "a computed key");
	assert.equal(open(`fetch(${to}, { headers: { ...extra } })`), true, "a spread of unknown headers");
	assert.equal(open(`fetch(request)`), true, "a prebuilt Request");
	assert.equal(open(`fetch(new Request(${to}, { headers: { Cookie: 'x' } }))`), true, "a Request built inline");
	assert.equal(open(`fetch(${to}, { method: 'GET', headers: { Accept: 'application/json', ...(init.method ? { a: 'b' } : {}) } })`), false, "a literal with a condition between literals");
	assert.equal(open(`fetch(${to}, { method: 'GET', headers: { Accept: 'application/json' } })`), false);
	assert.equal(open(`fetch(${to}, await withOwnerSessionCookie({ cache: 'no-store' }))`), false, "the session helper on a literal");
	assert.equal(open(`fetch(${to}, await withOwnerSessionCookie(init))`), true, "the session helper on a parameter");
	assert.equal(open(`fetch(${to})`), false);
	// `new Request(...)` anywhere in a reached function is a header carrier the walk does not read.
	assert.match(
		analyzerOver({ "/app/src/r.ts": "export async function t() { const r = new Request('http://x'); return fetch(`${getAsInternalUrl()}/owner/people`); }" }, ROUTES)
			.targetsFrom("/app/src/r.ts", ["t"]).other.join(),
		/a Request object built here/,
	);
});

test("a source line maps to the one send it holds, so a send that moves is a different site and an uncertain line names none", () => {
	const analyzer = analyzerOver(
		{
			"/app/src/c.ts": [
				"export async function first() {", // 1
				"  return 1;", // 2
				"}", // 3
				"export async function second() {", // 4
				"  await fetch(`${getAsInternalUrl()}/owner/people`, { headers: { cookie: x } });", // 5
				"  await fetch(`${getAsInternalUrl()}/owner/people`, { headers: { cookie: x } }); await fetch(`${getAsInternalUrl()}/owner/people`, { headers: { cookie: x } });", // 6
				"  return fetch(`${getAsInternalUrl()}/owner/people`, { headers: { cookie: x } });", // 7
				"}", // 8
			].join("\n"),
		},
		ROUTES,
	);
	assert.equal(analyzer.sendAt("/app/src/c.ts", 2), null, "a line with no fetch");
	assert.equal(analyzer.sendAt("/app/src/c.ts", 5), "c.ts#second@1");
	assert.equal(analyzer.sendAt("/app/src/c.ts", 7), "c.ts#second@4");
	assert.equal(analyzer.sendAt("/app/src/c.ts", 6), null, "two sends on one line are uncertain");
	assert.equal(analyzer.sendAt("/app/src/c.ts", 99), null);
	// Each fetch expression is its own site, so a function with several sends needs each one observed.
	assert.deepEqual(analyzer.targetsFrom("/app/src/c.ts", ["second"]).sites, ["c.ts#second@1", "c.ts#second@2", "c.ts#second@3", "c.ts#second@4"]);
});

test("a function that calls fetch with headers that may hold a session is a sending site, and an entry that reaches it names it", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `import { viaHelper } from "./helper.ts";
import { viaOwn } from "./own.ts";
export async function one() { return viaHelper(); }
export async function two() { return viaOwn(); }`,
			"/app/helper.ts": `export async function viaHelper() { return fetch(\`\${getAsInternalUrl()}/owner/sessions/revoke-all\`, await withOwnerSessionCookie({})); }`,
			"/app/own.ts": `export async function viaOwn() { return fetch(\`\${getAsInternalUrl()}/owner/sessions/revoke-all\`, { headers: { Cookie: "x" } }); }`,
		},
		ROUTES,
	);
	// The function that calls fetch is the site, whether the session comes from the shared helper or a literal Cookie key.
	assert.deepEqual(analyzer.targetsFrom("/app/a.ts", ["one"]).sites, ["../helper.ts#viaHelper@1"]);
	assert.deepEqual(analyzer.targetsFrom("/app/a.ts", ["two"]).sites, ["../own.ts#viaOwn@1"]);
	// A function that only builds a header, or that sends with no session, is not a site.
	const quiet = analyzerOver(
		{ "/app/a.ts": `export async function build() { return withOwnerSessionCookie({}); }
export async function plain() { return fetch(\`\${getAsInternalUrl()}/owner/people\`); }` },
		ROUTES,
	);
	assert.deepEqual(quiet.targetsFrom("/app/a.ts", ["build"]).sites, []);
	assert.deepEqual(quiet.targetsFrom("/app/a.ts", ["plain"]).sites, []);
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

test("a path built from a module constant and a caller's path is read as the whole path", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `import { owner } from "./client.ts";
export async function cancel(id: string) { return owner(\`/people/invites/\${id}/cancel\`); }`,
			"/app/client.ts": `const BASE = "/owner";
export async function owner(path: string) { return fetch(\`\${getAsInternalUrl()}\${BASE}\${path}\`); }`,
		},
		ROUTES,
	);
	assert.deepEqual(analyzer.targetsFrom("/app/a.ts", ["cancel"]), {
		other: [],
		routes: ["AS POST /owner/people/invites/:inviteId/cancel"],
		sites: [],
	});
});

test("a detail path with literal text between the constant and the id is a path, not a prefixed forwarder", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `const BASE = "/owner";
export async function show(id: string) { return fetch(\`\${getAsInternalUrl()}\${BASE}/people/\${id}\`); }`,
		},
		[...ROUTES, "AS GET /owner/people/:personId"],
	);
	assert.deepEqual(analyzer.routesFrom("/app/a.ts", ["show"]), ["AS GET /owner/people/:personId"]);
});

test("a path that ends in a value is read as the prefix and as the prefix plus one segment", () => {
	const analyzer = analyzerOver(
		{ "/app/a.ts": `export async function list(query: string) { return fetch(\`/owner/people\${query}\`); }` },
		ROUTES,
	);
	assert.deepEqual(analyzer.routesFrom("/app/a.ts", ["list"]), ["AS GET /owner/people"]);
});

test("a string that is compared with, not sent, is not a call", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `export async function check(path: string) {
  if (path === "/owner/not-served") return fetch("/owner/people");
  return path.startsWith("/owner/also-not-served");
}`,
		},
		ROUTES,
	);
	assert.deepEqual(analyzer.targetsFrom("/app/a.ts", ["check"]), { other: [], routes: ["AS GET /owner/people"], sites: [] });
});

// A console call to a route the server mounts that has no manifest row: the walk finds the route because it is seeded
// with the mounted routes, so `listedProblems` names it (the stored map cannot list it) and `entryProblems` names the
// missing manifest entry. The manifest inventory test fails on the same route from the other side.
test("a console call to a mounted route with no manifest row is found and fails", () => {
	const mounted = [...ROUTES, "AS POST /owner/people/brand-new"];
	const analyzer = analyzerOver(
		{ "/app/a.ts": `export async function act() { return fetch(\`\${getAsInternalUrl()}/owner/people/brand-new\`, { method: "POST" }); }` },
		mounted,
	);
	const found = analyzer.targetsFrom("/app/a.ts", ["act"]);
	assert.deepEqual(found.routes, ["AS POST /owner/people/brand-new"]);
	assert.deepEqual(listedProblems({ entry: found.routes }, { entry: [] }).length, 1);
	assert.deepEqual(entryProblems({ entry: found.routes }, { "AS GET /owner/people": { result: "refused" } }), [
		"entry forwards to AS POST /owner/people/brand-new, which has no manifest entry",
	]);
});

test("a call to a path nothing serves is left over, and stays a failure until it is reviewed with a reason", () => {
	const analyzer = analyzerOver(
		{ "/app/a.ts": `export async function act() { return fetch(\`\${getAsInternalUrl()}/owner/not-served\`); }` },
		ROUTES,
	);
	const found = analyzer.targetsFrom("/app/a.ts", ["act"]);
	assert.deepEqual(found, { other: ["/owner/not-served"], routes: [], sites: [] });
	const stored = (reviewed: StoredMap["reviewed"], unread: StoredMap["unread"] = {}): StoredMap => ({ sendSites: {}, reviewed, routes: {}, unread });
	assert.equal(reviewedProblems({ entry: found.other }, stored({})).length, 1);
	assert.equal(reviewedProblems({ entry: found.other }, stored({ entry: { "/owner/not-served": " " } })).length, 1);
	assert.deepEqual(reviewedProblems({ entry: found.other }, stored({ entry: { "/owner/not-served": "a dead link" } })), []);
	assert.equal(reviewedProblems({}, stored({ entry: { "/owner/not-served": "a dead link" } })).length, 1);
	// An unread path is recorded, not hidden: it must still be found, and cannot also be reviewed.
	assert.deepEqual(reviewedProblems({ entry: found.other }, stored({}, { entry: ["/owner/not-served"] })), []);
	assert.equal(reviewedProblems({}, stored({}, { entry: ["/owner/not-served"] })).length, 1);
	assert.equal(reviewedProblems({ entry: found.other }, stored({ entry: { "/owner/not-served": "a dead link" } }, { entry: ["/owner/not-served"] })).length, 1);
});

test("a call whose path the analyzer cannot read statically is left over, not skipped", () => {
	const analyzer = analyzerOver(
		{
			"/app/a.ts": `import { owner } from "./client.ts";
export async function act(path: string) { return owner(path); }`,
			"/app/client.ts": `const BASE = "/owner";
export async function owner(path: string) { return fetch(\`\${getAsInternalUrl()}\${BASE}\${path}\`); }`,
		},
		ROUTES,
	);
	assert.deepEqual(analyzer.targetsFrom("/app/a.ts", ["act"]).other, ["owner(<a path this analyzer cannot read>)"]);
});
