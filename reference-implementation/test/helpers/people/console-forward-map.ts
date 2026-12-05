// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The console_session_forward map: for each console page, route handler or server action the manifest marks
 * `console_session_forward`, the authorization-server routes it forwards to. Computed by `console-forward.ts`,
 * stored in `fixtures/people/console-session-forward-map.json` so a reviewer reads it, and checked by
 * `people-console-forward-map.test.ts`.
 *
 * Regenerate after a console change: `node --import tsx test/helpers/people/console-forward-map.ts --write`.
 */

import { readFileSync, writeFileSync } from "node:fs";

import { ForwardAnalyzer, diskFiles, routePatternFor } from "./console-forward.ts";
import { CONSOLE_ALIAS_ROOT, consoleEntry } from "./console-reach.ts";

const MANIFEST = new URL("../../fixtures/people/access-manifest.json", import.meta.url);
export const MAP_PATH = new URL("../../fixtures/people/console-session-forward-map.json", import.meta.url);

export type ForwardMap = Record<string, string[]>;

export function loadManifestEntries(): Record<string, { result: string; code?: string }> {
	return (JSON.parse(readFileSync(MANIFEST, "utf8")) as { entries: Record<string, { result: string; code?: string }> }).entries;
}

export function sessionForwardKeys(entries = loadManifestEntries()): string[] {
	return Object.entries(entries)
		.filter(([, entry]) => entry.code === "console_session_forward")
		.map(([key]) => key)
		.sort();
}

export function serverRoutePatterns(entries = loadManifestEntries()) {
	return Object.keys(entries)
		.map(routePatternFor)
		.filter((pattern): pattern is NonNullable<typeof pattern> => pattern !== null);
}

export function computeMap(): ForwardMap {
	const entries = loadManifestEntries();
	const analyzer = new ForwardAnalyzer(diskFiles, CONSOLE_ALIAS_ROOT, serverRoutePatterns(entries));
	const map: ForwardMap = {};
	for (const key of sessionForwardKeys(entries)) {
		const { file, names } = consoleEntry(key);
		map[key] = analyzer.routesFrom(file, names);
	}
	return map;
}

export function loadMap(): ForwardMap {
	return (JSON.parse(readFileSync(MAP_PATH, "utf8")) as { routes: ForwardMap }).routes;
}

const DOC =
	"For each console page, route handler or server action the access manifest marks console_session_forward: the authorization-server (and resource-server) routes it forwards to, read from its call graph by test/helpers/people/console-forward.ts. A path maps to every manifest route that serves it, so a method the action never sends can appear. Each route listed has its own manifest entry; people-console-forward-map.test.ts fails when an entry calls a route that is not listed, when a listed route is no longer called, and when a listed route has no settled entry. Regenerate: node --import tsx test/helpers/people/console-forward-map.ts --write";

if (process.argv.includes("--write") && process.argv[1]?.endsWith("console-forward-map.ts")) {
	writeFileSync(MAP_PATH, `${JSON.stringify({ _doc: DOC, routes: computeMap() }, null, "\t")}\n`);
}
