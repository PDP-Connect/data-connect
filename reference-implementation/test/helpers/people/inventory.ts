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
const CONSOLE_APP = join(RI_ROOT, "..", "apps", "console", "src", "app");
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

function exportedFunctionNames(source: string): string[] {
	const names = new Set<string>();
	for (const match of source.matchAll(
		/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gm,
	))
		names.add(match[1] as string);
	for (const match of source.matchAll(
		/^export\s+const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\(|function|[A-Za-z0-9_$]+\s*=>)/gm,
	))
		names.add(match[1] as string);
	return [...names];
}

export function consoleKeys(): { routes: string[]; actions: string[] } {
	const routes: string[] = [];
	const actions: string[] = [];
	walk(CONSOLE_APP, (file) => {
		const base = file.slice(file.lastIndexOf(sep) + 1);
		const rel = relative(CONSOLE_APP, file).split(sep).join("/");
		if (base === "page.tsx") {
			routes.push(`console page ${urlPathOf(file)}`);
		} else if (base === "route.ts") {
			const source = readFileSync(file, "utf8");
			const methods = HTTP_METHODS.filter((method) =>
				exportedFunctionNames(source).includes(method),
			);
			for (const method of methods)
				routes.push(`console route ${method} ${urlPathOf(file)}`);
		}
		if (/\.(ts|tsx)$/.test(base) && !base.endsWith(".test.ts")) {
			const source = readFileSync(file, "utf8");
			if (/^\s*["']use server["']/m.test(source.slice(0, 600))) {
				for (const name of exportedFunctionNames(source))
					actions.push(`console action ${rel}#${name}`);
			}
		}
	});
	return { actions: actions.sort(), routes: routes.sort() };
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
			if (/\bsetInterval\(/.test(source)) keys.add(`job interval ${rel}`);
			for (const match of source.matchAll(
				/(?:const|let)\s+([A-Za-z0-9_$]+)\s*=[^;]*?createBrowserSurfaceLeaseSweepTimer\(/g,
			)) {
				keys.add(`job timer ${rel}#${match[1]}`);
			}
		});
	}
	return [...keys].sort();
}
