// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The console session-forward map: for each console page, route handler or server action the call walk finds
 * forwarding the caller's session, the authorization-server routes it forwards to. Computed by `console-forward.ts`,
 * stored in `fixtures/people/console-session-forward-map.json` so a reviewer reads it, and checked by
 * `people-console-forward-map.test.ts`.
 *
 * Regenerate after a console change: `node --import tsx test/helpers/people/console-forward-map.ts --write`.
 */

import { readFileSync, writeFileSync } from "node:fs";

import { ForwardAnalyzer, diskFiles, pagePatternFor, routePatternFor } from "./console-forward.ts";
import { consoleKeys } from "./inventory.ts";
import { CONSOLE_ALIAS_ROOT, consoleEntry, consoleReach } from "./console-reach.ts";

const MANIFEST = new URL("../../fixtures/people/access-manifest.json", import.meta.url);
export const MAP_PATH = new URL("../../fixtures/people/console-session-forward-map.json", import.meta.url);

export type ForwardMap = Record<string, string[]>;

export interface ManifestRow {
	result: string;
	code?: string;
	evidence?: string;
}

export function loadManifestEntries(): Record<string, ManifestRow> {
	return (JSON.parse(readFileSync(MANIFEST, "utf8")) as { entries: Record<string, ManifestRow> }).entries;
}

/**
 * The console entries that forward the caller's own session to a server, read from the call walk and never from the
 * manifest, so an entry cannot leave itself out: every page, handler or action whose import graph calls a server and
 * is not a wildcard proxy (a proxy names its upstream instead). One that also reaches the owner bearer is in the list
 * too, because `getOwnerToken` itself asks the server to admit the caller's session before it hands out a bearer.
 */
export function sessionForwardKeys(): string[] {
	return [...consoleReach()]
		.filter(([, reach]) => reach.server && !reach.proxy)
		.map(([key]) => key)
		.sort();
}

/** Patterns for the server routes in `keys` (`AS GET /x`); the console's own pages and handlers are patterns too. */
export function serverRoutePatterns(keys: readonly string[]) {
	return keys.map(routePatternFor).filter((pattern): pattern is NonNullable<typeof pattern> => pattern !== null);
}

export interface Computed {
	/** Entry key to the server routes it forwards to. */
	routes: ForwardMap;
	/** Entry key to paths the walk found that no server route, console page or file serves. */
	other: ForwardMap;
	/** Entry key to the functions it reaches that call `fetch` with headers that may hold a session (a place a session is sent). */
	sites: ForwardMap;
}

/**
 * `serverRouteKeys` are the mounted routes: the test passes the running server's own list, so a route that is
 * mounted but has no manifest row is still found. The generator, which starts no server, passes the manifest's keys,
 * which the manifest test holds equal to the mounted routes.
 */
export function computeMap(serverRouteKeys: readonly string[] = Object.keys(loadManifestEntries())): Computed {
	const pages = consoleKeys()
		.routes.map(pagePatternFor)
		.filter((pattern): pattern is NonNullable<typeof pattern> => pattern !== null);
	const analyzer = new ForwardAnalyzer(diskFiles, CONSOLE_ALIAS_ROOT, serverRoutePatterns(serverRouteKeys), pages);
	const computed: Computed = { other: {}, routes: {}, sites: {} };
	for (const key of sessionForwardKeys()) {
		const { file, names } = consoleEntry(key);
		const found = analyzer.targetsFrom(file, names);
		computed.routes[key] = found.routes;
		computed.sites[key] = found.sites;
		if (found.other.length > 0) computed.other[key] = found.other;
	}
	return computed;
}

export interface StoredMap {
	routes: ForwardMap;
	/** Entry key to path to why the path is not a server call. */
	reviewed: Record<string, Record<string, string>>;
	/**
	 * Entry key to paths the walk found in the entry's code that no route, page or file serves and nobody has reviewed:
	 * most are the tail of a call whose base path the walk cannot read. The entry may call a server route it cannot
	 * name, so it stays unproven until each path is read and moved to `reviewed` with a reason, or to a mapped route.
	 */
	unread: ForwardMap;
	/** Entry key to the functions it reaches that send a request that may carry a session; each must be one the cookie check saw send exactly the caller's own. */
	sendSites: ForwardMap;
}

export function loadMap(): StoredMap {
	const stored = JSON.parse(readFileSync(MAP_PATH, "utf8")) as Partial<StoredMap>;
	return { reviewed: stored.reviewed ?? {}, routes: stored.routes ?? {}, unread: stored.unread ?? {}, sendSites: stored.sendSites ?? {} };
}

const DOC =
	"For each console page, route handler or server action the call walk finds forwarding the caller's session (see sessionForwardKeys in console-forward-map.ts): the authorization-server (and resource-server) routes it forwards to. The list is read from the console source by test/helpers/people/console-forward.ts, which follows calls from each entry through the functions it names (a path counts when its function, or a wrapper up to two calls down, reaches fetch) and reads the paths those functions hold as strings, templates and module constants. It does not follow data flow: a path built by a function it cannot read, a computed key or a value passed in from another module is not found. So an empty list or a short one is a reviewed classification of what the source shows, not proof that the entry makes no other network call. A path maps to every mounted route that serves it, so a method the entry never sends can appear. people-console-forward-map.test.ts fails when an entry calls a route that is not listed, when a listed route is no longer called, when a listed route has no manifest entry, and when the walk finds a path that no mounted route, console page or public file serves and that is in neither `reviewed` (with a reason) nor `unread` (an entry with an unread path stays unproven). Regenerate: node --import tsx test/helpers/people/console-forward-map.ts --write";

if (process.argv.includes("--write") && process.argv[1]?.endsWith("console-forward-map.ts")) {
	const computed = computeMap();
	const previous = loadMap().reviewed;
	const reviewed: StoredMap["reviewed"] = {};
	const unread: StoredMap["unread"] = {};
	for (const [key, paths] of Object.entries(computed.other)) {
		const kept = paths.filter((path) => previous[key]?.[path]?.trim());
		if (kept.length > 0) reviewed[key] = Object.fromEntries(kept.map((path) => [path, previous[key]?.[path] as string]));
		const rest = paths.filter((path) => !kept.includes(path));
		if (rest.length > 0) unread[key] = rest;
	}
	writeFileSync(MAP_PATH, `${JSON.stringify({ _doc: DOC, reviewed, routes: computed.routes, unread, sendSites: computed.sites }, null, "\t")}\n`);
}
