// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The route and job inventory. Every server route, console page, route
 * handler, server action and background job is listed by a generator, and
 * `fixtures/people/access-manifest.json` must hold an entry for each with the
 * expected result when person B acts on person A's thing. A new route or job
 * with no entry fails here. An entry for something that no longer exists fails
 * too. Entries marked `evidence: "replayed"` are also replayed against the
 * running two-person world, so a `known_red` route that stops leaking, or a
 * `refused` route that stops refusing, fails until its entry is updated.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";

import { replayRoutes } from "./helpers/people/access-replay.ts";
import {
	consoleKeys,
	jobKeys,
	serverRouteKeys,
} from "./helpers/people/inventory.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

type Entry =
	| {
			kind?: string;
			evidence?: string;
			note?: string;
			result: "refused";
			status: number;
	  }
	| {
			kind?: string;
			evidence?: string;
			reason: string;
			result: "not_applicable";
			status?: number;
	  }
	| {
			kind?: string;
			evidence?: string;
			note: string;
			result: "known_red";
			slice: string;
	  }
	| {
			kind?: string;
			evidence?: string;
			question: string;
			result: "needs_decision";
	  };

interface Manifest {
	entries: Record<string, Entry>;
	jobKinds: string[];
}

const manifest = JSON.parse(
	readFileSync(
		new URL("./fixtures/people/access-manifest.json", import.meta.url),
		"utf8",
	),
) as Manifest;

let world: PeopleWorld;
let inventory: string[];

before(async () => {
	world = await startPeopleWorld();
	const console_ = consoleKeys();
	inventory = [
		...serverRouteKeys(world.server as never),
		...console_.routes,
		...console_.actions,
		...jobKeys(world.server),
		...manifest.jobKinds.map((kind) => `job kind ${kind}`),
	];
});

after(async () => {
	await world.close();
});

test("every route, console page and action, and job has a manifest entry, and no entry is stale", () => {
	const entries = new Set(Object.keys(manifest.entries));
	const found = new Set(inventory);
	const missing = [...found].filter((key) => !entries.has(key));
	const stale = [...entries].filter((key) => !found.has(key));
	assert.deepEqual(
		missing,
		[],
		"add these to test/fixtures/people/access-manifest.json (refused, not_applicable, known_red or needs_decision)",
	);
	assert.deepEqual(
		stale,
		[],
		"these manifest entries name something that no longer exists",
	);
});

test("every entry states its result with the field that result requires", () => {
	for (const [key, entry] of Object.entries(manifest.entries)) {
		switch (entry.result) {
			case "refused":
				assert.ok(
					Number.isInteger(entry.status),
					`${key}: refused needs a status`,
				);
				break;
			case "not_applicable":
				assert.ok(
					entry.reason.length > 10,
					`${key}: not_applicable needs a reason`,
				);
				break;
			case "known_red":
				assert.match(
					entry.slice,
					/^S[0-6]$/,
					`${key}: known_red needs the slice that fixes it`,
				);
				break;
			case "needs_decision":
				assert.ok(
					entry.question.length > 15 && !entry.question.includes("\n"),
					`${key}: needs_decision needs a one-line question`,
				);
				break;
			default:
				assert.fail(`${key}: unknown result`);
		}
	}
});

test("each of the six background job kinds has an entry, and every job names its kind", () => {
	assert.deepEqual(manifest.jobKinds, [
		"sync",
		"schedule",
		"collector_upload",
		"webhook",
		"alert",
		"search_index",
	]);
	for (const kind of manifest.jobKinds) {
		assert.ok(
			manifest.entries[`job kind ${kind}`],
			`job kind ${kind} has no entry`,
		);
	}
	const allowed = new Set([
		...manifest.jobKinds,
		"install_maintenance",
		"live_stream",
	]);
	for (const [key, entry] of Object.entries(manifest.entries)) {
		if (key.startsWith("job "))
			assert.ok(
				entry.kind && allowed.has(entry.kind),
				`${key}: needs a kind from ${[...allowed].join(", ")}`,
			);
	}
});

test("replayed entries still behave as recorded when B acts on A's things", async () => {
	const replayedKeys = Object.entries(manifest.entries)
		.filter(
			([key, entry]) => entry.evidence === "replayed" && /^(AS|RS) /.test(key),
		)
		.map(([key]) => key);
	const results = await replayRoutes(world, replayedKeys);
	const problems: string[] = [];
	for (const key of replayedKeys) {
		const entry = manifest.entries[key] as Entry;
		const seen = results.get(key);
		if (!seen) continue;
		const ok2xx =
			typeof seen.status === "number" &&
			seen.status >= 200 &&
			seen.status < 300;
		switch (entry.result) {
			case "known_red":
				if (!(ok2xx && seen.leaked.length > 0)) {
					problems.push(
						`${key}: known_red no longer leaks (status ${seen.status}). ${entry.slice} fixed it: flip the entry.`,
					);
				}
				break;
			case "refused":
				if (seen.status !== entry.status || seen.leaked.length > 0) {
					problems.push(
						`${key}: expected refused ${entry.status}, got ${seen.status}${seen.leaked.length ? ` and leaked ${seen.leaked}` : ""}`,
					);
				}
				break;
			case "not_applicable":
				// The status depends on what B's own earlier calls changed. Only the leak matters.
				if (seen.leaked.length > 0) {
					problems.push(`${key}: answered B with A's objects: ${seen.leaked}`);
				}
				break;
			default:
				break;
		}
	}
	assert.deepEqual(problems, []);
});
