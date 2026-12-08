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

/** Which server a URL names: by equality of its parsed origin, never by prefix (`http://host:1234.evil` is neither). */
export function serverOf(url: string, asUrl: string, rsUrl: string): "AS" | "RS" | null {
	try {
		const origin = new URL(url).origin;
		return origin === new URL(asUrl).origin ? "AS" : origin === new URL(rsUrl).origin ? "RS" : null;
	} catch {
		return null;
	}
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
	 * The send that called `fetch` (`file#function@n`: the innermost console frame of the call, matched to the one `fetch`
	 * expression on its line), or null when the call was not made with a plain address (a `Request` object is never
	 * credited), the frame is not in the console's source, or the line does not name exactly one send.
	 */
	readonly site: string | null;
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
	/** The session cookie each person's browser holds, as issued at login. */
	readonly sessions: Record<"A" | "B", string>;
	/** The CSRF values the server issued during the drive, to whichever caller asked: the server does not bind one to a session. */
	readonly issuedCsrf: readonly string[];
	/**
	 * Each driven call. `entry` is the manifest entry the call runs (null for a library function that is no entry),
	 * `expect` the request it is known to send, and `requests` every request each person's run of it sent to the servers.
	 */
	readonly operations: readonly {
		readonly entry: string | null;
		readonly expect: ExpectedRequest;
		readonly requests: Record<"A" | "B", readonly ForwardedRequest[]>;
	}[];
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
 * Why one request does not carry exactly its caller's own session: no cookie, a session pair that is not exactly one
 * and the caller's own value as issued at login, another person's session value anywhere, a cookie other than the
 * session and a CSRF pair, an Authorization header, more than one CSRF pair, a CSRF value the server did not issue
 * during the drive, or an `x-pdpp-csrf` header that is not the CSRF cookie. The CSRF claim is only that: the server
 * issues the value to whoever asks and does not bind it to a session, so a value is not tied to a person.
 */
function sessionProblems(request: ForwardedRequest, person: "A" | "B", observation: SessionForwardObservation): string[] {
	const label = `${person}'s request ${request.method} ${request.path}`;
	if (request.cookie === null) return [`${label} carried no cookie`];
	const other = person === "A" ? "B" : "A";
	const problems: string[] = [];
	const pairs = cookiePairs(request.cookie);
	const sessions = pairs.filter((pair) => pair.name === "pdpp_owner_session");
	const csrfs = pairs.filter((pair) => pair.name === "pdpp_owner_csrf");
	const ownSession = cookiePairs(observation.sessions[person]).find((pair) => pair.name === "pdpp_owner_session")?.value;
	if (sessions.length !== 1 || sessions[0]?.value !== ownSession) problems.push(`${label} did not carry exactly ${person}'s own session cookie`);
	if (csrfs.length > 1) problems.push(`${label} carried more than one CSRF cookie`);
	const csrf = csrfs[0]?.value;
	if (csrf !== undefined && !observation.issuedCsrf.includes(csrf)) problems.push(`${label} carried a CSRF value the server did not issue`);
	if (request.csrfHeader !== null && request.csrfHeader !== csrf) problems.push(`${label} sent an x-pdpp-csrf header that is not its CSRF cookie`);
	for (const pair of pairs) if (!OWN_COOKIE_NAMES.has(pair.name)) problems.push(`${label} carried the cookie ${pair.name}`);
	if (request.authorization !== null) problems.push(`${label} also carried an Authorization header`);
	const foreign = cookiePairs(observation.sessions[other]).find((pair) => pair.name === "pdpp_owner_session")?.value;
	if (foreign && `${request.cookie} ${request.authorization ?? ""} ${request.csrfHeader ?? ""}`.includes(foreign))
		problems.push(`${label} carried ${other}'s session value`);
	return problems;
}

/**
 * What the console's forwards sent that was not the caller's own session: every request that carried a cookie,
 * checked by `sessionProblems`. A request that carries only the owner bearer is not a session forward: the bearer
 * seam settles it. Empty means every forward carried exactly the caller's own session.
 */
export function foreignForwards(observation: SessionForwardObservation): string[] {
	const problems: string[] = [];
	for (const person of ["A", "B"] as const)
		for (const request of observation.sent[person]) {
			if (request.cookie === null && request.authorization !== null) continue;
			problems.push(...sessionProblems(request, person, observation));
		}
	return problems;
}

/**
 * The sends credited to each entry, by the entry's own driven call and nothing else. An entry is credited only by the
 * call that runs it (`entry` names it): the call's expected request (method, exact origin and exact path) must have been
 * seen for A and for B carrying exactly that person's own session value, and a send is credited when a request
 * carrying exactly the person's own session was sent by it, for A and for B, in that same call. The pairing is by entry,
 * fetch expression and each person's own session; it does not say A's and B's request went to the same destination
 * (an auxiliary send, such as a login-page read for a CSRF value, may differ between them). A call that runs no
 * entry credits no one; an entry no call runs is not in the map.
 */
export function drivenSites(observation: SessionForwardObservation): Map<string, Set<string>> {
	const credited = new Map<string, Set<string>>();
	for (const operation of observation.operations) {
		if (operation.entry === null) continue;
		const valid = (person: "A" | "B") => operation.requests[person].filter((request) => sessionProblems(request, person, observation).length === 0);
		const [a, b] = [valid("A"), valid("B")];
		const expected = (request: ForwardedRequest) =>
			request.origin === operation.expect.origin && request.method === operation.expect.method && request.path === operation.expect.path;
		if (!(a.some(expected) && b.some(expected))) continue;
		const seen = (requests: ForwardedRequest[]) => new Set(requests.flatMap((request) => (request.site === null ? [] : [request.site])));
		const [forB] = [seen(b)];
		const both = new Set([...seen(a)].filter((site) => forB.has(site)));
		credited.set(operation.entry, new Set([...(credited.get(operation.entry) ?? []), ...both]));
	}
	return credited;
}

const STACK_FRAME = /^\s*at (?:.*? \()?(.+?):(\d+):\d+\)?\s*$/;

/**
 * The send a call stack is at: the innermost frame in the console's own source (not a test or harness file), mapped to
 * the one `fetch` expression on its line, or null when that is not exactly one.
 */
export function consoleSiteOf(stack: string | undefined, sendAt: (file: string, line: number) => string | null): string | null {
	for (const line of (stack ?? "").split("\n")) {
		const frame = STACK_FRAME.exec(line);
		if (!frame) continue;
		const file = resolve((frame[1] as string).startsWith("file://") ? fileURLToPath(frame[1] as string) : (frame[1] as string));
		if (!file.startsWith(`${join(CONSOLE, "src")}${sep}`) || /\.(test|harness)\.[a-z]+$/.test(file)) continue;
		return sendAt(file, Number(frame[2]));
	}
	return null;
}

/**
 * Eight real console calls, each run as A, then B, then A, then B: the shared session helper (a dashboard check, a
 * session action), and each client that joins the session cookie with a CSRF token read from the server's login page.
 * At the fetch boundary every request to the servers is recorded with its origin, method, path and headers, and the
 * console function that called `fetch`. The proof is the transmitted value: a function is credited only when a
 * request it sent to the call's expected origin (by equality), method and path carried exactly the caller's own
 * session value. Nothing is stubbed: the console code and the server are the real ones. Each call is one that changes
 * nothing for a person: an id that names nothing, a stale revision, a wrong password.
 */
export async function driveSessionForward(world: PeopleWorld): Promise<SessionForwardObservation> {
	const harness = await startConsoleHarness(world);
	const analyzer = new ForwardAnalyzer(diskFiles, CONSOLE_ALIAS_ROOT, []);
	const load = async <T>(...segments: string[]): Promise<T> =>
		(await import(pathToFileURL(join(APP, "(console)", ...segments)).href)) as T;
	const { readDashboardOwnerSession } = harness.ownerToken as unknown as { readDashboardOwnerSession(): Promise<boolean> };
	const sessionActions = await load<{ revokeOwnerBearerAction(id: string): Promise<unknown>; revokeOwnerSessionAction(id: string): Promise<unknown> }>("settings", "owner-sessions-actions.ts");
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
	const ACTIONS = "(console)/settings";
	const sessionId = "A".repeat(16);
	const operations: { entry: string | null; expect: ExpectedRequest; run: () => Promise<unknown> }[] = [
		{ entry: null, expect: { method: "GET", origin: "AS", path: "/owner/session" }, run: () => readDashboardOwnerSession() },
		{ entry: `console action ${ACTIONS}/owner-sessions-actions.ts#revokeOwnerBearerAction`, expect: { method: "POST", origin: "AS", path: `/owner/bearers/${bearerId}/revoke` }, run: () => quiet(() => sessionActions.revokeOwnerBearerAction(bearerId)) },
		{ entry: `console action ${ACTIONS}/owner-sessions-actions.ts#revokeOwnerSessionAction`, expect: { method: "POST", origin: "AS", path: `/owner/sessions/${sessionId}/revoke` }, run: () => quiet(() => sessionActions.revokeOwnerSessionAction(sessionId)) },
		{ entry: `console action ${ACTIONS}/recovery-key-actions.ts#exportRecoveryKitAction`, expect: { method: "POST", origin: "RS", path: "/v1/owner/recovery-kit/export" }, run: () => quiet(() => harness.exportRecoveryKitAction("not-the-owner-password")) },
		{ entry: null, expect: { method: "POST", origin: "RS", path: "/v1/owner/connector-install/uninstall" }, run: () => quiet(() => installClient.uninstallConnector("no-such-connector")) },
		{ entry: null, expect: { method: "POST", origin: "RS", path: "/v1/owner/app-config" }, run: () => quiet(() => configClient.patchAppConfig({ field: "closeToTray", value: false }, "no-such-revision")) },
		{ entry: null, expect: { method: "POST", origin: "RS", path: "/v1/owner/reachability/host-settings" }, run: () => quiet(() => reachability.forwardReachability("/host-settings", { expectedRevision: "no-such-revision", mode: "off", port: null })) },
		{ entry: null, expect: { method: "GET", origin: "AS", path: "/owner/sessions" }, run: () => quiet(() => accountScope.readDashboardOwnerAccountScope()) },
		{ entry: null, expect: { method: "GET", origin: "RS", path: "/v1/owner/credential/reveal" }, run: () => quiet(() => credentialClient.revealOwnerCredential()) },
	];
	const sent: Record<"A" | "B", ForwardedRequest[]> = { A: [], B: [] };
	const issuedCsrf: string[] = [];
	const requests = operations.map(() => ({ A: [] as ForwardedRequest[], B: [] as ForwardedRequest[] }));
	const sendAt = (file: string, line: number) => analyzer.sendAt(file, line);
	const previousLimit = Error.stackTraceLimit;
	Error.stackTraceLimit = 40;
	const realFetch = globalThis.fetch;
	let current: { person: "A" | "B"; operation: number } | null = null;
	const kindOf = (url: string) => serverOf(url, world.asUrl, world.rsUrl);
	globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const plain = typeof input === "string" || input instanceof URL;
		const url = input instanceof Request ? input.url : String(input);
		const origin = kindOf(url);
		const here = current;
		if (!(here && origin)) return realFetch(input, init);
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		const request: ForwardedRequest = {
			authorization: headers.get("authorization"),
			cookie: headers.get("cookie"),
			csrfHeader: headers.get("x-pdpp-csrf"),
			method: (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(),
			origin,
			path: new URL(url).pathname,
			site: plain ? consoleSiteOf(new Error().stack, sendAt) : null,
		};
		sent[here.person].push(request);
		(requests[here.operation] as Record<"A" | "B", ForwardedRequest[]>)[here.person].push(request);
		const response = await realFetch(input, init);
		for (const value of response.headers.getSetCookie?.() ?? []) {
			const csrf = /^pdpp_owner_csrf=([^;]+)/.exec(value)?.[1];
			if (csrf) issuedCsrf.push(csrf);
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
		Error.stackTraceLimit = previousLimit;
	}
	return {
		issuedCsrf,
		operations: operations.map((operation, index) => ({ entry: operation.entry, expect: operation.expect, requests: requests[index] as Record<"A" | "B", ForwardedRequest[]> })),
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
	/** The sends this entry reaches that may carry a session: each `fetch` call (`file#function@n`) whose headers may hold one. */
	readonly sites: readonly string[];
	/** The sends this entry's own driven call saw carry exactly the caller's own session value, for both people (empty when no call runs the entry). */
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
	// An entry with no send the walk can name has nothing observed to pair: zero observed sends never satisfies the proof.
	if (facts.sites.length === 0)
		return { result: "cannot_drive", unproven: "the call walk names no send of the session for this entry, so no observed request can carry the proof" };
	// The entry's own driven call saw only some sends. An entry that reaches another one is not covered by it.
	const undriven = facts.sites.filter((site) => !facts.driven.has(site));
	if (undriven.length > 0)
		return { result: "cannot_drive", unproven: `it reaches ${undriven.join(", ")}, which sends a request that may carry a session and which the entry's own driven call did not see send exactly the caller's own` };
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
