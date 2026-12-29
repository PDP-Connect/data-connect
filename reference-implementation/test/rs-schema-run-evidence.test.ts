// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { emitSpineEvent, listRunSummariesByConnectorIds } from "../lib/spine.ts";
import { personScopeFromBearer } from "../server/person-scope.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import {
	CONNECTOR_ID, INTERNAL_A, INTERNAL_B, INTERNAL_FOREIGN, makeFixture, OWNER_SUBJECT,
} from "./helpers/pairwise-rs-read-fixture.ts";

test("owner schema ranks recent owned runs alongside visible events with missing connections", async (t) => {
	const fx = await makeFixture(t);
	await createPeopleStore().createPerson({
		isAdmin: false, name: "Fixture owner", signInName: "fixture-owner", subjectId: OWNER_SUBJECT, verifier: null,
	});
	const otherOwner = "pairwise_detail_other_owner";
	await createPeopleStore().createPerson({
		isAdmin: false, name: "Other owner", signInName: "other-owner", subjectId: otherOwner, verifier: null,
	});
	const deletedConnection = "fixture-deleted-connection";
	const tie = "2026-03-12T10:17:00.000Z";
	const runs: { id: string; at: string; instance?: string; subject?: string }[] = [
		{ id: "unbound", at: "2026-03-15T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "deleted", instance: deletedConnection, at: "2026-03-14T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "deleted-foreign", instance: deletedConnection, at: "2026-03-19T10:17:00.000Z", subject: otherOwner },
		{ id: "foreign", instance: INTERNAL_FOREIGN, at: "2026-03-18T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "ownerless", at: "2026-03-17T10:17:00.000Z" },
		{ id: "shared", instance: INTERNAL_A, at: "2026-03-13T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "shared", instance: INTERNAL_B, at: "2026-03-11T10:17:00.000Z", subject: OWNER_SUBJECT },
		{ id: "tie-a", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-b", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-c", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-d", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-z", instance: INTERNAL_A, at: tie, subject: OWNER_SUBJECT },
		{ id: "tie-0-unbound", at: tie, subject: OWNER_SUBJECT },
	];
	for (const { id, at, instance, subject } of runs) {
		// biome-ignore lint/performance/noAwaitInLoops: write the fixture events in a deterministic order.
		await emitSpineEvent({
			data: instance ? { connector_instance_id: instance } : {},
			event_type: "run.completed",
			object_id: id,
			object_type: "run",
			occurred_at: at,
			run_id: id,
			source_id: CONNECTOR_ID,
			source_kind: "connector",
			status: "succeeded",
			subject_id: subject ?? null,
		});
	}

	const person = personScopeFromBearer({ subject_id: OWNER_SUBJECT });
	const sourceRuns = await listRunSummariesByConnectorIds([CONNECTOR_ID], person, null, { schemaFreshness: true });
	assert.deepEqual(sourceRuns.get(CONNECTOR_ID)?.map(({ run_id, event_count }) => [run_id, event_count]), [
		["unbound", 1], ["deleted", 1], ["shared", 2], [fx.backend === "postgres" ? "tie-0-unbound" : "tie-z", 1],
	]);
});
