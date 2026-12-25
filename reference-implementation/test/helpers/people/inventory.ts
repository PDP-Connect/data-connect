// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The generated list of everything a person could act through: every server
 * route, every console page, route handler and server action, and every
 * background job. `test/fixtures/people/access-manifest.json` must hold one
 * entry per key. Nothing here is hand-listed, so a new route or job cannot be
 * added without the manifest check failing.
 *
 *   server routes   the framework's own route table, read from the running
 *                   server (`__pdppRegisteredRoutes` on both listeners)
 *   console         a scan of `apps/console/src/app`: `page.tsx`, `route.ts`
 *                   (one key per exported HTTP method) and every exported
 *                   function of a `"use server"` file
 *   jobs            the server's own job handles (the `stop*`, `abort*` and
 *                   `*Done` keys on what `startServer` returns), every
 *                   `setInterval` site in server, runtime and lib source, and
 *                   every sweep timer built by `createBrowserSurfaceLeaseSweepTimer`
 *
 * Limit: a job that is neither a timer nor a returned handle (a one-off
 * `setTimeout` chain, say) is not found. Review adds it by hand.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const RI_ROOT = new URL("../../../", import.meta.url).pathname;
const CONSOLE_APP =
	process.env.PDPP_MUTATION_CONSOLE_APP ??
	join(RI_ROOT, "..", "apps", "console", "src", "app");
const HTTP_METHODS = [
	"GET",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
	"HEAD",
] as const;

export interface RegisteredRoute {
	readonly method: string;
	readonly readsThroughReadAuthority?: boolean;
	readonly url: string;
}

export interface ListeningServer {
	readonly asServer: {
		readonly __pdppRegisteredRoutes: readonly RegisteredRoute[];
	};
	readonly rsServer: {
		readonly __pdppRegisteredRoutes: readonly RegisteredRoute[];
	};
}

export function serverRouteKeys(server: ListeningServer): string[] {
	const keys = new Set<string>();
	for (const [listener, routes] of [
		["AS", server.asServer.__pdppRegisteredRoutes],
		["RS", server.rsServer.__pdppRegisteredRoutes],
	] as const) {
		for (const route of routes) {
			keys.add(`${listener} ${route.method} ${route.url}`);
		}
	}
	return [...keys].sort();
}

/** Routes whose middleware chain includes the read authority middleware, as `serverRouteKeys` names them. */
export function readAuthorityRouteKeys(server: ListeningServer): string[] {
	const keys = new Set<string>();
	for (const [listener, routes] of [
		["AS", server.asServer.__pdppRegisteredRoutes],
		["RS", server.rsServer.__pdppRegisteredRoutes],
	] as const) {
		for (const route of routes) {
			if (route.readsThroughReadAuthority)
				keys.add(`${listener} ${route.method} ${route.url}`);
		}
	}
	return [...keys].sort();
}

function walk(dir: string, visit: (path: string) => void): void {
	for (const name of readdirSync(dir).sort()) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, visit);
		else visit(path);
	}
}

/** `app/(console)/sources/[id]/page.tsx` -> `/sources/:id`. */
function urlPathOf(file: string): string {
	const segments = relative(CONSOLE_APP, file)
		.split(sep)
		.slice(0, -1)
		.filter((segment) => !(segment.startsWith("(") && segment.endsWith(")")))
		.map((segment) =>
			segment.replace(/^\[\.\.\.(.+)\]$/, "*$1").replace(/^\[(.+)\]$/, ":$1"),
		);
	return `/${segments.join("/")}`;
}

/**
 * Drops comment lines and block comments that start a line, so a mention in
 * prose is not a finding. A `/*` inside a string (a glob like "/v1/*path")
 * is left alone.
 */
function stripComments(source: string): string {
	return source
		.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
		.replace(/^[ \t]*\/\/.*$/gm, "");
}

/**
 * Every name a module exports, however it is spelled: declarations,
 * `export const A = ...`, destructured `export const { A, B } = ...`,
 * `export { local as GET }` and `export { GET } from "./x"`. A bare
 * `export * from` cannot be resolved here and throws, so it can never hide a
 * route.
 */
export function exportedNames(rawSource: string): string[] {
	const source = stripComments(rawSource);
	if (/^\s*export\s*\*\s*(?:as\s+\w+\s*)?from/m.test(source))
		throw new Error("export * cannot be enumerated: list the names explicitly");
	const names = new Set<string>();
	for (const match of source.matchAll(
		/^export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z0-9_$]+)/gm,
	))
		names.add(match[1] as string);
	for (const match of source.matchAll(
		/^export\s+(?:const|let|var)\s+([A-Za-z0-9_$]+)/gm,
	))
		names.add(match[1] as string);
	for (const match of source.matchAll(
		/^export\s+(?:const|let|var)\s*\{([^}]*)\}/gm,
	))
		for (const part of (match[1] as string).split(",")) {
			const name = part.split(":").pop()?.split("=")[0]?.trim();
			if (name) names.add(name);
		}
	for (const match of source.matchAll(/^export\s*\{([^}]*)\}/gm))
		for (const part of (match[1] as string).split(",")) {
			const name = part.trim().split(/\s+as\s+/).pop()?.trim();
			if (name) names.add(name);
		}
	return [...names];
}

