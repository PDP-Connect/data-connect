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
 *
 * What the seam proves is one mechanism, not each page: the console mints one bearer per request
 * from that request's own session, and every page that reaches the shared getter takes its bearer
 * from it. A page that also calls a server another way (`otherServerPaths`) is not covered.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

import type { Entry } from "./access-manifest.ts";
import { consoleKeys } from "./inventory.ts";
import { startConsoleHarness } from "./console-harness.ts";
import { answerText } from "./generic-replay.ts";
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
	/**
	 * Modules the entry imports that call a server without the owner bearer (they name `fetch` or an internal
	 * URL, and not `getOwnerToken`). Such a module reads through a path the sign-in proof does not cover.
	 */
	readonly otherServerPaths: readonly string[];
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
		const otherServerPaths = new Set<string>();
		for (const file of closure(fileOf(key, files))) {
			if (/\.test\.[a-z]+$/.test(file)) continue;
			const module = load(file);
			// owner-token.ts defines the seam; naming it there is not reaching it.
			if (module.bearer && !file.endsWith("lib/owner-token.ts")) bearer = true;
			if (module.server) server = true;
			if (module.server && !module.bearer && !file.endsWith("lib/owner-token.ts"))
				otherServerPaths.add(relative(CONSOLE, file).split(sep).join("/"));
			if (module.proxy) proxy = true;
			for (const path of module.paths) paths.add(path);
		}
		out.set(key, { bearer, otherServerPaths: [...otherServerPaths].sort(), paths: [...paths].sort(), proxy, server });
	}
	return out;
}

const REFUSAL = new Set([401, 403, 404]);

/** What one read through a bearer showed. `unavailable` is an outage or a failure, never a refusal. */
export type SeamRead = "read" | "marker_in_error" | "kept_out" | "unavailable";

export interface SeamObservation {
	/** A's own bearer reads A's marker. The positive control: without it, B being kept out proves nothing. */
	readonly aReadsA: SeamRead;
	/** B's console request was handed a bearer with the same text as A's. A detail for messages; `judgeSeam` ignores it. */
	readonly bHoldsAsBearer: boolean;
	/** The bearer B was handed, against A's records. */
	readonly bReadsA: SeamRead;
	/** The bearer B was handed, against B's own records: B's control. */
	readonly bReadsB: SeamRead;
}

/**
<<<<<<< HEAD
 * One response, read for what it shows. The body is searched for the person's marker whatever the
 * status: a 200 that carries it is a read, and any other answer that carries it (a refusal-shaped
 * reply, an error page) is `marker_in_error`: the marker got out, so it is never a refusal and never
 * an outage. Without the marker, a 200, 401, 403 or 404 kept the reader out; any other status, or no
 * answer, is an outage and says nothing about who may read what.
=======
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
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
 */
export function classifySeamRead(status: number | "error", body: string, marker: string): SeamRead {
	if (status === "error") return "unavailable";
	if (body.includes(marker)) return status === 200 ? "read" : "marker_in_error";
	if (status === 200) return "kept_out";
	return REFUSAL.has(status) ? "kept_out" : "unavailable";
}

export type SeamVerdict =
	| { readonly kind: "leak"; readonly detail: string }
	| { readonly kind: "clean"; readonly detail: string }
	| { readonly kind: "undriven"; readonly detail: string };

/**
 * What a seam observation means, proved per mechanism: the console mints one bearer per request
 * from that request's own session, and every page that reaches the shared getter takes that
 * bearer. B's console session leaks when what it was handed reads A's records, whatever the
 * token text. It is clean only when A's own bearer first read A's marker and B's own bearer read
 * B's (both controls), and B's bearer was kept out of A's. Anything less is undriven.
 */
export function judgeSeam(seam: SeamObservation): SeamVerdict {
	if (seam.bReadsA === "read") return { detail: "B's bearer reads A's records", kind: "leak" };
	if (seam.bReadsA === "marker_in_error")
		return { detail: "B's bearer got A's marker in an answer that was not a plain read", kind: "leak" };
	if (seam.aReadsA !== "read")
		return { detail: `A's own bearer does not read A's records (${seam.aReadsA}): B being kept out proves nothing`, kind: "undriven" };
	if (seam.bReadsA === "unavailable")
		return { detail: "B's request for A's records was not answered: an outage, not a refusal", kind: "undriven" };
	if (seam.bReadsB !== "read")
		return { detail: `B's bearer does not read B's own records (${seam.bReadsB}): the probe is broken`, kind: "undriven" };
	return { detail: "A's bearer reads A's records, B's reads B's and is kept out of A's", kind: "clean" };
}

