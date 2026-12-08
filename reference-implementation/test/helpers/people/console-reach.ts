// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What each console page, route handler and server action can reach, read from
 * the import graph, and the one console seam that decides whose data they
 * read: the owner bearer in `owner-token.ts`.
 *
 * A console entry cannot be sent a request here (it needs the Next.js
 * runtime). What can be driven is the seam every data call goes through:
 * `getOwnerToken()` in the console harness, as A and then as B. If B's request
 * is handed A's bearer, every entry whose import graph reaches `getOwnerToken`
 * reads A's data for B. If each person gets their own bearer, those entries
 * read their own.
 *
 * The graph follows static `import`/`export ... from` and dynamic `import()`
 * with a string argument, through relative paths and the `@/` alias. It skips
 * test files. A module counts as reaching the seam when its text names
 * `getOwnerToken` outside `owner-token.ts` itself, as reaching the server when
 * it names `fetch`, `getAsInternalUrl` or `getRsInternalUrl`, and as a proxy
 * when it names `proxyReferenceRequest` or `proxyReferenceCatchAll`. Only
 * identifiers in code count; a comment that mentions them does not.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import { ForwardAnalyzer, diskFiles } from "./console-forward.ts";
import { consoleKeys } from "./inventory.ts";
import { startConsoleHarness } from "./console-harness.ts";
import type { PeopleWorld } from "./world.ts";

const CONSOLE = resolve(
	new URL("../../../../apps/console", import.meta.url).pathname,
);
const APP = join(CONSOLE, "src", "app");

export interface Reach {
	/** The module graph names `getOwnerToken`: its data calls carry the console's owner bearer. */
	readonly bearer: boolean;
	/** The module graph calls a server listener at all. */
	readonly server: boolean;
	/** The route handler forwards the caller's own request. */
	readonly proxy: boolean;
	/** Server-looking paths named in code the entry imports. */
	readonly paths: readonly string[];
}

function resolveImport(from: string, spec: string): string | null {
	let base: string;
	if (spec.startsWith("@/")) base = join(CONSOLE, "src", spec.slice(2));
	else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
	else return null;
	for (const candidate of [
		base,
		`${base}.ts`,
		`${base}.tsx`,
		`${base}.js`,
		`${base}.mjs`,
		join(base, "index.ts"),
		join(base, "index.tsx"),
	]) {
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
	}
	return null;
}

interface Module {
	readonly imports: string[];
	/** Identifiers the module names in code (comments and strings do not count). */
	readonly bearer: boolean;
	readonly proxy: boolean;
	readonly server: boolean;
	/** Strings and template strings in code that look like a server path (`/_ref/runs/${id}` is `/_ref/runs/:x`). */
	readonly paths: string[];
}

const modules = new Map<string, Module>();

function load(file: string): Module {
	let found = modules.get(file);
	if (found) return found;
	const source = ts.createSourceFile(
		file,
		readFileSync(file, "utf8"),
		ts.ScriptTarget.Latest,
		true,
		file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const imports: string[] = [];
	let bearer = false;
	let proxy = false;
	let server = false;
	const paths: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			if (/^\/[A-Za-z_]/.test(node.text)) paths.push(node.text);
		} else if (ts.isTemplateExpression(node)) {
			const text = node.head.text + node.templateSpans.map((span) => `:x${span.literal.text}`).join("");
			if (/^\/[A-Za-z_]/.test(text)) paths.push(text);
		}
		if (ts.isIdentifier(node)) {
			if (node.text === "getOwnerToken") bearer = true;
			if (node.text === "getAsInternalUrl" || node.text === "getRsInternalUrl" || node.text === "fetch")
				server = true;
			if (node.text === "proxyReferenceRequest" || node.text === "proxyReferenceCatchAll")
				proxy = true;
		}
		if (
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const target = resolveImport(file, node.moduleSpecifier.text);
			if (target) imports.push(target);
		}
		if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteral(node.arguments[0])
		) {
			const target = resolveImport(file, node.arguments[0].text);
			if (target) imports.push(target);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	found = { bearer, imports, paths, proxy, server };
	modules.set(file, found);
	return found;
}

function closure(file: string): Set<string> {
	const seen = new Set<string>();
	const stack = [file];
	while (stack.length > 0) {
		const next = stack.pop() as string;
		if (seen.has(next)) continue;
		seen.add(next);
		for (const imported of load(next).imports) stack.push(imported);
	}
	return seen;
}

