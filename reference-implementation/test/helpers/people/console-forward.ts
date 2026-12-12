// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which authorization-server routes a console page, route handler or server action forwards to.
 *
 * `console-reach.ts` follows imports module by module, so one shared client module makes every entry that
 * imports it "reach" every route the module names. This follows calls instead: from the entry's own functions,
 * through the functions they name (in the same file, or imported by name), to the route paths those functions
 * hold as strings. A path counts when it matches a route the server mounts, so a link to a console
 * page is not mistaken for a server call.
 *
 * A path is read from a string, a template string, or the text after `getAsInternalUrl()` / `getRsInternalUrl()`
 * in a template. The method is not read: a path maps to every manifest route that serves it, which can name a
 * method the action never sends, so a method can appear that is never sent.
 *
 * What it cannot see. It follows string literals, templates, module constants and calls up to two wrappers deep. It
 * does not follow data flow: a path computed by a function it cannot read, assembled from a map or a variable, or
 * handed in from a module outside the console source is missed, and a path it cannot read at a prefixed forwarder
 * (`${getAsInternalUrl()}${BASE}${path}`) is reported as left over, not skipped. So the map is not a proof that an
 * entry makes no other network call. An entry with no listed route (the six owner-password and desktop-restart
 * actions) is a reviewed classification of what the source shows. The access manifest's own per-route entries are
 * what settle each listed route.
 *
 * Two limits to keep in mind. The map matches paths by reachability, not by value flow: a path counts when a function
 * the entry reaches holds it as text, whether or not the value is the one sent. And a path the walk finds that
 * nothing serves is waived by a `reviewed` entry in the map; the check on that waiver is only that its reason is
 * non-blank text, so a reviewer, not the test, decides whether the reason is true.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

export interface SourceFiles {
	exists: (path: string) => boolean;
	read: (path: string) => string;
}

export const diskFiles: SourceFiles = {
	exists: (path) => existsSync(path) && statSync(path).isFile(),
	read: (path) => readFileSync(path, "utf8"),
};

interface FunctionInfo {
	readonly paths: string[];
	readonly refs: Set<string>;
	/** Set when the function sends `${getAsInternalUrl()}${PREFIX}${path}`: its callers' relative paths gain this prefix. */
	prefix?: string;
	/** Calls by plain name, with the first argument's path text, or null when it is not a string or template. */
	readonly calls: { callee: string; arg: string | null; args: CallArg[] }[];
	/** The function's own parameter names, in order. */
	readonly params: string[];
	/** The source lines (1-based, inclusive) this top-level function covers. */
	range: { start: number; end: number } | null;
	/** Parameters that appear in the address a `fetch` in this function sends to: the caller chooses the path. */
	readonly fetchParams: Set<string>;
	/**
	 * The `fetch` calls in this function, in source order: each is a place a request leaves the console. `line` is the
	 * line of the call; `carries` is whether its options may hold a session (see `initCarriesSession`).
	 */
	readonly fetches: { line: number; carries: boolean }[];
	/** `fetch` calls in this function whose address or options the walk cannot read (a `Request` object, a value it cannot follow). */
	readonly fetchHoles: string[];
	/** Some `fetch` in this function sends headers that may hold a session (see `initCarriesSession`). */
	fetchCarries: boolean;
	/** Other things in this function the walk cannot follow (a dynamic import, a computed call). */
	readonly holes: string[];
	/** The function can attach the caller's session to a request: it names a session helper or builds a Cookie header. */
	sessionCapable: boolean;
}

/**
 * Local and imported names when a dynamic import is destructured on the spot,
 * `const { a, b: c } = await import("x")`; null for any other shape (a rest
 * element, a nested pattern, a kept namespace), which the caller treats as the whole module.
 */
function destructuredImportNames(call: ts.CallExpression): [string, string][] | null {
	const awaited = call.parent;
	if (!(awaited && ts.isAwaitExpression(awaited))) return null;
	const declaration = awaited.parent;
	if (!(declaration && ts.isVariableDeclaration(declaration) && ts.isObjectBindingPattern(declaration.name))) return null;
	const names: [string, string][] = [];
	for (const element of declaration.name.elements) {
		if (element.dotDotDotToken || !ts.isIdentifier(element.name)) return null;
		const imported = element.propertyName ?? element.name;
		if (!ts.isIdentifier(imported)) return null;
		names.push([element.name.text, imported.text]);
	}
	return names.length > 0 ? names : null;
}

/** One argument of a call: its path text when it is a string, template or module constant; or the parameter it passes on. */
interface CallArg {
	readonly text: string | null;
	readonly param: string | null;
}

interface ModuleInfo {
	/** Local name to where it comes from. `member` is set for `ns.member` uses of a namespace import. */
	readonly imports: Map<string, { from: string; name: string }>;
	readonly namespaces: Map<string, string>;
	/** `export { a as b } from "x"` and `export * from "x"`. */
	readonly reexports: { from: string; local: string | null; exported: string | null }[];
	readonly functions: Map<string, FunctionInfo>;
	/** Top-level `const NAME = "text"`. */
	readonly constants: Map<string, string>;
	/** Names imported from a relative or aliased file that could not be found. */
	readonly unresolvedImports: Set<string>;
	/** Module-level names bound to something that is not a function the walk reads. */
	readonly valueNames: Set<string>;
	/** Local names bound to a server URL getter's result (`const asUrl = getAsInternalUrl()`). */
	readonly urlAliases: Set<string>;
	/** Names this module re-exports from a package, which the walk does not read. */
	readonly externalNames: Set<string>;
	/** The module has `export * from` a package. */
	externalStar: boolean;
	/** The module is a client component: its `fetch` calls run in the person's own browser. */
	client: boolean;
}

