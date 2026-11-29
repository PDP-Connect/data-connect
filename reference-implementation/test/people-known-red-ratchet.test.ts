// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The ratchet itself. `judge` decides whether a people test's outcome agrees
 * with its manifest entry; these cases pin that it fails the build when a
 * known-red test starts passing, when it goes red for the wrong reason, and
 * when a guard stops holding.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
	judge,
	loadPeopleTestManifest,
	type Outcome,
	type PeopleTestEntry,
} from "./helpers/people/known-red.ts";

const red: PeopleTestEntry = {
	failsWith: "reads A's records",
	file: "x.test.ts",
	reason: "r",
	slice: "S2",
	status: "known_red",
};
const guard: PeopleTestEntry = {
	file: "x.test.ts",
	reason: "r",
	slice: "S2",
	status: "green_guard",
};
const passed: Outcome = { kind: "passed" };
const failed = (error: unknown): Outcome => ({ error, kind: "failed" });
const assertionFailure = (message: string) =>
	new assert.AssertionError({ message });

test("known_red that fails for its stated reason is accepted", () => {
	assert.equal(
		judge("t", red, failed(assertionFailure("B reads A's records"))),
		null,
	);
});

test("known_red that starts passing fails the build and names the slice to flip", () => {
	const problem = judge("t", red, passed);
	assert.match(problem ?? "", /now PASSES/);
	assert.match(problem ?? "", /S2/);
	assert.match(problem ?? "", /flip this entry to green_guard/);
});

test("known_red that fails for another assertion is rejected", () => {
	assert.match(
		judge("t", red, failed(assertionFailure("something else"))) ?? "",
		/not for the stated reason/,
	);
});

test("known_red that throws a non-assertion error is rejected as a broken harness", () => {
	assert.match(
		judge("t", red, failed(new TypeError("x is undefined"))) ?? "",
		/harness is broken/,
	);
	assert.match(
		judge("t", red, failed(new Error("ECONNREFUSED"))) ?? "",
		/wrong reason/,
	);
});

test("known_red without failsWith is rejected", () => {
	const { failsWith: _unused, ...withoutReason } = red;
	assert.match(
		judge("t", withoutReason, failed(assertionFailure("x"))) ?? "",
		/needs failsWith/,
	);
});

test("green_guard passes when the protection holds and fails when it stops holding", () => {
	assert.equal(judge("t", guard, passed), null);
	assert.match(
		judge("t", guard, failed(assertionFailure("B read A's record"))) ?? "",
		/green_guard failed/,
	);
});

test("a test with no manifest entry is rejected", () => {
	assert.match(
		judge("t", undefined, passed) ?? "",
		/no entry in people-tests.json/,
	);
});

test("the shipped manifest is well formed", () => {
	const manifest = loadPeopleTestManifest();
	assert.ok(Object.keys(manifest).length >= 10, "ten risks plus guards");
	for (const [id, entry] of Object.entries(manifest)) {
		assert.match(entry.slice, /^S[0-6]$/, `${id}: slice`);
		assert.ok(entry.reason.length > 20, `${id}: reason`);
		assert.ok(entry.file.endsWith(".test.ts"), `${id}: file`);
		if (entry.status === "known_red") {
			assert.ok(entry.failsWith, `${id}: known_red needs failsWith`);
			new RegExp(entry.failsWith, "s");
		}
	}
});