function urlPathOf(rel: string): string {
	const segments = rel
		.split("/")
		.slice(0, -1)
		.filter((segment) => !(segment.startsWith("(") && segment.endsWith(")")))
		.map((segment) =>
			segment.replace(/^\[\.\.\.(.+)\]$/, "*$1").replace(/^\[(.+)\]$/, ":$1"),
		);
	return `/${segments.join("/")}`;
}

function appFiles(): Map<string, string> {
	const files = new Map<string, string>();
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir)) {
			if (name === "node_modules" || name.startsWith(".")) continue;
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else files.set(relative(APP, path).split(sep).join("/"), path);
		}
	};
	walk(APP);
	return files;
}

/** The file that holds a console inventory key. */
function fileOf(key: string, files: Map<string, string>): string {
	if (key.startsWith("console action ")) {
		return join(APP, key.slice("console action ".length).split("#")[0] as string);
	}
	const match = /^console (page|route)(?: [A-Z]+)? (.*)$/.exec(key);
	if (!match) throw new Error(`not a console key: ${key}`);
	const kind = match[1] === "page" ? /^page\.[tj]sx?$/ : /^route\.[tj]sx?$/;
	for (const [rel, path] of files) {
		const base = rel.slice(rel.lastIndexOf("/") + 1);
		if (kind.test(base) && urlPathOf(rel) === match[2]) return path;
	}
	throw new Error(`no file for ${key}`);
}

/** The file an inventory key lives in, and the function it names (`null` for a page or a route handler). */
export function consoleEntry(key: string): { file: string; names: string[] | null } {
	const file = fileOf(key, appFiles());
	const name = key.startsWith("console action ") ? key.split("#")[1] : undefined;
	return { file, names: name ? [name] : null };
}

export const CONSOLE_ALIAS_ROOT = join(CONSOLE, "src");

/** Reach of every console page, route handler and server action in the inventory. */
export function consoleReach(): Map<string, Reach> {
	const files = appFiles();
	const inventory = consoleKeys();
	const out = new Map<string, Reach>();
	for (const key of [...inventory.routes, ...inventory.actions]) {
		let bearer = false;
		let server = false;
		let proxy = false;
		const paths = new Set<string>();
		for (const file of closure(fileOf(key, files))) {
			if (/\.test\.[a-z]+$/.test(file)) continue;
			const module = load(file);
			// owner-token.ts defines the seam; naming it there is not reaching it.
			if (module.bearer && !file.endsWith("lib/owner-token.ts")) bearer = true;
			if (module.server) server = true;
			if (module.proxy) proxy = true;
			for (const path of module.paths) paths.add(path);
		}
		out.set(key, { bearer, paths: [...paths].sort(), proxy, server });
	}
	return out;
}

export interface SeamObservation {
	/** B's console request was handed A's bearer. */
	readonly bHoldsAsBearer: boolean;
	/** The bearer B was handed reads A's records. */
	readonly bearerReadsA: boolean;
	/** The bearer B was handed reads B's own records. */
	readonly bearerReadsB: boolean;
}

/**
 * Whether the console hands B a bearer that reads A's records. That alone is
 * the leak: whether B's bearer is the same string as A's does not matter, a
 * separate bearer that reads both people's records gives B the same reach.
 */
export function seamLeaks(seam: Pick<SeamObservation, "bearerReadsA">): boolean {
	return seam.bearerReadsA;
}

/**
 * A's console request mints the owner bearer first; then B's console request
 * asks for one. Whatever B is handed is then used against both people's records.
 */
export async function driveConsoleSeam(
	world: PeopleWorld,
): Promise<SeamObservation> {
	const harness = await startConsoleHarness(world);
	const bearerA = await harness.asRequest("A", () =>
		harness.ownerToken.getOwnerToken(),
	);
	const bearerB = await harness.asRequest("B", () =>
		harness.ownerToken.getOwnerToken(),
	);
	const reads = async (connectionId: string, needle: string) => {
		const response = await fetch(
			`${world.rsUrl}/v1/streams/messages/records?connector_id=gmail&connector_instance_id=${connectionId}`,
			{ headers: { Authorization: `Bearer ${bearerB}` } },
		);
		return response.status === 200 && (await response.text()).includes(needle);
	};
	return {
		bHoldsAsBearer: bearerA === bearerB,
		bearerReadsA: await reads(world.people.A.connectionId, "private to a"),
		bearerReadsB: await reads(world.people.B.connectionId, "private to b"),
	};
}

