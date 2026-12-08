// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A later slice must not loosen the several-people harness without saying so.
 * `fixtures/people/harness-guards.json` lists what each guard file must still
 * contain. Editing a guard file so one of those lines disappears fails here;
 * changing the list is a reviewed change with its reason in the same commit.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

interface Snapshot {
	guards: { file: string; mustContain: string[]; why: string }[];
	manifestNeverWeaker: { keys: string[]; why: string };
}

const snapshot = JSON.parse(
	readFileSync(join(root, "test/fixtures/people/harness-guards.json"), "utf8"),
) as Snapshot;

test("each guard file still holds every check the snapshot lists", () => {
	for (const guard of snapshot.guards) {
		const source = readFileSync(join(root, guard.file), "utf8");
		for (const fragment of guard.mustContain) {
			assert.ok(
				source.includes(fragment),
				`${guard.file} no longer contains: ${fragment}\n(${guard.why})\nIf the change is intended, edit test/fixtures/people/harness-guards.json with the reason.`,
			);
		}
	}
});

test("a person's own sign-in routes stay class person with evidence or an explicit cannot_drive reason", () => {
	const manifest = JSON.parse(
		readFileSync(join(root, "test/fixtures/people/access-manifest.json"), "utf8"),
	) as { entries: Record<string, { class?: string; evidence?: string; reason?: string; note?: string; result?: string }> };
	for (const key of snapshot.manifestNeverWeaker.keys) {
		const entry = manifest.entries[key];
		assert.ok(entry, `${key} has no manifest entry`);
		assert.equal(entry.class, "person", `${key} must stay class person`);
		const cited = `${entry.reason ?? ""} ${entry.note ?? ""}`;
		assert.ok(
			cited.includes("people-own-sign-in.test.ts") || entry.evidence === "replayed" ||
				(entry.result === "cannot_drive" && !!entry.reason?.trim()),
			`${key} must cite its two-person test, be replayed, or explain why it cannot be driven`,
		);
	}
});
