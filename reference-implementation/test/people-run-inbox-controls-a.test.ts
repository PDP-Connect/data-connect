// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { actAs, type ActorResponse, personActor } from "./helpers/people/actors.ts";
import { sameRefusal, unknownTarget } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

// A's running sync has one waiting question (an interaction). The controller is the only part the seeded world
// cannot supply, so each test gives it that one question for A's run and counts what reaches it. Who may see or
// answer the question is decided by the routes under test, from the person's session.

const INTERACTION_ID = "interaction_people_run_inbox_a";

interface ControllerLike {
	getPendingInteraction: (runId: string) => unknown;
	respondToInteraction: (runId: string, input: Record<string, unknown>) => unknown;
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

function controllerOf(current: PeopleWorld): ControllerLike {
	assert.ok(current.server.controller, "the server has a run controller");
	return current.server.controller as unknown as ControllerLike;
}

/** Give A's running sync one pending question and record every answer that reaches the controller. */
function askOnA(t: { mock: unknown }, current: PeopleWorld) {
	const target = current.people.A.runs.running;
	const controller = controllerOf(current);
	const answers: Array<{ input: Record<string, unknown>; runId: string }> = [];
	const mock = t.mock as {
		method: (object: object, name: string, impl: (...args: never[]) => unknown) => void;
	};
	mock.method(controller, "getPendingInteraction", ((runId: string) =>
		runId === target
			? {
					connector_id: current.people.A.connectorId,
					interaction_id: INTERACTION_ID,
					kind: "otp",
					run_id: runId,
					stream: null,
				}
			: null) as never);
	mock.method(controller, "respondToInteraction", ((runId: string, input: Record<string, unknown>) => {
		answers.push({ input, runId });
		return { status: input.status === "cancelled" ? "cancelled" : "accepted" };
	}) as never);
	return { answers, target, unknown: unknownTarget(target) };
}

function asA(current: PeopleWorld) {
	return actAs(current, personActor(current, "A"));
}

function asB(current: PeopleWorld) {
	return actAs(current, personActor(current, "B"));
}

function assertRefusedLikeUnknown(
	foreign: ActorResponse,
	unknown: ActorResponse,
	target: string,
	unknownId: string,
): void {
	assert.equal(foreign.status, 404, "B is told the run is not found");
	assert.ok(
		sameRefusal(foreign, unknown, [target], [unknownId]),
		"B's refusal for A's run is identical to the refusal for a run that does not exist",
	);
	assert.equal(foreign.text.includes(INTERACTION_ID), false, "the refusal does not name A's question");
}

type TestT = { diagnostic: (message: string) => void; mock: unknown };

async function proveInboxRead(t: TestT, suffix: "" | ".json"): Promise<void> {
	const current = peopleWorld();
	const { target, unknown } = askOnA(t, current);
	const path = (id: string) => `/_ref/inbox/${encodeURIComponent(id)}${suffix}`;

	const own = await asA(current).as(path(target));
	assert.equal(own.status, 200, "A reads the question on their own run");
	assert.ok(own.text.includes(INTERACTION_ID), "A's answer names A's pending question");

	const foreign = await asB(current).as(path(target));
	const unknownRun = await asB(current).as(path(unknown));
	assertRefusedLikeUnknown(foreign, unknownRun, target, unknown);
	t.diagnostic(`People run/inbox backend: ${current.backend}`);
}

async function proveInboxAnswer(t: TestT, action: "dismiss" | "respond", status: string): Promise<void> {
	const current = peopleWorld();
	const { answers, target, unknown } = askOnA(t, current);
	const path = (id: string) => `/_ref/inbox/${encodeURIComponent(id)}/${action}`;
	const init = { body: { data_json: "{}", interaction_id: INTERACTION_ID }, method: "POST" };

	const foreign = await asB(current).as(path(target), init);
	const unknownRun = await asB(current).as(path(unknown), init);
	assertRefusedLikeUnknown(foreign, unknownRun, target, unknown);
	assert.equal(answers.length, 0, "B's attempt never reached A's run controller");

	const own = await asA(current).as(path(target), init);
	assert.equal(own.status, 202, "A answers their own question");
	assert.equal(answers.length, 1, "only A's answer reached the controller");
	assert.equal(answers[0]?.runId, target);
	assert.equal(answers[0]?.input.status, status);
	t.diagnostic(`People run/inbox backend: ${current.backend}`);
}

test("AS GET /_ref/inbox/:runId", (t) => proveInboxRead(t, ""));
test("AS GET /_ref/inbox/:runId.json", (t) => proveInboxRead(t, ".json"));
test("AS POST /_ref/inbox/:runId/respond", (t) => proveInboxAnswer(t, "respond", "success"));
test("AS POST /_ref/inbox/:runId/dismiss", (t) => proveInboxAnswer(t, "dismiss", "cancelled"));

test("AS POST /_ref/runs/:runId/interaction", async (t) => {
	const current = peopleWorld();
	const { answers, target, unknown } = askOnA(t, current);
	const path = (id: string) => `/_ref/runs/${encodeURIComponent(id)}/interaction`;
	const init = { body: { interaction_id: INTERACTION_ID, status: "cancelled" }, method: "POST" };

	const foreign = await asB(current).as(path(target), init);
	const unknownRun = await asB(current).as(path(unknown), init);
	assertRefusedLikeUnknown(foreign, unknownRun, target, unknown);
	assert.equal(answers.length, 0, "B's attempt never reached A's run controller");

	const own = await asA(current).as(path(target), init);
	assert.equal(own.status, 202, "A answers their own question");
	assert.equal(answers.length, 1, "only A's answer reached the controller");
	assert.equal(answers[0]?.runId, target);
	t.diagnostic(`People run/inbox backend: ${current.backend}`);
});
