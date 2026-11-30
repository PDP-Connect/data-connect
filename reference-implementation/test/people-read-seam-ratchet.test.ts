// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The old owner resolvers fall back to the install's configured owner, which is
 * the read bypass the read authority function (server/read-authority.ts)
 * replaces. Each live reference to one is listed by file and source line
 * (comments do not count). A reference that is added, edited or moved fails
 * here until a reviewer edits the fixture; a route that moves to the read
 * authority removes its lines from it.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	legacyResolverReferences,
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
	const before = `
app.get("/_ref/a", (req, res) => {
	${call}
});
app.get("/_ref/b", (req, res) => {
	res.end();
});
`;
	const after = `
app.get("/_ref/a", (req, res) => {
	res.end();
});
app.get("/_ref/b", (req, res) => {
	${call}
});
`;
	const was = referencesInSource("server/x.ts", before);
	const now = referencesInSource("server/x.ts", after);
	assert.deepEqual(Object.values(was), [1]);
	assert.deepEqual(Object.values(now), [1]);
	assert.notDeepEqual(was, now);
	assert.match(Object.keys(was)[0] ?? "", /get\("\/_ref\/a"\)/u);
	assert.match(Object.keys(now)[0] ?? "", /get\("\/_ref\/b"\)/u);
});

test("a legacy name inside a comment is not a reference", () => {
	assert.deepEqual(
		referencesInSource(
			"server/x.ts",
			"// getOwnerSubjectId(req)\n/* getOwnerSubjectId */\nconst a = 1;\n",
		),
		{},
	);
});

test("no file outside read-authority.ts casts a value to a read authority", () => {
	const root = new URL("..", import.meta.url).pathname;
	const cast =
		/\bas\s+(?:unknown\s+as\s+)?(?:ReadAuthority|OwnDataAuthority|ServerPagesAuthority)\b/u;
	const offenders: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== "node_modules") walk(path);
			} else if (
				/\.(ts|mts|tsx)$/u.test(entry.name) &&
				path !== join("server", "read-authority.ts") &&
				cast.test(readFileSync(join(root, path), "utf8"))
			)
				offenders.push(path);
		}
	};
	for (const dir of ["server", "test", "runtime", "lib", "cli", "scripts"])
		walk(dir);
	assert.deepEqual(
		offenders,
		[],
		"a cast forges a read authority; get one from resolveReadAuthority (tests: test/helpers/people/read-authority.ts)",
	);
});