/**
 * What a console entry must say, given what its import graph reaches and what the sign-in proof
 * observed. A page is covered by the proof only when every server call it makes goes through the
 * shared bearer; one that also calls a server another way reads through a path the proof does not
 * cover, so it is not exercised and never not_applicable. Returns the problem, or null.
 */
export function consoleEntryProblem(
	key: string,
	entry: Entry,
	found: Reach,
	verdict: SeamVerdict,
): string | null {
	const says = entry.result === "cannot_drive" ? `cannot_drive ${entry.code}` : entry.result;
	if (found.bearer) {
		if (verdict.kind === "leak")
			return entry.result === "known_red"
				? null
				: `${key}: reaches the owner bearer and B's session reads A's records; the entry must be known_red, it says ${says}`;
		if (found.otherServerPaths.length > 0)
			return entry.result === "cannot_drive" && entry.code === "console_other_server_path"
				? null
				: `${key}: reads through another path as well as the bearer (${found.otherServerPaths.join(", ")}), which the sign-in proof does not cover; the entry must be cannot_drive console_other_server_path, it says ${says}`;
		if (entry.result !== "sign_in_proof")
			return `${key}: reaches only the owner bearer, so the sign-in proof covers it; the entry must be sign_in_proof, it says ${says}`;
		return verdict.kind === "clean"
			? null
			: `${key}: the sign-in proof proved nothing, so it covers no entry: ${verdict.detail}`;
	}
	if (entry.result === "sign_in_proof") return `${key}: does not reach the owner bearer, so the sign-in proof does not cover it`;
	if (found.proxy)
		// A forward to a path the server has no route for answers 404 to everyone: not_applicable, no upstream.
		return !entry.upstream && entry.result !== "not_applicable" ? `${key}: forwards the request but names no upstream` : null;
	if (found.server)
		return entry.result === "cannot_drive" && entry.code === "console_session_forward"
			? null
			: `${key}: calls a server without the bearer; the entry must be cannot_drive console_session_forward, it says ${says}`;
	return entry.result === "not_applicable" ? null : `${key}: reaches no server, so it reads no data; the entry says ${says}`;
}

/**
 * One read through a bearer, classified by what its first answer shows. A redirect is not followed: the marker may
 * be in its `Location`, its body or one of the contract headers, and a followed redirect would show only the page it
 * pointed to. The first answer's body and the same allowlisted headers the route replay reads are searched.
 */
export async function readAsSeam(url: string, bearer: string, marker: string): Promise<SeamRead> {
	try {
		const response = await fetch(url, {
			headers: { Authorization: `Bearer ${bearer}` },
			redirect: "manual",
			signal: AbortSignal.timeout(15_000),
		});
		// The headers are already here: read them before the body, so a body that fails or stalls cannot hide a marker
		// in them. Only an unreadable body with clean headers is an outage.
		const fromHeaders = classifySeamRead(response.status, answerText({ headers: response.headers, text: "" }), marker);
		if (fromHeaders === "read" || fromHeaders === "marker_in_error") return fromHeaders;
		let text: string;
		try {
			text = await response.text();
		} catch {
			return "unavailable";
		}
		return classifySeamRead(response.status, answerText({ headers: response.headers, text }), marker);
	} catch {
		return "unavailable";
	}
}

/**
 * A's console request mints the owner bearer first; then B's console request asks for one.
 * Each bearer is used against both people's records, and every answer is classified: an error or
 * a timeout is "unavailable", never a refusal.
 */
export async function driveConsoleSeam(world: PeopleWorld): Promise<SeamObservation> {
	const harness = await startConsoleHarness(world);
<<<<<<< HEAD
	const bearerA = await harness.asRequest("A", () => harness.ownerToken.getOwnerToken());
	const bearerB = await harness.asRequest("B", () => harness.ownerToken.getOwnerToken());
	const reads = (bearer: string, connectionId: string, marker: string): Promise<SeamRead> =>
		readAsSeam(`${world.rsUrl}/v1/streams/messages/records?connector_id=gmail&connector_instance_id=${connectionId}`, bearer, marker);
=======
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
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
	return {
		aReadsA: await reads(bearerA, world.people.A.connectionId, "private to a"),
		bHoldsAsBearer: bearerA === bearerB,
		bReadsA: await reads(bearerB, world.people.A.connectionId, "private to a"),
		bReadsB: await reads(bearerB, world.people.B.connectionId, "private to b"),
	};
}
