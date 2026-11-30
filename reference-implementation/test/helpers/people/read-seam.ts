// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every live reference to the old owner resolvers in server code, as
 * `file -> "<containing handler> | <trimmed source line>" -> times`. Comments
 * are removed first, so a comment or a doc line is not a reference. The
 * containing handler is the chain of enclosing functions and route-style calls
 * with a string first argument (`get("/_ref/x")`), outermost first. A call
 * site is therefore identified by where it sits as well as what it says:
 * moving an unchanged line into another handler of the same file, editing it,
 * or moving it to another file each show up as a diff.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const ROOT = new URL("../../..", import.meta.url).pathname;
const LEGACY = [
	"getOwnerSubjectId",
	"getOwnerTokenSubjectId",
	"ownerSubjectIdForBindings",
	"ownerAuth.subjectId",
	"OWNER_AUTH_DEFAULT_SUBJECT_ID",
	"REFERENCE_OWNER_SUBJECT_ID",
];

/** Same length as the input, so offsets match the original source. */
function blankComments(source: string): string {
	const blank = (text: string) => text.replace(/[^\n]/gu, " ");
	return source
		.replace(/\/\*[\s\S]*?\*\//gu, blank)
		.replace(
			/(^|[^:"'`])(\/\/.*)$/gmu,
			(_all, before: string, comment: string) => before + blank(comment),
		);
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

function label(node: ts.Node, source: ts.SourceFile): string | null {
	if (
		(ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
		node.name
	)
		return `fn ${node.name.getText(source)}`;
	if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
		const parent = node.parent;
		if (ts.isVariableDeclaration(parent))
			return `fn ${parent.name.getText(source)}`;
		if (ts.isPropertyAssignment(parent))
			return `fn ${parent.name.getText(source)}`;
		return "fn <anonymous>";
	}
	if (ts.isCallExpression(node)) {
		const first = node.arguments[0];
		if (first && ts.isStringLiteralLike(first))
			return `${node.expression.getText(source)}(${JSON.stringify(first.text)})`;
	}
	return null;
}

function container(source: ts.SourceFile, position: number): string {
	const chain: string[] = [];
	const visit = (node: ts.Node): void => {
		if (position < node.getStart(source) || position >= node.getEnd()) return;
		const name = label(node, source);
		if (name) chain.push(name);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return chain.join(" > ") || "<top level>";
}

/** Reference keys for one file's source text. */
export function referencesInSource(
	file: string,
	original: string,
): Record<string, number> {
	const found: Record<string, number> = {};
	const stripped = blankComments(original);
	let parsed: ts.SourceFile | undefined;
	let offset = 0;
	for (const line of stripped.split("\n")) {
		const lineStart = offset;
		offset += line.length + 1;
		const hit = LEGACY.map((name) => line.indexOf(name)).find(
			(index) => index >= 0,
		);
		if (hit === undefined) continue;
		parsed ??= ts.createSourceFile(file, original, ts.ScriptTarget.Latest, true);
		const text = line.trim().replace(/\s+/gu, " ");
		const key = `${container(parsed, lineStart + hit)} | ${text}`;
		found[key] = (found[key] ?? 0) + 1;
	}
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
