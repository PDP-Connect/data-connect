// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { actAs, type ActorResponse, personActor, sendActorRequest } from "./helpers/people/actors.ts";
import { openPersonalDb } from "./helpers/people/personal-data.ts";
import { sameRefusal, unknownTarget } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

// A's running sync has one waiting question; the stream routes let a person open a viewer onto it or report that the
// viewer could not reach it. The controller is the one part the seeded world cannot supply, so each test gives it
// that question for A's run. Who may use it is decided by the routes under test, from the person's session.

const INTERACTION_ID = "interaction_people_run_inbox_b";

interface ControllerLike {
	getPendingInteraction: (runId: string) => unknown;
}

let world: PeopleWorld | undefined;

before(async () => {
	world = await startPeopleWorld();
});

after(async () => {
	await world?.close();
});

function peopleWorld(): PeopleWorld {
	assert.ok(world, "the two-person world started");
	return world;
}

function askOnA(t: { mock: unknown }, current: PeopleWorld) {
	const target = current.people.A.runs.running;
	assert.ok(current.server.controller, "the server has a run controller");
	const mock = t.mock as {
		method: (object: object, name: string, impl: (...args: never[]) => unknown) => void;
	};
	mock.method(current.server.controller as unknown as ControllerLike, "getPendingInteraction", ((runId: string) =>
		runId === target
			? {
					connector_id: current.people.A.connectorId,
					interaction_id: INTERACTION_ID,
					kind: "otp",
					run_id: runId,
					stream: null,
				}
			: null) as never);
	return { target, unknown: unknownTarget(target) };
}

function asA(current: PeopleWorld) {
	return actAs(current, personActor(current, "A"));
}

function asB(current: PeopleWorld) {
	return actAs(current, personActor(current, "B"));
}

function assertRefusedLikeUnknown(foreign: ActorResponse, unknown: ActorResponse, target: string, unknownId: string) {
	assert.ok(
		sameRefusal(foreign, unknown, [target], [unknownId]),
		"B's refusal for A's run is identical to the refusal for a run that does not exist",
	);
	assert.equal(foreign.text.includes(INTERACTION_ID), false, "the refusal does not name A's question");
}

/** Counted straight from the history table: the report is a diagnostic with no connection, so no person's read lists it. */
async function reachFailuresOn(current: PeopleWorld, runId: string): Promise<number> {
	const rows = await openPersonalDb(current.backend).all(
		"SELECT event_seq FROM spine_events WHERE run_id = ? AND event_type = ?",
		[runId, "run.stream_reach_failed"],
	);
	return rows.length;
}

test("AS POST /_ref/runs/:runId/run-interaction-stream", async (t) => {
	const current = peopleWorld();
	const { target, unknown } = askOnA(t, current);
	const path = (id: string) => `/_ref/runs/${encodeURIComponent(id)}/run-interaction-stream`;
	// A wrong interaction id stops A at the pairing check, so A's own request is answered by the route's next step
	// and B's request must never get that far.
	const init = { body: { interaction_id: "interaction_other_people_run" }, method: "POST" };

	const own = await asA(current).as(path(target), init);
	assert.equal(own.status, 409);
	assert.ok(own.text.includes('"interaction_id_mismatch"'), "A reaches the pairing check on their own question");

	const foreign = await asB(current).as(path(target), init);
	const unknownRun = await asB(current).as(path(unknown), init);
	assert.equal(unknownRun.status, 409);
	assert.ok(unknownRun.text.includes('"no_pending_interaction"'));
	assertRefusedLikeUnknown(foreign, unknownRun, target, unknown);
	t.diagnostic(`People run/stream backend: ${current.backend}`);
});

test("AS POST /_ref/runs/:runId/run-interaction-stream/reach-failure", async (t) => {
	const current = peopleWorld();
	const { target, unknown } = askOnA(t, current);
	const path = (id: string) => `/_ref/runs/${encodeURIComponent(id)}/run-interaction-stream/reach-failure`;
	const init = { body: { http_status: 502, interaction_id: INTERACTION_ID, reason: "stream_unreachable" }, method: "POST" };
	const recordedBefore = await reachFailuresOn(current, target);

	const foreign = await asB(current).as(path(target), init);
	const unknownRun = await asB(current).as(path(unknown), init);
	assert.equal(foreign.status, 404);
	assertRefusedLikeUnknown(foreign, unknownRun, target, unknown);
	assert.equal(await reachFailuresOn(current, target), recordedBefore, "B's report added nothing to A's run history");

	const own = await asA(current).as(path(target), init);
	assert.equal(own.status, 202, "A reports on their own run");
	assert.equal(await reachFailuresOn(current, target), recordedBefore + 1, "A's report is recorded on A's run");
	t.diagnostic(`People run/stream backend: ${current.backend}`);
});

test("AS POST /_ref/owner-live/sessions", async (t) => {
	const current = peopleWorld();
	const mint = async (person: "A" | "B") => {
		const reply = await actAs(current, personActor(current, person)).as("/_ref/owner-live/sessions", { method: "POST" });
		assert.equal(reply.status, 201, `${person} can mint a live channel`);
		const path = (reply.body as { events_path: string }).events_path;
		assert.ok(path.startsWith("/_ref/owner-live/"));
		return path;
	};
	const attach = async (person: "A" | "B", path: string) => {
		const cookie = current.people[person].sessionCookie;
		const abort = new AbortController();
		const reply = await fetch(`${current.asUrl}${path}`, {
			headers: { Accept: "text/event-stream", Cookie: cookie },
			signal: abort.signal,
		});
		const status = reply.status;
		const text = status === 200 ? "" : await reply.text();
		abort.abort();
		await reply.body?.cancel().catch(() => undefined);
		return { status, text };
	};
	const pathA = await mint("A");
	const pathB = await mint("B");
	assert.notEqual(pathA, pathB, "each person is given their own channel");

	assert.equal((await attach("A", pathA)).status, 200, "A attaches with A's channel");
	assert.equal((await attach("B", pathB)).status, 200, "B attaches with B's channel");
	const stolenByB = await attach("B", pathA);
	assert.equal(stolenByB.status, 401, "B cannot attach with a channel A was given");
	assert.ok(stolenByB.text.includes('"invalid_token"'));
	const stolenByA = await attach("A", pathB);
	assert.equal(stolenByA.status, 401, "A cannot attach with a channel B was given");
	// The refusal for a real channel of another person and for a made-up channel are both plain 401s with the same code.
	const made = await sendActorRequest(current.asUrl, `${pathA.slice(0, -"/events".length)}x/events`, {
		Cookie: current.people.B.sessionCookie,
	});
	assert.equal(made.status, 401);
	assert.equal((made.body as { error: { code: string } }).error.code, "invalid_token");
	t.diagnostic(`People run/stream backend: ${current.backend}`);
});

test("AS GET /_ref/deployment", async (t) => {
	const current = peopleWorld();
	// The report measures everyone's data (storage sizes, row counts), so only the person who manages the server reads it.
	const own = await asA(current).as("/_ref/deployment");
	assert.equal(own.status, 200, "A, who runs the server, reads the report");
	assert.ok("mcp_resource" in (own.body as object), "A's answer is the report");

	const member = await asB(current).as("/_ref/deployment");
	assert.equal(member.status, 403, "B, a member, is refused");
	const code = (member.body as { error?: { code?: string } }).error?.code;
	assert.ok(code?.startsWith("read_authority."), `B is refused by the read authority, got ${code}`);
	assert.equal("mcp_resource" in (member.body as object), false, "the refusal carries no report");
	t.diagnostic(`People run/stream backend: ${current.backend}`);
});