const URL_GETTERS = new Set(["getAsInternalUrl", "getRsInternalUrl"]);

/** A string that is compared with or searched for (`path === "/x"`, `path.startsWith("/x")`, `case "/x":`), not sent. */
function isComparedNotSent(node: ts.Node): boolean {
	const parent = node.parent;
	if (!parent) return false;
	if (ts.isBinaryExpression(parent)) {
		return [
			ts.SyntaxKind.EqualsEqualsEqualsToken,
			ts.SyntaxKind.ExclamationEqualsEqualsToken,
			ts.SyntaxKind.EqualsEqualsToken,
			ts.SyntaxKind.ExclamationEqualsToken,
		].includes(parent.operatorToken.kind);
	}
	if (ts.isCaseClause(parent)) return true;
	return (
		ts.isCallExpression(parent) &&
		ts.isPropertyAccessExpression(parent.expression) &&
		["startsWith", "endsWith", "includes", "indexOf"].includes(parent.expression.name.text)
	);
}

/**
 * The console's one function for its server-side calls to the reference server (console lib/owner-token.ts). It is
 * `fetch` plus the incoming request's forwarding headers, which never hold a session, so each call to it is a send
 * named at its call site, read with the same rules as a `fetch` there.
 */
export const CONSOLE_SERVER_FETCH = "referenceFetch";
const SENDS: ReadonlySet<string> = new Set(["fetch", CONSOLE_SERVER_FETCH]);

/**
 * Whether what a `fetch` sends may hold the caller's session: the options are not a literal the walk can read in full.
 * A literal with no spread of an unknown value, no computed key, no `Cookie` key and `headers` that is itself a
 * literal of the same kind sends none. Anything else (a variable, a call, `...init`, `headers: extra`) may.
 */
function initCarriesSession(init: ts.Expression | undefined): boolean {
	if (!init) return false;
	const spreadCarries = (expression: ts.Expression): boolean => {
		if (ts.isParenthesizedExpression(expression)) return spreadCarries(expression.expression);
		if (ts.isObjectLiteralExpression(expression)) return objectCarries(expression, false);
		if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
			return spreadCarries(expression.right);
		if (ts.isConditionalExpression(expression)) return spreadCarries(expression.whenTrue) || spreadCarries(expression.whenFalse);
		return true;
	};
	const objectCarries = (literal: ts.ObjectLiteralExpression, isHeaders: boolean): boolean => {
		for (const property of literal.properties) {
			if (ts.isSpreadAssignment(property)) {
				if (spreadCarries(property.expression)) return true;
				continue;
			}
			if (!(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))) continue;
			if (ts.isComputedPropertyName(property.name)) return true;
			const name = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text.toLowerCase() : "";
			if (name === "cookie") return true;
			if (!isHeaders && name === "headers") {
				if (!ts.isPropertyAssignment(property) || !ts.isObjectLiteralExpression(property.initializer)) return true;
				if (objectCarries(property.initializer, true)) return true;
			}
		}
		return false;
	};
	return ts.isObjectLiteralExpression(init) ? objectCarries(init, false) : true;
}

/**
 * Whether the walk can read where a `fetch`'s headers come from: no options; an object literal whose spreads are
 * themselves literals (or a condition between literals), with no computed key and a `headers` that is a literal of the
 * same kind; or the shared session helper called on such literals. A variable, a parameter, `...init`, `...init.headers`
 * or another call is a header source it cannot resolve.
 */
function initIsReadable(init: ts.Expression | undefined): boolean {
	const literalReadable = (literal: ts.ObjectLiteralExpression, isHeaders: boolean): boolean =>
		literal.properties.every((property) => {
			if (ts.isSpreadAssignment(property)) return spreadReadable(property.expression, isHeaders);
			if (!(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))) return true;
			if (ts.isComputedPropertyName(property.name)) return false;
			const name = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text.toLowerCase() : "";
			if (!isHeaders && name === "headers") return ts.isPropertyAssignment(property) && ts.isObjectLiteralExpression(property.initializer) && literalReadable(property.initializer, true);
			return true;
		});
	const spreadReadable = (expression: ts.Expression, isHeaders: boolean): boolean => {
		if (ts.isParenthesizedExpression(expression)) return spreadReadable(expression.expression, isHeaders);
		if (ts.isObjectLiteralExpression(expression)) return literalReadable(expression, isHeaders);
		if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return spreadReadable(expression.right, isHeaders);
		if (ts.isConditionalExpression(expression)) return spreadReadable(expression.whenTrue, isHeaders) && spreadReadable(expression.whenFalse, isHeaders);
		return false;
	};
	if (!init) return true;
	if (ts.isObjectLiteralExpression(init)) return literalReadable(init, false);
	const call = ts.isAwaitExpression(init) ? init.expression : init;
	return (
		ts.isCallExpression(call) &&
		ts.isIdentifier(call.expression) &&
		call.expression.text === "withOwnerSessionCookie" &&
		call.arguments.every((argument) => ts.isObjectLiteralExpression(argument) && literalReadable(argument, false))
	);
}

