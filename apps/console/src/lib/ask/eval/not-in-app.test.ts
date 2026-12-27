// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import test from "node:test";
import { REPO_ROOT } from "../../source-scan.ts";

/** A module path, in an import, export or require, that goes through a folder named `eval`. */
const EVAL_MODULE = /(?:from|import|require)\s*\(?\s*["'`][^"'`\n]*\/eval(?:\/[^"'`\n]*)?["'`]/;
const app = join(REPO_ROOT, "apps/console");

test("the app never loads the Ask score", () => {
	assert.match('import { CASES } from "@/lib/ask/eval/cases.ts";', EVAL_MODULE);
	assert.match('const x = await import("../eval/run.ts");', EVAL_MODULE);
	assert.match('import { CASES } from "@/lib/ask/eval";', EVAL_MODULE);
	assert.doesNotMatch('import { x } from "@/lib/evaluate.ts";', EVAL_MODULE);
	const files = ["src", "scripts", "claude-extension"].flatMap((folder) =>
		readdirSync(join(app, folder), { recursive: true, encoding: "utf8" })
			.map((file) => join(folder, file))
			.filter((file) => /\.[cm]?[jt]sx?$/.test(file)),
	);
	assert.ok(files.length > 500, "the search read too few files");
	const loading = files.filter(
		(file) =>
			!file.startsWith(join("src/lib/ask/eval", sep)) &&
			EVAL_MODULE.test(readFileSync(join(app, file), "utf8")),
	);
	assert.deepEqual(
		loading,
		[],
	);
});