/** Names of functions whose own body opens with a `"use server"` directive. */
export function inlineServerActionNames(rawSource: string): string[] {
	const source = stripComments(rawSource);
	const names = new Set<string>();
	for (const match of source.matchAll(
		/(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*["']use server["']/g,
	))
		names.add(match[1] as string);
	for (const match of source.matchAll(
		/(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\s*)?\([^)]*\)\s*(?::[^=>{]+)?(?:=>\s*)?\{\s*["']use server["']/g,
	))
		names.add(match[1] as string);
	return [...names];
}

export function consoleRouteMethods(source: string): string[] {
	const names = exportedNames(source);
	return HTTP_METHODS.filter((method) => names.includes(method));
}

export function consoleKeys(): { routes: string[]; actions: string[] } {
	const routes: string[] = [];
	const actions: string[] = [];
	walk(CONSOLE_APP, (file) => {
		const base = file.slice(file.lastIndexOf(sep) + 1);
		const rel = relative(CONSOLE_APP, file).split(sep).join("/");
		if (/^page\.(tsx|ts|jsx|js|mjs)$/.test(base)) {
			routes.push(`console page ${urlPathOf(file)}`);
		} else if (/^route\.(tsx|ts|jsx|js|mjs)$/.test(base)) {
			const source = readFileSync(file, "utf8");
			for (const method of consoleRouteMethods(source))
				routes.push(`console route ${method} ${urlPathOf(file)}`);
		}
		if (/\.(ts|tsx|js|jsx|mjs)$/.test(base) && !/\.test\.[a-z]+$/.test(base)) {
			const source = readFileSync(file, "utf8");
			if (/^\s*["']use server["']/m.test(source.slice(0, 600)))
				for (const name of exportedNames(source))
					actions.push(`console action ${rel}#${name}`);
			for (const name of inlineServerActionNames(source))
				actions.push(`console action ${rel}#${name}`);
		}
	});
	return { actions: [...new Set(actions)].sort(), routes: routes.sort() };
}

/**
 * Console route keys whose handler forwards the request to a server listener:
 * its file imports `src/app/reference-proxy.ts`, whichever of its functions it uses.
 */
export function consoleProxyKeys(): string[] {
	const keys: string[] = [];
	walk(CONSOLE_APP, (file) => {
		if (!/\/route\.(tsx|ts|jsx|js|mjs)$/.test(file.split(sep).join("/")))
			return;
		const source = readFileSync(file, "utf8");
		if (!/\bfrom\s+["'](?:[^"']*\/)?reference-proxy(?:\.ts)?["']/.test(stripComments(source))) return;
		for (const method of consoleRouteMethods(source))
			keys.push(`console route ${method} ${urlPathOf(file)}`);
	});
	return keys.sort();
}

/**
 * One name per `setInterval(` call: the variable it is assigned to, else the
 * function it sits in, else its position. Two calls never share a key. A call
 * through a timer the caller can replace (`setDispatchInterval(`, which
 * defaults to `globalThis.setInterval`) is the same job, so `set<Name>Interval(`
 * counts as well.
 */
export function intervalJobNames(rawSource: string): string[] {
	const source = stripComments(rawSource);
	const names: string[] = [];
	const seen = new Map<string, number>();
	for (const match of source.matchAll(/\bset(?:[A-Z][A-Za-z0-9]*)?Interval\(/g)) {
		const before = source.slice(0, match.index);
		const assigned = /([A-Za-z0-9_$.]+)\s*=\s*(?:globalThis\.)?$/.exec(before);
		let name = assigned?.[1]?.replace(/^this\./, "");
		if (!name) {
			const fns = [
				...before.matchAll(
					/(?:function\s+([A-Za-z0-9_$]+)|(?:const|let)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\()/g,
				),
			];
			const last = fns[fns.length - 1];
			name = (last?.[1] ?? last?.[2]) || `at-${names.length + 1}`;
		}
		const count = (seen.get(name) ?? 0) + 1;
		seen.set(name, count);
		names.push(count === 1 ? name : `${name}-${count}`);
	}
	return names;
}

const JOB_HANDLE_KEY = /^(stop[A-Z]|abort[A-Z]|schedulerManager$)|Done$/;

export function jobKeys(server: object): string[] {
	const keys = new Set<string>();
	for (const key of Object.keys(server)) {
		if (JOB_HANDLE_KEY.test(key)) keys.add(`job handle ${key}`);
	}
	for (const root of ["server", "runtime", "lib"]) {
		walk(join(RI_ROOT, root), (file) => {
			if (!file.endsWith(".ts") || file.endsWith(".test.ts")) return;
			const rel = relative(RI_ROOT, file).split(sep).join("/");
			const source = readFileSync(file, "utf8");
			for (const name of intervalJobNames(source))
				keys.add(`job interval ${rel}#${name}`);
			for (const match of source.matchAll(
				/(?:const|let)\s+([A-Za-z0-9_$]+)\s*=[^;]*?createBrowserSurfaceLeaseSweepTimer\(/g,
			)) {
				keys.add(`job timer ${rel}#${match[1]}`);
			}
		});
	}
	return [...keys].sort();
}