function isFunctionLike(node: ts.Node | undefined): node is ts.FunctionLikeDeclaration {
	return (
		!!node &&
		(ts.isFunctionDeclaration(node) ||
			ts.isArrowFunction(node) ||
			ts.isFunctionExpression(node))
	);
}

/** A manifest route key as a matcher for a path found in code (`routePatternFor`). */
export interface RoutePattern {
	readonly key: string;
	readonly matches: (code: string[]) => boolean;
}

export class ForwardAnalyzer {
	private readonly modules = new Map<string, ModuleInfo>();
	private readonly files: SourceFiles;
	/** The console's `@/` alias target (`apps/console/src`). */
	private readonly aliasRoot: string;
	private readonly routePatterns: RoutePattern[];
	private readonly pagePatterns: RoutePattern[];

	constructor(files: SourceFiles, aliasRoot: string, routePatterns: RoutePattern[], pagePatterns: RoutePattern[] = []) {
		this.files = files;
		this.aliasRoot = aliasRoot;
		this.routePatterns = routePatterns;
		this.pagePatterns = pagePatterns;
	}

	private resolveImport(from: string, spec: string): string | null {
		let base: string;
		if (spec.startsWith("@/")) base = join(this.aliasRoot, spec.slice(2));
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
			if (this.files.exists(candidate)) return candidate;
		}
		return null;
	}

	/**
	 * "/api/x:x" is a prefix with the rest unknown (`/api/x${path}`, or `/x${query}`): it can be the prefix alone or the
	 * prefix and one more segment, so both are tried.
	 */
	private variants(path: string): string[] {
		const clean = (path.split(/[?#]/)[0] as string).replace(/\/$/, "");
		return /([^/]):x$/.test(clean) ? [clean.replace(/([^/]):x$/, "$1/:x"), clean.replace(/([^/]):x$/, "$1")] : [clean];
	}

	private normalize(path: string): string {
		return this.variants(path)[0] as string;
	}
	private static readonly ASSET = /\.(?:svg|png|jpe?g|gif|ico|css|js|mjs|woff2?|webmanifest|txt|map)$/;

	/** A path that could name a server route: it starts with "/", has a second segment, and holds no space. */
	private isPathLike(path: string): boolean {
		const clean = this.normalize(path);
		return /^\/[A-Za-z0-9_.~:%-]+(\/[A-Za-z0-9_.~:%-]*)*$/.test(clean) && clean.length > 1 && !clean.includes("//");
	}

	/** A link to a console page or handler, or to a file the console serves from `public/`. */
	private isConsolePath(path: string): boolean {
		return this.variants(path).some((clean) => {
			if (ForwardAnalyzer.ASSET.test(clean)) return true;
			const segments = clean.split("/").slice(1);
			return this.pagePatterns.some((page) => page.matches(segments));
		});
	}

	/** Normalise a path found in code: drop query and fragment, turn `${x}` into `:x`. */
	private routeKeysFor(path: string): string[] {
		// "/" alone is every route's root and every page's link; only a longer path names a server route.
		const keys = new Set<string>();
		for (const clean of this.variants(path)) {
			if (!clean.startsWith("/") || clean === "") continue;
			const segments = clean.split("/").slice(1);
			for (const route of this.routePatterns) if (route.matches(segments)) keys.add(route.key);
		}
		return [...keys];
	}

	private load(file: string): ModuleInfo {
		const cached = this.modules.get(file);
		if (cached) return cached;
		const source = ts.createSourceFile(
			file,
			this.files.read(file),
			ts.ScriptTarget.Latest,
			true,
			file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
		);
		const info: ModuleInfo = {
			constants: new Map(),
			unresolvedImports: new Set(),
			valueNames: new Set(),
			urlAliases: new Set(),
			externalNames: new Set(),
			externalStar: false,
			client: false,
			functions: new Map(),
			imports: new Map(),
			namespaces: new Map(),
			reexports: [],
		};
		this.modules.set(file, info);

		// A unit of code is a top-level function or arrow bound to a name; everything else at the top level
		// (and every inline server action, which is a nested function) belongs to the module unit "<module>".
		const unit = (name: string): FunctionInfo => {
			let found = info.functions.get(name);
			if (!found) {
				found = { calls: [], fetches: [], fetchParams: new Set(), params: [], paths: [], refs: new Set(), fetchCarries: false, fetchHoles: [], holes: [], range: null, sessionCapable: false };
				info.functions.set(name, found);
			}
			return found;
		};
		/** The path text of a string or template, or null; `prefix` is set for `${getter}${CONST}${path}` forms. */
		const pathOf = (node: ts.Node): { text: string; prefix: string | null } | null => {
			if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { prefix: null, text: node.text };
			if (!ts.isTemplateExpression(node)) return null;
			// `${getAsInternalUrl()}/oauth/x/${id}` -> "/oauth/x/:x"; `/_ref/runs/${id}` -> "/_ref/runs/:x".
			const first = node.templateSpans[0];
			const urlPrefixed =
				node.head.text === "" &&
				first &&
				((ts.isCallExpression(first.expression) &&
					ts.isIdentifier(first.expression.expression) &&
					URL_GETTERS.has(first.expression.expression.text)) ||
					(ts.isIdentifier(first.expression) && info.urlAliases.has(first.expression.text)));
			const spans = urlPrefixed ? node.templateSpans.slice(1) : node.templateSpans;
			let usedConstant = false;
			const spanText = (span: ts.TemplateSpan): string => {
				if (ts.isIdentifier(span.expression) && info.constants.has(span.expression.text)) {
					usedConstant = true;
					return (info.constants.get(span.expression.text) as string) + span.literal.text;
				}
				return `:x${span.literal.text}`;
			};
			const joined = [urlPrefixed ? (first as ts.TemplateSpan).literal.text : node.head.text, ...spans.map(spanText)].join("");
			// `${getter}${PREFIX}${path}` or `${BASE}${path}`: the caller passes the rest of the path. The constant must be
			// followed directly by the final span: `${BASE}/people/${id}` has literal path text between them and is the
			// path itself, not a forwarder.
			const beforeFinal = spans[spans.length - 2];
			const constantThenFinal =
				beforeFinal !== undefined &&
				ts.isIdentifier(beforeFinal.expression) &&
				info.constants.has(beforeFinal.expression.text) &&
				beforeFinal.literal.text === "";
			if (usedConstant && spans.length >= 2 && constantThenFinal && /^\/[^:]*:x$/.test(joined)) return { prefix: joined.slice(0, -2), text: joined };
			return { prefix: null, text: joined };
		};
		/** What a call argument is: path text (a string, template or module constant), or a parameter passed on. */
		const argOf = (node: ts.Expression | undefined, into: FunctionInfo): CallArg => {
			if (!node) return { param: null, text: null };
			if (ts.isIdentifier(node)) {
				if (info.constants.has(node.text)) return { param: null, text: info.constants.get(node.text) as string };
				if (into.params.includes(node.text)) return { param: node.text, text: null };
				return { param: null, text: null };
			}
			const found = pathOf(node);
			return { param: null, text: found && !found.prefix ? found.text : null };
		};
		/**
		 * The address `fetch` is given. `readable` when it is a string, or a template that starts at a server URL getter or
		 * at a "/"; `pathParam` is the parameter that is the whole path (`${getAsInternalUrl()}${path}`): the caller chooses it.
		 */
		const addressOf = (node: ts.Expression, fn: ts.Node | undefined, depth = 0): { readable: boolean; pathParam?: string } => {
			if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { readable: true };
			if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) return addressOf(node.expression, fn, depth);
			if (ts.isTemplateExpression(node)) {
				const first = node.templateSpans[0];
				const head = first?.expression;
				const getter =
					node.head.text === "" &&
					!!head &&
					((ts.isCallExpression(head) && ts.isIdentifier(head.expression) && URL_GETTERS.has(head.expression.text)) ||
						(ts.isIdentifier(head) && info.urlAliases.has(head.text)));
				// `${ROUTE}${path}`: a module constant that is itself a path, then the caller's rest.
				const constantPath = node.head.text === "" && !!head && ts.isIdentifier(head) && (info.constants.get(head.text) ?? "").startsWith("/");
				if (getter || constantPath) {
					const next = node.templateSpans[1];
					const whole = first?.literal.text === "" && next && ts.isIdentifier(next.expression) ? next.expression.text : undefined;
					return whole ? { pathParam: whole, readable: true } : { readable: true };
				}
				return { readable: node.head.text.startsWith("/") };
			}
			// `new URL(address)`, and `url.toString()` / `url.href` for a local `url` built that way.
			if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" && node.arguments?.[0])
				return addressOf(node.arguments[0], fn, depth);
			if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "toString" && node.arguments.length === 0)
				return addressOf(node.expression.expression, fn, depth);
			if (ts.isPropertyAccessExpression(node) && node.name.text === "href") return addressOf(node.expression, fn, depth);
			if (ts.isIdentifier(node) && fn && depth < 2) {
				// A local constant built from a readable address.
				let init: ts.Expression | undefined;
				const find = (child: ts.Node): void => {
					if (ts.isVariableDeclaration(child) && ts.isIdentifier(child.name) && child.name.text === node.text && child.initializer) init = child.initializer;
					ts.forEachChild(child, find);
				};
				find(fn);
				return init ? addressOf(init, fn, depth + 1) : { readable: false };
			}
			return { readable: false };
		};
		const collect = (node: ts.Node, into: FunctionInfo, owner?: ts.Node): void => {
			if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
				const found = isComparedNotSent(node) ? null : pathOf(node);
				if (found?.prefix) into.prefix = found.prefix;
				else if (found) into.paths.push(found.text);
			}
			if (ts.isCallExpression(node)) {
				if (ts.isIdentifier(node.expression)) {
					const argument = node.arguments[0];
					const found = argument ? pathOf(argument) : null;
					into.calls.push({
						arg: found && !found.prefix ? found.text : null,
						args: node.arguments.map((argument) => argOf(argument, into)),
						callee: node.expression.text,
					});
				}
				const callee = node.expression;
				if (callee.kind === ts.SyntaxKind.ImportKeyword) {
					const spec = node.arguments[0];
					const target = spec && ts.isStringLiteralLike(spec) ? this.resolveImport(file, spec.text) : null;
					const named = target ? destructuredImportNames(node) : null;
					if (target && named) {
						// `const { a, b: c } = await import("x")` takes only the named functions, like a static named import.
						for (const [local, imported] of named) info.imports.set(local, { from: target, name: imported });
					} else if (target) {
						// Any other literal dynamic import is followed like a namespace import: every function in the file is reachable.
						info.namespaces.set(`import:${target}`, target);
						into.refs.add(`import:${target}`);
					} else into.holes.push("a dynamic import() the walk does not follow");
				}
				if (ts.isElementAccessExpression(callee)) into.holes.push("a call through a computed property");
				const isFetch =
					(ts.isIdentifier(callee) && SENDS.has(callee.text)) || (ts.isPropertyAccessExpression(callee) && callee.name.text === "fetch");
				if (isFetch) {
					const carries = initCarriesSession(node.arguments[1]);
					const at = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
					into.fetches.push({ carries, line: source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1 });
					const address = node.arguments[0] ? addressOf(node.arguments[0], owner) : { readable: false };
					if (carries) into.fetchCarries = true;
					// An address that is not readable may be a prebuilt `Request`, which carries its own headers: not proof of anonymous transport.
					if (!address.readable) into.fetchHoles.push("a fetch to an address the walk cannot read (it may be a Request with its own headers)");
					if (!initIsReadable(node.arguments[1])) into.fetchHoles.push("a fetch whose headers come from a source the walk cannot resolve");
					if (address.pathParam && into.params.includes(address.pathParam)) into.fetchParams.add(address.pathParam);
				}
			}
			if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Request")
				into.holes.push("a Request object built here, whose headers the walk does not read");
			if (ts.isIdentifier(node)) {
				// A call to the console's server fetch is a send here, at its call site, like `fetch`; the walk does not step into it.
				const isSendCallee = node.text === CONSOLE_SERVER_FETCH && ts.isCallExpression(node.parent) && node.parent.expression === node;
				if (!isSendCallee) into.refs.add(node.text);
				if (node.text === "withOwnerSessionCookie" || node.text === "getOwnerSessionCookieHeader") into.sessionCapable = true;
				// A module path constant named in code (`send(ADD_PATH)`) is a path this unit holds. One inside a template
				// span is the template's prefix, which `pathOf` reads; one that is only compared is not sent.
				const constant = info.constants.get(node.text);
				if (
					constant !== undefined &&
					!ts.isVariableDeclaration(node.parent) &&
					!ts.isTemplateSpan(node.parent) &&
					!isComparedNotSent(node)
				)
					into.paths.push(constant);
			}
			// A Cookie header built here: an object key `Cookie`/`cookie`, or `headers.set("cookie", ...)`.
			if (
				((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
					(ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
					node.name.text.toLowerCase() === "cookie") ||
				(ts.isCallExpression(node) &&
					ts.isPropertyAccessExpression(node.expression) &&
					["set", "append", "setHeader"].includes(node.expression.name.text) &&
					node.arguments[0] !== undefined &&
					ts.isStringLiteralLike(node.arguments[0]) &&
					node.arguments[0].text.toLowerCase() === "cookie")
			)
				into.sessionCapable = true;
			ts.forEachChild(node, (child) => collect(child, into, owner));
		};
		const collectFunction = (node: ts.FunctionLikeDeclaration, into: FunctionInfo): void => {
			const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
			const end = source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
			into.range = into.range ? { end: Math.max(into.range.end, end), start: Math.min(into.range.start, start) } : { end, start };
			for (const parameter of node.parameters) if (ts.isIdentifier(parameter.name)) into.params.push(parameter.name.text);
			collect(node, into, node);
		};

		// Module string constants (`const ROUTE = "/api/x"`), so a template that holds one reads as its text.
		for (const statement of source.statements) {
			if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
			for (const declaration of statement.declarationList.declarations) {
				const init = declaration.initializer;
				if (ts.isIdentifier(declaration.name) && init && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)))
					info.constants.set(declaration.name.text, init.text);
			}
		}

		info.client = source.statements.some(
			(statement) => ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression) && statement.expression.text === "use client",
		);
		const aliases = (node: ts.Node): void => {
			if (
				ts.isVariableDeclaration(node) &&
				ts.isIdentifier(node.name) &&
				node.initializer &&
				ts.isCallExpression(node.initializer) &&
				ts.isIdentifier(node.initializer.expression) &&
				URL_GETTERS.has(node.initializer.expression.text)
			)
				info.urlAliases.add(node.name.text);
			ts.forEachChild(node, aliases);
		};
		aliases(source);

		for (const statement of source.statements) {
			if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
				const target = this.resolveImport(file, statement.moduleSpecifier.text);
				const clause = statement.importClause;
				if (!clause) continue;
				if (!target) {
					// A relative or aliased file that is not there: every name taken from it is a call the walk cannot follow.
					if (/^(\.|@\/)/.test(statement.moduleSpecifier.text)) {
						if (clause.name) info.unresolvedImports.add(clause.name.text);
						if (clause.namedBindings && ts.isNamedImports(clause.namedBindings))
							for (const element of clause.namedBindings.elements) info.unresolvedImports.add(element.name.text);
					}
					continue;
				}
				if (clause.name) info.imports.set(clause.name.text, { from: target, name: "default" });
				const bindings = clause.namedBindings;
				if (bindings && ts.isNamedImports(bindings)) {
					for (const element of bindings.elements)
						info.imports.set(element.name.text, {
							from: target,
							name: (element.propertyName ?? element.name).text,
						});
				} else if (bindings && ts.isNamespaceImport(bindings)) {
					info.namespaces.set(bindings.name.text, target);
				}
				continue;
			}
			if (
				ts.isExportDeclaration(statement) &&
				statement.moduleSpecifier &&
				ts.isStringLiteral(statement.moduleSpecifier)
			) {
				const target = this.resolveImport(file, statement.moduleSpecifier.text);
				if (!target) {
					// Re-exported from a package: the walk does not read packages.
					const named = statement.exportClause;
					if (named && ts.isNamedExports(named)) for (const element of named.elements) info.externalNames.add(element.name.text);
					else info.externalStar = true;
					continue;
				}
				const clause = statement.exportClause;
				if (clause && ts.isNamedExports(clause)) {
					for (const element of clause.elements)
						info.reexports.push({
							exported: element.name.text,
							from: target,
							local: (element.propertyName ?? element.name).text,
						});
				} else {
					info.reexports.push({ exported: null, from: target, local: null });
				}
				continue;
			}
			if (ts.isFunctionDeclaration(statement) && statement.name) {
				collectFunction(statement, unit(statement.name.text));
				continue;
			}
			if (ts.isVariableStatement(statement)) {
				for (const declaration of statement.declarationList.declarations) {
					if (ts.isIdentifier(declaration.name) && isFunctionLike(declaration.initializer)) {
						collectFunction(declaration.initializer, unit(declaration.name.text));
					} else if (
						ts.isIdentifier(declaration.name) &&
						declaration.initializer &&
						ts.isCallExpression(declaration.initializer) &&
						declaration.initializer.arguments.some(isFunctionLike)
					) {
						// `const check = cache(async () => ...)`: the wrapped function is what the name runs.
						for (const argument of declaration.initializer.arguments)
							if (isFunctionLike(argument)) collectFunction(argument, unit(declaration.name.text));
					} else {
						if (ts.isIdentifier(declaration.name)) info.valueNames.add(declaration.name.text);
						collect(declaration, unit("<module>"));
					}
				}
				continue;
			}
			collect(statement, unit("<module>"));
		}
		return info;
	}

	/** The file and function a named import finally comes from, following `export ... from`. */
	private resolveExport(file: string, name: string, seen = new Set<string>()): { file: string; name: string } | null {
		const guard = `${file}#${name}`;
		if (seen.has(guard)) return null;
		seen.add(guard);
		const info = this.load(file);
		if (info.functions.has(name)) return { file, name };
		for (const reexport of info.reexports) {
			if (reexport.exported === null) {
				const found = this.resolveExport(reexport.from, name, seen);
				if (found) return found;
			} else if (reexport.exported === name) {
				const found = this.resolveExport(reexport.from, reexport.local ?? name, seen);
				if (found) return found;
			}
		}
		const imported = info.imports.get(name);
		if (imported) return this.resolveExport(imported.from, imported.name, seen);
		return null;
	}

	/**
	 * The manifest route keys reachable from an entry's file. `names` are the functions to start from: a server
	 * action starts at its own function; a page or route handler starts at every unit in its file, because the
	 * framework calls its default and method exports.
	 */
	routesFrom(file: string, names: readonly string[] | null): string[] {
		return this.targetsFrom(file, names).routes;
	}

	/**
	 * The same walk, with every path the walk finds sorted three ways: a server route (`routes`), a console page or
	 * handler (a link, not a call), or neither (`other`). A path in `other` is a call to something no mounted route
	 * serves, or a path this analyzer cannot place; the map test fails on it until someone has reviewed it.
	 */
	targetsFrom(file: string, names: readonly string[] | null): { routes: string[]; other: string[]; sites: string[] } {
		type Node = { file: string; name: string };
		const idOf = (node: Node) => `${node.file}#${node.name}`;
		const edges = new Map<string, Node[]>();
		const nodes = new Map<string, Node>();
		const stack: Node[] = [];
		const info = this.load(file);
		const starts = names && names.some((name) => info.functions.has(name)) ? names : [...info.functions.keys()];
		for (const name of starts) if (info.functions.has(name)) stack.push({ file, name });
		// Module-level code runs when the module loads.
		if (info.functions.has("<module>")) stack.push({ file, name: "<module>" });
		// `export { default, dynamic } from "../technical-page.tsx"`: a page that only re-exports its implementation.
		for (const reexport of info.reexports)
			for (const name of this.load(reexport.from).functions.keys()) stack.push({ file: reexport.from, name });
		while (stack.length > 0) {
			const node = stack.pop() as Node;
			if (nodes.has(idOf(node))) continue;
			nodes.set(idOf(node), node);
			const module = this.load(node.file);
			const fn = module.functions.get(node.name);
			if (!fn) continue;
			const out: Node[] = [];
			for (const ref of fn.refs) {
				if (module.functions.has(ref) && ref !== node.name) out.push({ file: node.file, name: ref });
				const imported = module.imports.get(ref);
				if (imported) {
					const found = this.resolveExport(imported.from, imported.name);
					if (found) out.push(found);
				}
				const namespace = module.namespaces.get(ref);
				if (namespace) {
					// `ns.member` is not tracked by member; every function in the namespace's module is reachable.
					for (const name of this.load(namespace).functions.keys())
						if (name !== "<module>") out.push({ file: namespace, name });
				}
			}
			edges.set(idOf(node), out);
			stack.push(...out);
		}
		const canCall = (node: Node): boolean => {
			const fn = this.load(node.file).functions.get(node.name);
			return !!fn && [...fn.refs].some((ref) => /fetch/i.test(ref) || URL_GETTERS.has(ref));
		};
		// A path is a server call when its function can make one, or hands it to a function it calls that can,
		// directly or through one wrapper (`cancel() { return postPeople("/x") }`, where `postPeople` calls
		// `requestPeople`, which calls `fetch`). Elsewhere it is a link to a console page.
		const callsWithin = (node: Node, depth: number): boolean =>
			canCall(node) || (depth > 0 && (edges.get(idOf(node)) ?? []).some((next) => callsWithin(next, depth - 1)));
		/** Whether a server call is reachable from here at any depth the graph has. */
		const reachesCall = (start: Node): boolean => {
			const seen = new Set<string>();
			const queue = [start];
			while (queue.length > 0) {
				const next = queue.pop() as Node;
				if (seen.has(idOf(next))) continue;
				seen.add(idOf(next));
				if (canCall(next)) return true;
				queue.push(...(edges.get(idOf(next)) ?? []));
			}
			return false;
		};
		const routes = new Set<string>();
		const other = new Set<string>();
		const consumed = new Set<string>();
		for (const [, node] of nodes) {
			const fn = this.load(node.file).functions.get(node.name);
			if (!fn) continue;
			if (!callsWithin(node, 2)) continue;
			for (const path of fn.paths) {
				const keys = this.routeKeysFor(path);
				for (const key of keys) routes.add(key);
				if (keys.length === 0 && this.isPathLike(path) && !this.isConsolePath(path)) other.add(this.normalize(path));
			}
		}
		// A function that sends `${getter}${PREFIX}${path}` takes the rest of the path from its callers: each call to it
		// names the target as the prefix and its first argument. An argument that is not a string or template is a
		// target this analyzer cannot read.
		const prefixed = new Set([...nodes.values()].filter((node) => this.load(node.file).functions.get(node.name)?.prefix !== undefined).map(idOf));
		for (const node of nodes.values()) {
			const module = this.load(node.file);
			for (const call of module.functions.get(node.name)?.calls ?? []) {
				const target = module.functions.has(call.callee)
					? { file: node.file, name: call.callee }
					: (() => {
							const imported = module.imports.get(call.callee);
							return imported ? this.resolveExport(imported.from, imported.name) : null;
						})();
				if (!(target && prefixed.has(idOf(target)))) continue;
				const prefix = this.load(target.file).functions.get(target.name)?.prefix as string;
				if (call.arg === null) {
					other.add(`${call.callee}(<a path this analyzer cannot read>)`);
					continue;
				}
				consumed.add(call.arg);
				for (const key of this.routeKeysFor(`${prefix}${call.arg}`)) routes.add(key);
				if (this.routeKeysFor(`${prefix}${call.arg}`).length === 0 && !this.isConsolePath(`${prefix}${call.arg}`))
					other.add(this.normalize(`${prefix}${call.arg}`));
			}
		}
		for (const path of consumed) other.delete(this.normalize(path));
		// A prefixed function handed on as a value (`request = requestReachability`) is called with paths this walk
		// cannot tie to a call. Such a path is not left over when it lands on a console page or handler behind a
		// prefix in the walk; it never adds a server route, because that would list calls nobody makes.
		const prefixes = [...nodes.values()].flatMap((node) => {
			const prefix = this.load(node.file).functions.get(node.name)?.prefix;
			return prefix ? [prefix] : [];
		});
		for (const path of [...other])
			if (prefixes.some((prefix) => this.isConsolePath(`${prefix}${path}`))) other.delete(path);

		// Fail closed. Anything the walk reached but cannot follow keeps the entry open: it may call a route this list
		// does not name, and a settled route beside it must not make the entry look complete.
		const where = (node: Node) => `${this.relative(node.file)}#${node.name}`;
		const calleeOf = (node: Node, name: string): Node | null => {
			const module = this.load(node.file);
			if (module.functions.has(name)) return { file: node.file, name };
			const imported = module.imports.get(name);
			return imported ? this.resolveExport(imported.from, imported.name) : null;
		};
		// The parameters of each function that choose the path a `fetch` sends to, through any depth of wrappers.
		const pathParams = new Map<string, Set<number>>();
		for (const node of nodes.values()) {
			const fn = this.load(node.file).functions.get(node.name);
			pathParams.set(idOf(node), new Set([...(fn?.fetchParams ?? [])].map((param) => fn?.params.indexOf(param) ?? -1).filter((index) => index >= 0)));
		}
		for (let changed = true; changed; ) {
			changed = false;
			for (const node of nodes.values()) {
				const fn = this.load(node.file).functions.get(node.name);
				const mine = pathParams.get(idOf(node));
				if (!(fn && mine)) continue;
				for (const call of fn.calls) {
					const target = calleeOf(node, call.callee);
					for (const index of target ? (pathParams.get(idOf(target)) ?? []) : []) {
						const own = fn.params.indexOf(call.args[index]?.param ?? "");
						if (own >= 0 && !mine.has(own)) {
							mine.add(own);
							changed = true;
						}
					}
				}
			}
		}
		const isExternal = (file: string, name: string): boolean => {
			const module = this.load(file);
			const imported = module.imports.get(name);
			if (imported) return this.load(imported.from).externalStar || this.load(imported.from).externalNames.has(imported.name) || this.load(imported.from).reexports.some((reexport) => reexport.exported === name && this.load(reexport.from).externalNames.has(reexport.local ?? name));
			return false;
		};
		// An entry whose own argument chooses the path a server call goes to: the browser names the destination.
		for (const name of starts) {
			const start = { file, name };
			const own = this.load(file).functions.get(name);
			if (own && !this.load(file).client && (pathParams.get(idOf(start))?.size ?? 0) > 0) other.add(`the caller chooses the path (${where(start)})`);
		}
		for (const node of nodes.values()) {
			const module = this.load(node.file);
			const fn = module.functions.get(node.name);
			// A client component runs in the person's own browser: its calls carry the browser's own cookies.
			if (!fn || module.client) continue;
			// A send whose address or headers the walk cannot read keeps the entry open: unresolved is not proof of anonymous.
			for (const found of fn.fetchHoles) other.add(`${found} (${where(node)})`);
			for (const found of fn.holes) other.add(`${found} (${where(node)})`);
			for (const call of fn.calls) {
				if (module.unresolvedImports.has(call.callee))
					other.add(`a call to ${call.callee}, imported from a file the walk cannot find (${where(node)})`);
				const target = calleeOf(node, call.callee);
				if (!target && module.imports.has(call.callee) && !isExternal(node.file, call.callee))
					other.add(`a call to ${call.callee}, imported by a name the walk cannot resolve to a function (${where(node)})`);
				for (const index of target ? (pathParams.get(idOf(target)) ?? []) : []) {
					const targetFn = target ? this.load(target.file).functions.get(target.name) : undefined;
					const supplies = fn.sessionCapable || (targetFn?.sessionCapable ?? false) || (targetFn?.fetchCarries ?? false);
					const argument = call.args[index];
					if (supplies && (!argument || (argument.text === null && argument.param === null)))
						other.add(`a path handed to ${call.callee} that the walk cannot read (${where(node)})`);
				}
			}
			// A path in a function that reaches a server call only beyond the two-call limit was read as a link.
			if (!callsWithin(node, 2) && reachesCall(node) && fn.paths.some((path) => this.isPathLike(path)))
				other.add(`a path that reaches a server call only beyond the walk's two-call limit (${where(node)})`);
		}
		// The sends that may carry a session: each `fetch` call, named by its function and its place in the function's source
		// order (`file#fn@2`), whose headers may hold one or whose function names the session helper. A client component
		// sends from the person's own browser.
		const sites = [...nodes.values()]
			.flatMap((node) => {
				const module = this.load(node.file);
				const fn = module.functions.get(node.name);
				if (!fn || module.client) return [];
				return fn.fetches.flatMap((found, index) => (found.carries || fn.sessionCapable ? [`${where(node)}@${index + 1}`] : []));
			})
			.sort();
		return { other: [...other].sort(), routes: [...routes].sort(), sites };
	}

	/**
	 * The send, named as the reports name it (`relative/file.ts#name@n`: the n-th `fetch` call in that top-level function),
	 * whose call is on this line of this file. Null when the line is in no function, holds no `fetch` call, or holds more
	 * than one: an uncertain place is never named.
	 */
	sendAt(file: string, line: number): string | null {
		let found: { name: string; size: number } | null = null;
		for (const [name, fn] of this.load(file).functions) {
			if (!fn.range || line < fn.range.start || line > fn.range.end) continue;
			const size = fn.range.end - fn.range.start;
			if (!found || size < found.size) found = { name, size };
		}
		const fn = found ? this.load(file).functions.get(found.name) : undefined;
		const here = (fn?.fetches ?? []).flatMap((call, index) => (call.line === line ? [index] : []));
		return found && here.length === 1 ? `${this.relative(file)}#${found.name}@${(here[0] as number) + 1}` : null;
	}

	/** A file as the reports name it: relative to the console source when it is inside it. */
	private relative(file: string): string {
		return relative(this.aliasRoot, file);
	}
}

