// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which authorization-server routes a console page, route handler or server action forwards to.
 *
 * `console-reach.ts` follows imports module by module, so one shared client module makes every entry that
 * imports it "reach" every route the module names. This follows calls instead: from the entry's own functions,
 * through the functions they name (in the same file, or imported by name), to the route paths those functions
 * hold as strings. A path counts when it matches a server route in the access manifest, so a link to a console
 * page is not mistaken for a server call.
 *
 * A path is read from a string, a template string, or the text after `getAsInternalUrl()` / `getRsInternalUrl()`
 * in a template. The method is not read: a path maps to every manifest route that serves it, which can name a
 * method the action never sends. That over-approximates the map, never under-approximates it.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
}

interface ModuleInfo {
	/** Local name to where it comes from. `member` is set for `ns.member` uses of a namespace import. */
	readonly imports: Map<string, { from: string; name: string }>;
	readonly namespaces: Map<string, string>;
	/** `export { a as b } from "x"` and `export * from "x"`. */
	readonly reexports: { from: string; local: string | null; exported: string | null }[];
	readonly functions: Map<string, FunctionInfo>;
}

const URL_GETTERS = new Set(["getAsInternalUrl", "getRsInternalUrl"]);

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

	constructor(files: SourceFiles, aliasRoot: string, routePatterns: RoutePattern[]) {
		this.files = files;
		this.aliasRoot = aliasRoot;
		this.routePatterns = routePatterns;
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

	/** Normalise a path found in code: drop query and fragment, turn `${x}` into `:x`. */
	private routeKeysFor(path: string): string[] {
		const clean = (path.split(/[?#]/)[0] as string).replace(/\/$/, "");
		// "/" alone is every route's root and every page's link; only a longer path names a server route.
		if (!clean.startsWith("/") || clean === "") return [];
		const segments = clean.split("/").slice(1);
		return this.routePatterns.filter((route) => route.matches(segments)).map((route) => route.key);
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
				found = { paths: [], refs: new Set() };
				info.functions.set(name, found);
			}
			return found;
		};
		const collect = (node: ts.Node, into: FunctionInfo): void => {
			const note = (text: string): void => {
				into.paths.push(text);
			};
			if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
				note(node.text);
			} else if (ts.isTemplateExpression(node)) {
				// `${getAsInternalUrl()}/oauth/x/${id}` -> "/oauth/x/:x"; `/_ref/runs/${id}` -> "/_ref/runs/:x".
				const first = node.templateSpans[0];
				const urlPrefixed =
					node.head.text === "" &&
					first &&
					ts.isCallExpression(first.expression) &&
					ts.isIdentifier(first.expression.expression) &&
					URL_GETTERS.has(first.expression.expression.text);
				const pieces = urlPrefixed
					? [first.literal.text, ...node.templateSpans.slice(1).map((span) => `:x${span.literal.text}`)]
					: [node.head.text, ...node.templateSpans.map((span) => `:x${span.literal.text}`)];
				note(pieces.join(""));
			}
			if (ts.isIdentifier(node)) into.refs.add(node.text);
			ts.forEachChild(node, (child) => collect(child, into));
		};

		for (const statement of source.statements) {
			if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
				const target = this.resolveImport(file, statement.moduleSpecifier.text);
				const clause = statement.importClause;
				if (!(target && clause)) continue;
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
				if (!target) continue;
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
				collect(statement, unit(statement.name.text));
				continue;
			}
			if (ts.isVariableStatement(statement)) {
				for (const declaration of statement.declarationList.declarations) {
					if (ts.isIdentifier(declaration.name) && isFunctionLike(declaration.initializer)) {
						collect(declaration.initializer, unit(declaration.name.text));
					} else {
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
		const routes = new Set<string>();
		for (const [, node] of nodes) {
			const fn = this.load(node.file).functions.get(node.name);
			if (!fn) continue;
			if (!callsWithin(node, 2)) continue;
			for (const path of fn.paths) for (const key of this.routeKeysFor(path)) routes.add(key);
		}
		return [...routes].sort();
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
