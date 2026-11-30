// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every live reference to the old owner resolvers in server code, as
 * `file -> trimmed source line -> times`. Comments are removed first, so a
 * comment or a doc line is not a reference. The line text is the identity of
 * a call site: moving a call to another route changes which file or line it
 * sits on, and editing it changes its text, so either shows up as a diff.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("../../..", import.meta.url).pathname;
const LEGACY = [
	"getOwnerSubjectId",
	"getOwnerTokenSubjectId",
	"ownerSubjectIdForBindings",
	"ownerAuth.subjectId",
	"OWNER_AUTH_DEFAULT_SUBJECT_ID",
	"REFERENCE_OWNER_SUBJECT_ID",
];

function withoutComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//gu, (block) => block.replace(/[^\n]/gu, ""))
		.replace(/(^|[^:"'`])\/\/.*$/gmu, "$1");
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

export function legacyResolverReferences(): Record<
	string,
	Record<string, number>
> {
	const found: Record<string, Record<string, number>> = {};
	for (const file of serverFiles().sort()) {
		const lines = withoutComments(readFileSync(join(ROOT, file), "utf8")).split(
			"\n",
		);
		for (const line of lines) {
			const text = line.trim().replace(/\s+/gu, " ");
			if (!LEGACY.some((name) => text.includes(name))) continue;
			const forFile = found[file] ?? {};
			found[file] = forFile;
			forFile[text] = (forFile[text] ?? 0) + 1;
		}
	}
	return found;
}