/** One request a console function sent to the authorization or resource server, as the fetch boundary saw it. */
export interface ForwardedRequest {
	readonly origin: "AS" | "RS";
	readonly method: string;
	readonly path: string;
	/** The `Cookie` header it carried, or null when it carried none. */
	readonly cookie: string | null;
	/** The `Authorization` header it carried, or null. */
	readonly authorization: string | null;
	/** The `x-pdpp-csrf` header it carried, or null. */
	readonly csrfHeader: string | null;
	/**
	 * The console functions that ran to send it: the one that called `fetch`, and each one that set a `cookie` header
	 * on the headers it carried. Read from the call stacks at the moment each ran, not from a label.
	 */
	readonly sites: readonly string[];
}

/** What a driven call is known to send: where, with which method and path. The request that matches it is the evidence. */
export interface ExpectedRequest {
	readonly origin: "AS" | "RS";
	readonly method: string;
	readonly path: string;
}

export interface SessionForwardObservation {
	/** What the console sent to the servers while handling each person's requests, in order. */
	readonly sent: Record<"A" | "B", readonly ForwardedRequest[]>;
	/** The session cookie each person's browser holds. */
	readonly sessions: Record<"A" | "B", string>;
	/** The CSRF values the server issued to each person's own session during the drive. */
	readonly issuedCsrf: Record<"A" | "B", readonly string[]>;
	/** Each driven call, with the request each person's run sent that matched what it is known to send. */
	readonly operations: readonly { readonly expect: ExpectedRequest; readonly matched: Record<"A" | "B", readonly ForwardedRequest[]> }[];
}

/**
 * The sites the drive saw run, for both people, at the fetch boundary: a function counts only when it appears in the
 * recorded sites of a request that matched a driven call's expected origin, method and path, with a cookie, for A and for B.
 */
export function drivenSites(observation: SessionForwardObservation): Set<string> {
	const seen: Record<"A" | "B", Set<string>> = { A: new Set(), B: new Set() };
	for (const operation of observation.operations)
		for (const person of ["A", "B"] as const)
			for (const request of operation.matched[person]) for (const site of request.sites) seen[person].add(site);
	return new Set([...seen.A].filter((site) => seen.B.has(site)));
}

const OWN_COOKIE_NAMES = new Set(["pdpp_owner_session", "pdpp_owner_csrf"]);

function cookiePairs(header: string): { name: string; value: string }[] {
	return header
		.split(";")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const at = part.indexOf("=");
			return { name: part.slice(0, at), value: part.slice(at + 1) };
		});
}

/**
 * What the console's forwards sent that was not the caller's own: another person's session value anywhere in a
 * request, a cookie other than the session and its CSRF twin, a session pair that is not exactly one and the
 * caller's own, a CSRF pair that is not exactly one the server issued to the caller's own session (and the same
 * value in the `x-pdpp-csrf` header when it is sent), or a request with no cookie at all. Empty means every
 * forward carried the caller's own session and, when it carried one, its own CSRF twin.
 */
export function foreignForwards(observation: SessionForwardObservation): string[] {
	const problems: string[] = [];
	for (const person of ["A", "B"] as const) {
		const other = person === "A" ? "B" : "A";
		const own = cookiePairs(observation.sessions[person]);
		const foreign = [...cookiePairs(observation.sessions[other]).map((pair) => pair.value), ...observation.issuedCsrf[other]];
		for (const sent of observation.sent[person]) {
			const label = `${person}'s request ${sent.method} ${sent.path}`;
			// A request that carries only the owner bearer is not a session forward: the bearer seam settles it.
			if (sent.cookie === null && sent.authorization !== null) continue;
			if (sent.cookie === null) {
				problems.push(`${label} carried no cookie`);
				continue;
			}
			const pairs = cookiePairs(sent.cookie);
			const sessions = pairs.filter((pair) => pair.name === "pdpp_owner_session");
			const csrfs = pairs.filter((pair) => pair.name === "pdpp_owner_csrf");
			const ownSession = own.find((pair) => pair.name === "pdpp_owner_session")?.value;
			// Exactly one session pair, and it is the caller's own: a CSRF pair alone carries no person.
			if (sessions.length !== 1 || sessions[0]?.value !== ownSession)
				problems.push(`${label} did not carry exactly ${person}'s own session cookie`);
			// At most one CSRF pair, and it is one the server issued to the caller's own session; the header repeats it.
			if (csrfs.length > 1) problems.push(`${label} carried more than one CSRF cookie`);
			const csrf = csrfs[0]?.value;
			if (csrf !== undefined && !observation.issuedCsrf[person].includes(csrf))
				problems.push(`${label} carried a CSRF value the server did not issue to ${person}'s own session`);
			if (sent.csrfHeader !== null && sent.csrfHeader !== csrf)
				problems.push(`${label} sent an x-pdpp-csrf header that is not its CSRF cookie`);
			for (const pair of pairs)
				if (!OWN_COOKIE_NAMES.has(pair.name)) problems.push(`${label} carried the cookie ${pair.name}`);
			// A session forward carries the cookie and no bearer: a bearer on it is a second way to name a person.
			if (sent.authorization !== null) problems.push(`${label} also carried an Authorization header`);
			for (const value of foreign)
				if (value && `${sent.cookie} ${sent.authorization ?? ""} ${sent.csrfHeader ?? ""}`.includes(value))
					problems.push(`${label} carried ${other}'s session or CSRF value`);
		}
	}
	return problems;
}

