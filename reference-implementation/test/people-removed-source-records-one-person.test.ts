// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * On a server that has only ever had one person, records whose data source is gone are still that person's: their
 * Explore pages, their app and the assistant read them as the day before. The server-that-has-had-people case is
 * people-unowned-records-read-nobody.test.ts; this world needs a database of its own.
 */

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { change, MARK, OWNER_PATHS, SECRET, worldReads } from "./helpers/people/unowned-reads.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";

let reader: ReturnType<typeof worldReads>;
let close: () => Promise<void>;

describe("a server that has only ever had one person", () => {
	before(async () => {
		const world = await startPeopleWorld({ soloOwner: true });
		reader = worldReads(world);
		close = () => world.close();
		await reader.ingestMarker("A", MARK.gone, SECRET.gone);
	});

	after(async () => {
		await close();
	});

	// The reads that found such records before people existed: Explore, and the app (its record list and search, and
	// the assistant). The script token and the records timeline already lost them when the data source row went
	// (they read through the connection row), before and after this change.
	const STILL_FOUND = [
		"A (administrator) session: Explore records",
		`A (administrator) app: search ${MARK.gone}`,
		`A (administrator) app, assistant: search ${MARK.gone}`,
		"A (administrator) app: messages",
		"A (administrator) app, assistant: messages",
	];

	test("records whose data source is gone are still theirs: Explore, the app and the assistant read them", async () => {
		const before = await reader.found("A", [SECRET.gone], ["A"]);
		for (const path of OWNER_PATHS) {
			assert.ok(before.some((name) => name.includes(path)), `control: A finds the marker through "${path}" (found through: ${before.join("; ") || "nothing"})`);
		}
		await change(`DELETE FROM connector_instances WHERE connector_instance_id = '${reader.person("A").connectionId}'`);
		const after = await reader.found("A", [SECRET.gone], ["A"]);
		assert.deepEqual(STILL_FOUND.filter((name) => !after.includes(name)), [], `found through: ${after.join("; ") || "nothing"}`);
	});
});
