// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * On a server that has had people, a record that belongs to no one is returned to no one: not to the administrator,
 * not to an invited person, not to an app, not to a token. "Belongs to no one" is either of two cases:
 *
 *   gone    its data source row is gone (records keep the connection id; there is no foreign key)
 *   nobody  its data source is under an owner id that names no person (an owner id from before sign-in)
 *
 * The world has two people: A, the administrator, and B, invited. Each has a connection, an app approved for it and
 * a script token. A marker record is written into A's connection and into B's, and each owner finds it (the
 * control). Then A's connection row is removed and B's is moved to an owner id that names no person. Every reader
 * then reads every path that returns record content, and no answer may hold either marker. The paths: the Explore
 * pages and the records timeline (by session), the record list and search (by script token and by app), and the
 * assistant (MCP) by app. The server has no record export. A person who is removed keeps their people row, so the
 * server still has had people after it: nothing comes back.
 *
 * The one-person case is people-removed-source-records-one-person.test.ts: on PostgreSQL each test file has its own
 * database, and that world must start with none of these people.
 */

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { change, HOLDER, MARK, OWNER_PATHS, SECRET, worldReads } from "./helpers/people/unowned-reads.ts";
import { type PersonId, startPeopleWorld } from "./helpers/people/world.ts";

let reader: ReturnType<typeof worldReads>;
let close: () => Promise<void>;

describe("a server that has had people", () => {
	before(async () => {
		const world = await startPeopleWorld();
		reader = worldReads(world);
		close = () => world.close();
		for (const [kind, holder] of Object.entries(HOLDER) as [keyof typeof MARK, PersonId][]) {
			await reader.ingestMarker(holder, MARK[kind], SECRET[kind]);
		}
	});

	after(async () => {
		await close();
	});

	test("a record that belongs to no one is returned to no one: administrator, invited person, app or token", async () => {
		// Control: while the connections are their owners', each owner's own reads find their marker, so an answer
		// without it later is not an answer that could never have held it.
		for (const [kind, holder] of Object.entries(HOLDER) as [keyof typeof MARK, PersonId][]) {
			const names = await reader.found(holder, [SECRET[kind]]);
			for (const path of OWNER_PATHS) {
				assert.ok(
					names.some((name) => name.includes(path)),
					`control: ${holder} finds their ${kind} marker through "${path}" (found through: ${names.join("; ") || "nothing"})`,
				);
			}
		}

		const gone = reader.person(HOLDER.gone).connectionId;
		const nobody = reader.person(HOLDER.nobody).connectionId;
		// Control: each app is offered its owner's connection by schema discovery, by the handle that app reads it by.
		const goneHandle = await reader.handleOf(HOLDER.gone, gone);
		const nobodyHandle = await reader.handleOf(HOLDER.nobody, nobody);
		assert.notEqual(goneHandle, gone, "the handle is not the stored id");
		assert.ok((await reader.offered(HOLDER.gone)).includes(goneHandle), "control: discovery offers A's app A's connection");
		assert.ok((await reader.offered(HOLDER.nobody)).includes(nobodyHandle), "control: discovery offers B's app B's connection");
		await change(`DELETE FROM connector_instances WHERE connector_instance_id = '${gone}'`);
		await change(`UPDATE connector_instances SET owner_subject_id = 'owner_before_sign_in' WHERE connector_instance_id = '${nobody}'`);

		const leaks: string[] = [];
		for (const id of ["A", "B"] as const) {
			for (const name of await reader.found(id, Object.values(SECRET))) leaks.push(`${name} returned a record that belongs to no one`);
		}
		assert.deepEqual(leaks, []);
		// Discovery offers neither app a connection that belongs to no one: never one the read then refuses.
		for (const id of ["A", "B"] as const) {
			const offers = await reader.offered(id);
			assert.deepEqual(offers.filter((connection) => [gone, nobody, goneHandle, nobodyHandle].includes(connection)), [], `${id}'s app is offered ${offers.join(", ")}`);
		}
	});

	test("a removed person leaves the server one that has had people: still nothing comes back", async () => {
		await change(`UPDATE people SET removed_at = 1 WHERE subject_id = 'owner_b'`);
		assert.deepEqual(await reader.found("A", Object.values(SECRET)), []);
	});
});