const STACK_FRAME = /^\s*at (?:.*? \()?(.+?):(\d+):\d+\)?\s*$/;

/**
 * The console function a call stack is in: the innermost frame in the console's own source (not a test or harness
 * file), mapped to the top-level function that holds its line.
 */
export function consoleSiteOf(stack: string | undefined, unitAt: (file: string, line: number) => string | null): string | null {
	for (const line of (stack ?? "").split("\n")) {
		const frame = STACK_FRAME.exec(line);
		if (!frame) continue;
		const file = resolve((frame[1] as string).startsWith("file://") ? fileURLToPath(frame[1] as string) : (frame[1] as string));
		if (!file.startsWith(`${join(CONSOLE, "src")}${sep}`) || /\.(test|harness)\.[a-z]+$/.test(file)) continue;
		return unitAt(file, Number(frame[2]));
	}
	return null;
}

/**
 * The console functions that attach the caller's session to a request, one per place the console builds the
 * forward: the shared `withOwnerSessionCookie` helper (a dashboard check, a session action), and each client that
 * joins the session cookie with a CSRF token read from the server's login page. Each runs as A, then B, then A,
 * then B. At the fetch boundary every request to the servers is recorded with its origin, method, path and headers,
 * and with the console functions that ran to send it, read from the call stack of the `fetch` call and of each
 * `cookie` header set on the headers it carried. Nothing is stubbed: the console code and the server are the real
 * ones. Each call is one that changes nothing for a person: an id that names nothing, a stale revision, a wrong password.
 */
