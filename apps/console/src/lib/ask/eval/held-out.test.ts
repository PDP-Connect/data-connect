// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HELD_OUT_ENV, heldOutVerdict, loadHeldOut } from "./held-out.ts";

test("held-out absence is not counted and invalid files only report file/code", (t) => {
	assert.equal(heldOutVerdict(loadHeldOut({}), false), "not-provided");
	assert.equal(heldOutVerdict(loadHeldOut({}), true), "fail");
	const dir = mkdtempSync(join(tmpdir(), "synthetic-eval-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "broken.json"),
		JSON.stringify({ question: "fixture-private-word" }),
	);
	const result = loadHeldOut({ [HELD_OUT_ENV]: dir });
	assert.equal(result.status, "invalid");
	assert.ok(JSON.stringify(result).includes("broken.json"));
	assert.ok(!JSON.stringify(result).includes("fixture-private-word"));
});
