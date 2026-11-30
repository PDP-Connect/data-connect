// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two counts that may only move with a reviewer. The old owner resolvers fall
 * back to the install's configured owner, which is the read bypass the read
 * authority function (server/read-authority.ts) replaces. Bare timers are
 * background work the route and job inventory cannot see; lane 4 gives each an
 * owner or removes it. A count that grows means new code uses the old path; a
 * count that shrinks means a lane converted one, so lower the number here.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

interface Ratchet {
	legacyResolvers: Record<string, number>;
	timers: { files: Record<string, number>; slice: string };
}

const ratchet = JSON.parse(
	readFileSync(
		new URL("./fixtures/people/read-seam-ratchet.json", import.meta.url),
		"utf8",
	),
) as Ratchet;

const ROOT = new URL("..", import.meta.url).pathname;
const LEGACY = [
	"getOwnerSubjectId(",
	"getOwnerTokenSubjectId(",
	"ownerSubjectIdForBindings(",
	"ownerAuth.subjectId",
	"OWNER_AUTH_DEFAULT_SUBJECT_ID",
	"REFERENCE_OWNER_SUBJECT_ID",
];

function serverFiles(dir = "server"): string[] {
	return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(
		(entry) => {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) return serverFiles(path);
			return entry.name.endsWith(".ts") && entry.name !== "read-authority.ts"
				? [path]
				: [];
		},
	);
}

function scan(count: (source: string) => number): Record<string, number> {
	const found: Record<string, number> = {};
	for (const file of serverFiles().sort()) {
		const n = count(readFileSync(join(ROOT, file), "utf8"));
		if (n > 0) found[file] = n;
	}
	return found;
}

test("old owner resolver call sites do not grow, and shrink only with a reviewer", () => {
	const found = scan((source) =>
		LEGACY.reduce((sum, name) => sum + source.split(name).length - 1, 0),
	);
	assert.deepEqual(
		found,
		ratchet.legacyResolvers,
		"call sites of the old owner resolvers changed: new code must use server/read-authority.ts; a converted route lowers the count in fixtures/people/read-seam-ratchet.json",
	);
});

test("bare setTimeout and setInterval call sites are all listed as known_red against lane 4", () => {
	assert.match(ratchet.timers.slice, /^S[0-6]$/);
	const found = scan(
		(source) => (source.match(/\b(setTimeout|setInterval)\(/g) ?? []).length,
	);
	assert.deepEqual(
		found,
		ratchet.timers.files,
		"timer call sites changed: a new timer needs an owner and an entry in fixtures/people/read-seam-ratchet.json; a removed one lowers the count",
	);
});

test("no file outside read-authority.ts casts a value to a read authority", () => {
	const cast =
		/\bas\s+(?:unknown\s+as\s+)?(?:ReadAuthority|OwnDataAuthority|ServerPagesAuthority)\b/u;
	const roots = ["server", "test", "runtime", "lib", "cli", "scripts"];
	const offenders: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== "node_modules") walk(path);
			} else if (
				/\.(ts|mts|tsx)$/u.test(entry.name) &&
				path !== join("server", "read-authority.ts") &&
				cast.test(readFileSync(join(ROOT, path), "utf8"))
			)
				offenders.push(path);
		}
	};
	for (const root of roots) walk(root);
	assert.deepEqual(
		offenders,
		[],
		"a cast forges a read authority; get one from resolveReadAuthority (tests: test/helpers/people/read-authority.ts)",
	);
});
