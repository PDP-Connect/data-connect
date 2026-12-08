// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every live reference to the old owner resolvers in server code, read from
 * the syntax tree, as `file -> "<containing handler> | <statement>" -> times`.
 *
 * - A reference is an identifier (or the `ownerAuth.subjectId` property
 *   access) in the tree, so comments and strings never count, and two
 *   references on one line count twice.
 * - The containing handler is the chain, outermost first, of enclosing named
 *   functions, route-style calls with a string first argument (`app.get("/x")`
 *   is `app.get("/x")`), and anonymous callbacks named by callee and argument
 *   position (`fn <arg 1 of app.get>`; same-position siblings get `#n`).
 * - The statement is the tokens of the nearest enclosing statement,
 *   declaration, property or arrow body, joined by single spaces, with nested
 *   blocks shown as `{…}`; a bare property or parameter adds the first eight
 *   tokens of what holds it. Tokens carry no layout, so reformatting changes
 *   nothing, while editing the call, moving it to another handler or file, or
 *   splitting two references apart changes a key.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const ROOT = new URL("../../..", import.meta.url).pathname;
const LEGACY_NAMES = new Set([
	"getOwnerSubjectId",
	"getOwnerTokenSubjectId",
	"ownerSubjectIdForBindings",
	"OWNER_AUTH_DEFAULT_SUBJECT_ID",
	"REFERENCE_OWNER_SUBJECT_ID",
]);

function isLegacyReference(node: ts.Node): boolean {
	if (ts.isIdentifier(node)) return LEGACY_NAMES.has(node.text);
	// `ownerAuth.subjectId` and `<anything>.ownerAuth.subjectId`
	if (ts.isPropertyAccessExpression(node) && node.name.text === "subjectId") {
		const target = node.expression;
		return (
			(ts.isIdentifier(target) && target.text === "ownerAuth") ||
			(ts.isPropertyAccessExpression(target) &&
				target.name.text === "ownerAuth")
		);
	}
	return false;
}

function serverFiles(dir = "server"): string[] {
	return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(
		(entry) => {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) return serverFiles(path);
			return entry.name.endsWith(".ts") ? [path] : [];
		},
	);
}

function rawTokens(node: ts.Node, source: ts.SourceFile): string[] {
	if (ts.isBlock(node)) return ["{…}"];
	const children = node.getChildren(source);
	if (children.length === 0) return [node.getText(source)];
	return children.flatMap((child) => rawTokens(child, source));
}

/**
 * The tokens of a node with no layout; a nested block is shown as `{…}`. A
 * trailing comma and a closing semicolon are optional style, so they are dropped.
 */
function tokens(node: ts.Node, source: ts.SourceFile): string[] {
	const all = rawTokens(node, source).filter(
		(token, index, list) =>
			!(token === "," && [")", "]", "}"].includes(list[index + 1] ?? "")),
	);
	return all.at(-1) === ";" ? all.slice(0, -1) : all;
}

function isFunctionLike(
	node: ts.Node,
): node is ts.ArrowFunction | ts.FunctionExpression {
	return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/** A name for a function or route call that a layout change cannot alter. */
function baseLabel(node: ts.Node, source: ts.SourceFile): string | null {
	if (
		(ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
		node.name
	)
		return `fn ${node.name.getText(source)}`;
	if (isFunctionLike(node)) {
		const parent = node.parent;
		if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent))
			return `fn ${parent.name.getText(source)}`;
		if (ts.isCallExpression(parent)) {
			const position = parent.arguments.indexOf(node as ts.Expression);
			const callee = tokens(parent.expression, source).join("");
			return `fn <arg ${position} of ${callee}>`;
		}
		return "fn <anonymous>";
	}
	if (ts.isCallExpression(node)) {
		const first = node.arguments[0];
		if (first && ts.isStringLiteralLike(first))
			return `${tokens(node.expression, source).join("")}(${JSON.stringify(first.text)})`;
	}
	return null;
}

