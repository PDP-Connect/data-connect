// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The old owner resolvers fall back to the install's configured owner, which is
 * the read bypass the read authority function (server/read-authority.ts)
 * replaces. Each live reference to one is listed by file, containing handler
 * and statement (see helpers/people/read-seam.ts; comments and layout do not
 * count). A reference that is added, edited, split or moved to another handler
 * or file fails here until a reviewer edits the fixture; a route that moves to
 * the read authority removes its entries from it.
 *
 * The cast scan is narrower than the runtime check: it finds `x as T` and
 * `<T>x` for the authority types and same-file aliases of them, and misses a
 * cast through `never`/`unknown` to something else. `isMintedReadAuthority`
 * (tested in people-read-authority.test.ts) is what actually rejects a forged
 * authority.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	legacyResolverReferences,
	readAuthorityCasts,
	readAuthorityCastsAcross,
	referencesInSource,
} from "./helpers/people/read-seam.ts";

const expected = JSON.parse(
	readFileSync(
		new URL("./fixtures/people/read-seam-ratchet.json", import.meta.url),
		"utf8",
	),
) as { legacyResolvers: Record<string, Record<string, number>> };

test("live references to the old owner resolvers are exactly the listed call sites", () => {
	assert.deepEqual(
		legacyResolverReferences(),
		expected.legacyResolvers,
		"a call site of the old owner resolvers was added, edited or moved: new reads must use server/read-authority.ts; a converted route removes its lines from fixtures/people/read-seam-ratchet.json",
	);
});

test("moving an unchanged call into another handler of the same file changes the listing", () => {
	const call = "const owner = getOwnerSubjectId(req);";
	const was = referencesInSource(
		"server/x.ts",
		`app.get("/_ref/a", (req, res) => { ${call} });\napp.get("/_ref/b", (req, res) => { res.end(); });`,
	);
	const now = referencesInSource(
		"server/x.ts",
		`app.get("/_ref/a", (req, res) => { res.end(); });\napp.get("/_ref/b", (req, res) => { ${call} });`,
	);
	assert.deepEqual(Object.values(was), [1]);
	assert.deepEqual(Object.values(now), [1]);
	assert.notDeepEqual(was, now);
	assert.match(Object.keys(was)[0] ?? "", /app\.get\("\/_ref\/a"\)/u);
	assert.match(Object.keys(now)[0] ?? "", /app\.get\("\/_ref\/b"\)/u);
});

test("two legacy calls on one line count twice, and splitting them apart changes the listing", () => {
	const together = referencesInSource(
		"server/x.ts",
		"function h(req) { return [getOwnerSubjectId(req), getOwnerSubjectId(req)]; }",
	);
	assert.deepEqual(Object.values(together), [2]);
	const split = referencesInSource(
		"server/x.ts",
		"function h(req) {\n const a = getOwnerSubjectId(req);\n const b = getOwnerSubjectId(req);\n return [a, b]; }",
	);
	assert.notDeepEqual(together, split);
	assert.equal(
		Object.values(split).reduce((sum, n) => sum + n, 0),
		2,
	);
});

test("layout, comments and strings do not change the listing", () => {
	const plain = referencesInSource(
		"server/x.ts",
		'app.get("/_ref/a", (req, res) => { const owner = getOwnerSubjectId(req); });',
	);
	const reformatted = referencesInSource(
		"server/x.ts",
		`app.get(
	"/_ref/a",
	(req, res) => {
		// getOwnerSubjectId(req) in a comment
		/* getOwnerSubjectId */
		const label = "getOwnerSubjectId";
		const owner =
			getOwnerSubjectId(
				req,
			);
	},
);`,
	);
	assert.deepEqual(reformatted, plain);
});

test("sibling callbacks in one route are told apart", () => {
	const keys = Object.keys(
		referencesInSource(
			"server/x.ts",
			'app.get("/_ref/a", first, (req, res) => { getOwnerSubjectId(req); }, (req, res) => { getOwnerSubjectId(req); });',
		),
	);
	assert.equal(keys.length, 2);
	assert.match(keys.join("\n"), /<arg 2 of app\.get>/u);
	assert.match(keys.join("\n"), /<arg 3 of app\.get>/u);
	const twin = Object.keys(
		referencesInSource(
			"server/x.ts",
			"function h() { [1].map((x) => getOwnerSubjectId(x)); [2].map((x) => getOwnerSubjectId(x)); }",
		),
	);
	assert.equal(new Set(twin).size, 2, "identical sibling callbacks get #n");
});

test("the authority cast scan finds casts, aliases and angle brackets, not comments or strings", () => {
	assert.deepEqual(
		readAuthorityCasts(
			"x.ts",
			"const a = x as ReadAuthority;\nconst b = y as unknown as OwnDataAuthority;\ntype Mine = ServerPagesAuthority;\nconst c = z as Mine;\nconst d = <ReadAuthority>w;",
		),
		["x.ts:1", "x.ts:2", "x.ts:4", "x.ts:5"],
	);
	assert.deepEqual(
		readAuthorityCasts(
			"x.ts",
			'// x as ReadAuthority\nconst s = "x as ReadAuthority";\nconst t = x as Other;',
		),
		[],
	);
});

test("a chain of aliases is followed, in any order, through a rename, and across two files", () => {
	// `a = authority; b = a; use b`, with the chain declared after its use.
	assert.deepEqual(
		readAuthorityCasts(
			"x.ts",
			"type A = ReadAuthority;\ntype B = A;\nconst c = x as B;",
		),
		["x.ts:3"],
	);
	assert.deepEqual(
		readAuthorityCasts(
			"x.ts",
			"const c = x as B;\ntype B = A;\ntype A = ReadAuthority;",
		),
		["x.ts:1"],
	);
	// A renamed import.
	assert.deepEqual(
		readAuthorityCasts(
			"x.ts",
			'import type { ReadAuthority as RA } from "./read-authority.ts";\nconst c = x as RA;',
		),
		["x.ts:2"],
	);
	// Two files: the alias is exported from one and cast in the other, also renamed.
	assert.deepEqual(
		readAuthorityCastsAcross({
			"a.ts": "export type Mine = ReadAuthority;",
			"b.ts": 'import type { Mine as Yours } from "./a.ts";\ntype Again = Yours;\nconst c = x as Again;',
		}),
		["b.ts:3"],
	);
	// A type that merely shares a name with nothing is not flagged.
	assert.deepEqual(
		readAuthorityCastsAcross({
			"a.ts": "export type Mine = Other;",
			"b.ts": 'import type { Mine } from "./a.ts";\nconst c = x as Mine;',
		}),
		[],
	);
});

test("no file outside read-authority.ts casts a value to a read authority", () => {
	const root = new URL("..", import.meta.url).pathname;
	const files: Record<string, string> = {};
	const walk = (dir: string) => {
		for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!["node_modules", "dist", ".git"].includes(entry.name)) walk(path);
			} else if (/\.(ts|mts|cts|tsx)$/u.test(entry.name))
				files[path] = readFileSync(join(root, path), "utf8");
		}
	};
	walk(".");
	assert.deepEqual(
		readAuthorityCastsAcross(files).filter(
			(offender) => !offender.startsWith(`${join("server", "read-authority.ts")}:`),
		),
		[],
		"a cast forges a read authority; get one from resolveReadAuthority (tests: test/helpers/people/read-authority.ts)",
	);
});