export async function driveSessionForward(world: PeopleWorld): Promise<SessionForwardObservation> {
	const harness = await startConsoleHarness(world);
	const analyzer = new ForwardAnalyzer(diskFiles, CONSOLE_ALIAS_ROOT, []);
	const load = async <T>(...segments: string[]): Promise<T> =>
		(await import(pathToFileURL(join(APP, "(console)", ...segments)).href)) as T;
	const { readDashboardOwnerSession } = harness.ownerToken as unknown as { readDashboardOwnerSession(): Promise<boolean> };
	const sessionActions = await load<{ revokeOwnerBearerAction(id: string): Promise<unknown> }>("settings", "owner-sessions-actions.ts");
	const installClient = await load<{ uninstallConnector(key: string): Promise<unknown> }>("lib", "connector-install-client.ts");
	const configClient = await load<{ patchAppConfig(patch: { field: "closeToTray"; value: boolean }, revision: string): Promise<unknown> }>("lib", "app-config-client.ts");
	const reachability = await load<{ forwardReachability(path: string, body?: Record<string, unknown>): Promise<unknown> }>("settings", "reachability-forward.ts");
	const accountScope = await load<{ readDashboardOwnerAccountScope(): Promise<unknown> }>("lib", "owner-account-scope.ts");
	const credentialClient = await load<{ revealOwnerCredential(): Promise<unknown> }>("lib", "owner-credential-client.ts");
	const quiet = async (run: () => Promise<unknown>) => {
		try {
			await run();
		} catch {
			// A refusal is an answer; what is observed is the request the console sent.
		}
	};
	const bearerId = `tok_${"x".repeat(43)}`;
	const operations: { expect: ExpectedRequest; run: () => Promise<unknown> }[] = [
		{ expect: { method: "GET", origin: "AS", path: "/owner/session" }, run: () => readDashboardOwnerSession() },
		{ expect: { method: "POST", origin: "AS", path: `/owner/bearers/${bearerId}/revoke` }, run: () => quiet(() => sessionActions.revokeOwnerBearerAction(bearerId)) },
		{ expect: { method: "POST", origin: "RS", path: "/v1/owner/recovery-kit/export" }, run: () => quiet(() => harness.exportRecoveryKitAction("not-the-owner-password")) },
		{ expect: { method: "POST", origin: "RS", path: "/v1/owner/connector-install/uninstall" }, run: () => quiet(() => installClient.uninstallConnector("no-such-connector")) },
		{ expect: { method: "POST", origin: "RS", path: "/v1/owner/app-config" }, run: () => quiet(() => configClient.patchAppConfig({ field: "closeToTray", value: false }, "no-such-revision")) },
		{ expect: { method: "POST", origin: "RS", path: "/v1/owner/reachability/host-settings" }, run: () => quiet(() => reachability.forwardReachability("/host-settings", { expectedRevision: "no-such-revision", mode: "off", port: null })) },
		{ expect: { method: "GET", origin: "AS", path: "/owner/sessions" }, run: () => quiet(() => accountScope.readDashboardOwnerAccountScope()) },
		{ expect: { method: "GET", origin: "RS", path: "/v1/owner/credential/reveal" }, run: () => quiet(() => credentialClient.revealOwnerCredential()) },
	];
	const sent: Record<"A" | "B", ForwardedRequest[]> = { A: [], B: [] };
	const issuedCsrf: Record<"A" | "B", string[]> = { A: [], B: [] };
	const matched = operations.map(() => ({ A: [] as ForwardedRequest[], B: [] as ForwardedRequest[] }));
	const unitAt = (file: string, line: number) => analyzer.unitAt(file, line);
	// The functions that set a `cookie` header on a Headers object, kept with the object so the fetch that sends it can name them.
	const builtBy = new WeakMap<object, Set<string>>();
	const RealHeaders = globalThis.Headers;
	const realSet = RealHeaders.prototype.set;
	const realAppend = RealHeaders.prototype.append;
	const note = (headers: Headers, name: string): void => {
		if (name.toLowerCase() !== "cookie") return;
		const site = consoleSiteOf(new Error().stack, unitAt);
		if (site) (builtBy.get(headers) ?? builtBy.set(headers, new Set()).get(headers))?.add(site);
	};
	class TrackedHeaders extends RealHeaders {
		constructor(init?: ConstructorParameters<typeof Headers>[0]) {
			super(init);
			// A copy keeps what built the original.
			const from = init && typeof init === "object" ? builtBy.get(init) : undefined;
			if (from) builtBy.set(this, new Set(from));
		}
	}
	const previousLimit = Error.stackTraceLimit;
	Error.stackTraceLimit = 40;
	const prototype = RealHeaders.prototype as unknown as Record<"set" | "append", unknown>;
	prototype.set = function (this: Headers, name: string, value: string) {
		note(this, name);
		return realSet.call(this, name, value);
	};
	prototype.append = function (this: Headers, name: string, value: string) {
		note(this, name);
		return realAppend.call(this, name, value);
	};
	globalThis.Headers = TrackedHeaders as typeof Headers;
	const realFetch = globalThis.fetch;
	let current: { person: "A" | "B"; operation: number } | null = null;
	const kindOf = (url: string): "AS" | "RS" | null => (url.startsWith(world.asUrl) ? "AS" : url.startsWith(world.rsUrl) ? "RS" : null);
	globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		const origin = kindOf(url);
		const here = current;
		if (!(here && origin)) return realFetch(input, init);
		const given = init?.headers ?? (input instanceof Request ? input.headers : undefined);
		const headers = new RealHeaders(given);
		const sites = new Set<string>();
		const caller = consoleSiteOf(new Error().stack, unitAt);
		if (caller) sites.add(caller);
		for (const site of (given && typeof given === "object" ? builtBy.get(given) : undefined) ?? []) sites.add(site);
		const request: ForwardedRequest = {
			authorization: headers.get("authorization"),
			cookie: headers.get("cookie"),
			csrfHeader: headers.get("x-pdpp-csrf"),
			method: (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(),
			origin,
			path: new URL(url).pathname,
			sites: [...sites].sort(),
		};
		sent[here.person].push(request);
		const expect = (operations[here.operation] as { expect: ExpectedRequest }).expect;
		if (request.cookie !== null && request.origin === expect.origin && request.method === expect.method && request.path === expect.path)
			(matched[here.operation] as Record<"A" | "B", ForwardedRequest[]>)[here.person].push(request);
		const response = await realFetch(input, init);
		for (const value of response.headers.getSetCookie?.() ?? []) {
			const csrf = /^pdpp_owner_csrf=([^;]+)/.exec(value)?.[1];
			if (csrf) issuedCsrf[here.person].push(csrf);
		}
		return response;
	}) as typeof fetch;
	try {
		for (const person of ["A", "B", "A", "B"] as const) {
			for (const [operation, entry] of operations.entries()) {
				current = { operation, person };
				await harness.asRequest(person, () => quiet(entry.run));
			}
		}
	} finally {
		current = null;
		globalThis.fetch = realFetch;
		globalThis.Headers = RealHeaders;
		prototype.set = realSet;
		prototype.append = realAppend;
		Error.stackTraceLimit = previousLimit;
	}
	return {
		issuedCsrf,
		operations: operations.map((operation, index) => ({ expect: operation.expect, matched: matched[index] as Record<"A" | "B", ForwardedRequest[]> })),
		sent,
		sessions: { A: world.people.A.sessionCookie, B: world.people.B.sessionCookie },
	};
}