/** Labels for every handler-like node, with `#n` where siblings would collide. */
function handlerLabels(source: ts.SourceFile): Map<ts.Node, string> {
	const labels = new Map<ts.Node, string>();
	const groups = new Map<string, ts.Node[]>();
	const visit = (node: ts.Node): void => {
		const label = baseLabel(node, source);
		if (label !== null) {
			labels.set(node, label);
			const group = `${node.parent ? node.parent.pos : 0}:${label}`;
			groups.set(group, [...(groups.get(group) ?? []), node]);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	for (const nodes of groups.values()) {
		if (nodes.length < 2) continue;
		nodes.forEach((node, index) => {
			labels.set(node, `${labels.get(node)}#${index + 1}`);
		});
	}
	return labels;
}

function container(node: ts.Node, labels: Map<ts.Node, string>): string {
	const chain: string[] = [];
	for (let at: ts.Node | undefined = node; at; at = at.parent) {
		const label = labels.get(at);
		if (label) chain.unshift(label);
	}
	return chain.join(" > ") || "<top level>";
}

function anchorOf(node: ts.Node): ts.Node {
	for (let at: ts.Node = node; at.parent; at = at.parent) {
		const parent = at.parent;
		if (
			(at.kind >= ts.SyntaxKind.FirstStatement &&
				at.kind <= ts.SyntaxKind.LastStatement) ||
			ts.isImportDeclaration(at) ||
			ts.isFunctionDeclaration(at) ||
			ts.isMethodDeclaration(at) ||
			ts.isVariableDeclaration(at) ||
			ts.isPropertyAssignment(at) ||
			ts.isShorthandPropertyAssignment(at) ||
			ts.isParameter(at) ||
			(ts.isArrowFunction(parent) && parent.body === at)
		)
			return at;
	}
	return node;
}

/** Reference keys for one file's source text. */
export function referencesInSource(
	file: string,
	original: string,
): Record<string, number> {
	const source = ts.createSourceFile(
		file,
		original,
		ts.ScriptTarget.Latest,
		true,
	);
	const labels = handlerLabels(source);
	const found: Record<string, number> = {};
	const visit = (node: ts.Node): void => {
		if (isLegacyReference(node)) {
			const anchor = anchorOf(node);
			const text = tokens(anchor, source).join(" ");
			// A bare property or parameter says little: add where it sits.
			const outer =
				ts.isPropertyAssignment(anchor) ||
				ts.isShorthandPropertyAssignment(anchor) ||
				ts.isParameter(anchor)
					? ` @ ${tokens(anchorOf(anchor.parent), source).slice(0, 8).join(" ")}`
					: "";
			const key = `${container(node, labels)} | ${text}${outer}`;
			found[key] = (found[key] ?? 0) + 1;
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

export function legacyResolverReferences(): Record<
	string,
	Record<string, number>
> {
	const found: Record<string, Record<string, number>> = {};
	for (const file of serverFiles().sort()) {
		const forFile = referencesInSource(
			file,
			readFileSync(join(ROOT, file), "utf8"),
		);
		if (Object.keys(forFile).length > 0) found[file] = forFile;
	}
	return found;
}

const AUTHORITY_TYPES = new Set([
	"ReadAuthority",
	"OwnDataAuthority",
	"ServerPagesAuthority",
]);

/**
 * Where a source file asserts a value to a read authority type: `x as T`,
 * `<T>x`, `x satisfies T` is not an assertion and is ignored. A name counts as
 * the type when it is one of them, an alias of a name that counts (`type A =
 * ReadAuthority; type B = A`, in any order), a renamed import of one
 * (`import { ReadAuthority as RA }`), or, across files, an exported alias or
 * import of a name another file made one (matched by name, so an unrelated
 * type with the same name is a false alarm, never a miss). A cast through
 * `never` or `unknown` to some other type is not visible here; the runtime
 * check in `server/read-authority.ts` is what stops those.
 */
export function readAuthorityCastsAcross(
	files: Readonly<Record<string, string>>,
): string[] {
	const sources = Object.entries(files).map(
		([file, text]) =>
			[
				file,
				ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true),
			] as const,
	);
	const names = new Set(AUTHORITY_TYPES);
	// Grow the set until a whole pass over every file adds nothing.
	for (let grew = true; grew; ) {
		grew = false;
		const add = (name: string) => {
			if (!names.has(name)) {
				names.add(name);
				grew = true;
			}
		};
		for (const [, source] of sources) {
			const visit = (node: ts.Node): void => {
				if (
					ts.isTypeAliasDeclaration(node) &&
					ts.isTypeReferenceNode(node.type) &&
					names.has(node.type.typeName.getText(source))
				)
					add(node.name.text);
				if (
					ts.isImportSpecifier(node) &&
					names.has((node.propertyName ?? node.name).text)
				)
					add(node.name.text);
				ts.forEachChild(node, visit);
			};
			visit(source);
		}
	}
	const offenders: string[] = [];
	for (const [file, source] of sources) {
		const visit = (node: ts.Node): void => {
			if (
				(ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
				ts.isTypeReferenceNode(node.type) &&
				names.has(node.type.typeName.getText(source))
			) {
				const line = source.getLineAndCharacterOfPosition(
					node.getStart(source),
				);
				offenders.push(`${file}:${line.line + 1}`);
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	return offenders;
}

export function readAuthorityCasts(file: string, original: string): string[] {
	return readAuthorityCastsAcross({ [file]: original });
}