/** A manifest route key (`AS POST /_ref/runs/:id`) as a matcher for a path found in code. */
export function routePatternFor(key: string): RoutePattern | null {
	const [listener, , path] = key.split(" ");
	if (!(path && (listener === "AS" || listener === "RS"))) return null;
	const route = path.replace(/\/$/, "").split("/").slice(1);
	if (route.length === 0 || (route.length === 1 && route[0] === "")) return null;
	return {
		key,
		matches: (code) => {
			const catchAll = route[route.length - 1]?.startsWith("*");
			if (catchAll ? code.length < route.length : code.length !== route.length) return false;
			return route.every(
				(part, index) =>
					part.startsWith("*") || part.startsWith(":") || code[index] === ":x" || code[index] === part,
			);
		},
	};
}

/** A console page or route key (`console page /activity/[traceId]`) as a matcher for a path in code. */
export function pagePatternFor(key: string): RoutePattern | null {
	const path = key.split(" ").at(-1);
	if (!path?.startsWith("/")) return null;
	const converted = path
		.split("/")
		.map((part) => (part.startsWith("[[...") || part.startsWith("[...") ? `*${part}` : part.startsWith("[") ? ":p" : part))
		.join("/");
	const pattern = routePatternFor(`AS GET ${converted}`);
	return pattern ? { key, matches: pattern.matches } : null;
}