/** The three forwards the drive exercises, by the server path each sends: all must be seen for both people. */
export const DRIVEN_FORWARD_PATHS = ["/owner/session", "/owner/bearers/", "/v1/owner/recovery-kit/export"] as const;

export interface SessionForwardFacts {
	/** The manifest entries of the routes this entry forwards to. */
	readonly targets: readonly { readonly key: string; readonly result: string; readonly evidence?: string | undefined }[];
	readonly cookieIsOwn: boolean;
	/** Things the walk found in the entry's code and could not place or follow: it may call a server route the map does not name. */
	readonly unread: readonly string[];
	/** The places this entry reaches that attach a session to a request (a function that builds a Cookie header). */
	readonly sites: readonly string[];
	/** The places the cookie check ran and saw carry only the caller's own session, for both people. */
	readonly driven: ReadonlySet<string>;
	/** The entry reaches the owner bearer, and B's bearer reads A's records. */
	readonly bearerLeaks: boolean;
}

/**
 * The result a console entry that forwards the caller's session cookie takes from what is observed, or why it
 * stays unproven. It is green when the forward carries only the caller's own cookie, the owner bearer it reaches
 * (if any) is B's own, and every route it forwards to is settled by a replay or a named test in an entry of its own. It never settles a
 * route nobody replayed.
 */
export function sessionForwardOutcome(
	facts: SessionForwardFacts,
): { result: "green_guard" } | { result: "cannot_drive"; unproven: string } {
	if (!facts.cookieIsOwn) return { result: "cannot_drive", unproven: "a forward carried a cookie that is not the caller's own" };
	if (facts.bearerLeaks) return { result: "cannot_drive", unproven: "the owner bearer it reaches reads A's records" };
	if (facts.unread.length > 0)
		return { result: "cannot_drive", unproven: `the walk cannot place or follow ${facts.unread.join(", ")}, so it may call a route the map does not name` };
	// The cookie check ran only some of the places that attach a session. An entry that reaches another one is not covered by it.
	const undriven = facts.sites.filter((site) => !facts.driven.has(site));
	if (undriven.length > 0)
		return { result: "cannot_drive", unproven: `it reaches ${undriven.join(", ")}, which attaches a session and which the cookie check did not run` };
	if (facts.targets.length === 0)
		return { result: "cannot_drive", unproven: "the call walk found no route it forwards to, so no entry carries the proof" };
	// Only an entry that a request or a named two-person test settled carries proof; one settled by reading code does not.
	const open = facts.targets.filter(
		(target) => !["refused", "green_guard", "not_applicable"].includes(target.result) || !["replayed", "isolation", "test"].includes(target.evidence ?? ""),
	);
	if (open.length > 0)
		return { result: "cannot_drive", unproven: `it forwards to ${open.map((target) => target.key).join(", ")}, which no replay settles` };
	return { result: "green_guard" };
}
