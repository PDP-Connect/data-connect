// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The known-red ratchet for the several-people suite.
 *
 * A test that proves a person can reach another person's data is red until
 * the slice that fixes it lands. CI stays green while it is red, and goes red
 * the moment it turns green without anyone saying so:
 *
 *   known_red    the test must fail, with an assertion whose message matches
 *                `failsWith`. Passing is an error ("flip this entry"). Failing
 *                for any other reason is an error too, so a broken harness can
 *                never pass as a known-red result.
 *   green_guard  the test must pass. It guards behaviour that already holds.
 *
 * The slice that fixes a place flips its entry from `known_red` to
 * `green_guard` in `test/fixtures/people/people-tests.json` in the same PR.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

export type PeopleTestStatus = "known_red" | "green_guard";

export interface PeopleTestEntry {
	/** Regex source that the red assertion message must match. Required for known_red. */
	readonly failsWith?: string;
	/** The test file that registers this id, relative to `test/`. */
	readonly file: string;
	/** What goes wrong today, in one sentence. */
	readonly reason: string;
	/** The slice that fixes it (known_red) or the slice that must keep it true. */
	readonly slice: string;
	readonly status: PeopleTestStatus;
}

export type PeopleTestManifest = Readonly<Record<string, PeopleTestEntry>>;

export type Outcome =
	| { readonly kind: "passed" }
	| { readonly error: unknown; readonly kind: "failed" };

export const PEOPLE_TESTS_MANIFEST_PATH = new URL(
	"../../fixtures/people/people-tests.json",
	import.meta.url,
);

export function loadPeopleTestManifest(): PeopleTestManifest {
	const parsed = JSON.parse(
		readFileSync(PEOPLE_TESTS_MANIFEST_PATH, "utf8"),
	) as { tests: PeopleTestManifest };
	return parsed.tests;
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Decide whether a test outcome agrees with its manifest entry. Returns null
 * when it does, or the message that should fail the build.
 */
export function judge(
	id: string,
	entry: PeopleTestEntry | undefined,
	outcome: Outcome,
): string | null {
	if (!entry) {
		return `${id}: no entry in people-tests.json. Add one as known_red or green_guard.`;
	}
	if (entry.status === "green_guard") {
		return outcome.kind === "passed"
			? null
			: `${id}: green_guard failed, so a protection that held no longer holds: ${describeError(outcome.error)}`;
	}
	if (!entry.failsWith) {
		return `${id}: a known_red entry needs failsWith, the regex its failure message must match.`;
	}
	if (outcome.kind === "passed") {
		return `${id}: known_red now PASSES. ${entry.slice} fixed it, so flip this entry to green_guard in people-tests.json.`;
	}
	const error = outcome.error;
	if (!(error instanceof assert.AssertionError)) {
		return `${id}: known_red failed for the wrong reason (not an assertion, so the harness is broken): ${describeError(error)}`;
	}
	if (!new RegExp(entry.failsWith, "s").test(error.message)) {
		return `${id}: known_red failed, but not for the stated reason /${entry.failsWith}/. It said: ${error.message}`;
	}
	return null;
}

const registered = new Set<string>();
const executed = new Set<string>();

/**
 * Register one people test. `id` must name an entry in people-tests.json.
 * The body asserts what the product SHOULD do; the ratchet turns its failure
 * into a pass while the entry is known_red.
 */
export function peopleTest(id: string, body: () => Promise<void>): void {
	registered.add(id);
	test(id, async () => {
		executed.add(id);
		const entry = loadPeopleTestManifest()[id];
		let outcome: Outcome = { kind: "passed" };
		try {
			await body();
		} catch (error) {
			outcome = { error, kind: "failed" };
		}
		const problem = judge(id, entry, outcome);
		if (problem) {
			throw new Error(problem);
		}
		if (entry?.status === "known_red" && outcome.kind === "failed") {
			console.log(
				`# known_red ${id} (fixed by ${entry.slice}): ${describeError(outcome.error).slice(0, 300)}`,
			);
		}
	});
}

/**
 * Fail if the manifest names a test in `file` that the file never registered,
 * so a manifest entry cannot outlive its test, and fail if a registered test did
 * not run in this process. `people-known-red-ratchet.test.ts` also reconciles
 * the files themselves, so removing a file or its call to this function fails
 * there. Call once, last, per file.
 */
export function registerCompletenessCheck(file: string): void {
	test(`${file}: every people-tests.json entry for this file has a test`, () => {
		const owned = Object.entries(loadPeopleTestManifest())
			.filter(([, entry]) => entry.file === file)
			.map(([id]) => id);
		const missing = owned.filter((id) => !registered.has(id));
		assert.deepEqual(missing, [], "manifest entries with no registered test");
		// Registered is not run: a name filter or a skipped test would leave the
		// body unexecuted while the entry still looks covered.
		const notRun = owned.filter((id) => !executed.has(id));
		assert.deepEqual(notRun, [], "manifest entries whose test did not run");
	});
}
