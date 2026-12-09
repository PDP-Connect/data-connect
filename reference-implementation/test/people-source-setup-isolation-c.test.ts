// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The manual-upload routes of `/_ref` on an install with two people. Person A
 * holds a valid session and aims it at person B's upload connection and at
 * B's staged file. Each route must answer A about B's thing exactly as it
 * answers A about one nobody has, and B's connection, staged file and every
 * other row B owns must be the same afterwards.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { actAs, type ActorResponse, personActor } from "./helpers/people/actors.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import { containsTarget, sameRefusal, unknownTarget } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

const UPLOAD = { "Content-Type": "application/vnd.pdpp.manual-upload" };
const FILE_NAME = "WhatsApp Chat - Practice.txt";
const CHAT = "[6/5/24, 9:15:22 AM] Practice: Hello there";

let world: PeopleWorld | undefined;
/** A file B uploaded and left waiting, so B alone can publish it. */
let stagedByB = "";

before(async () => {
	world = await startPeopleWorld();
	const current = peopleWorld();
	const staged = await actAs(current, personActor(current, "B")).as(
		`${uploadPath("manual-upload-staged-artifact")}&defer_publication=true`,
		{ body: CHAT, headers: UPLOAD, method: "POST" },
	);
	assert.equal(staged.status, 202, staged.text);
	stagedByB = (staged.body as { artifact_id: string }).artifact_id;
	// Poll every 25 ms until a 10 s deadline; the file normally validates in well under a second.
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const state = await artifactStatus("B", stagedByB);
		if (state === "staged") return;
		assert.ok(state === "validating" || state === "uploading", `B's file reached ${state}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.fail("B's file never finished validating");
});

after(async () => {
	await world?.close();
});

function peopleWorld(): PeopleWorld {
	assert.ok(world, "the two-person world started");
	return world;
}

function uploadPath(route: string): string {
	const { A } = peopleWorld().people;
	return `/_ref/connectors/${encodeURIComponent(A.upload.connectorId)}/${route}?file_name=${encodeURIComponent(FILE_NAME)}`;
}

async function artifactStatus(person: "A" | "B", artifactId: string): Promise<unknown> {
	const current = peopleWorld();
	const reply = await actAs(current, personActor(current, person)).as(`/_ref/manual-upload/artifacts/${artifactId}`);
	return reply.status === 200 ? (reply.body as { status: unknown }).status : reply.status;
}

/** Runs `attempt`, then checks B's rows are the same as before it. */
async function leavingBUntouched<T>(attempt: () => Promise<T>): Promise<T> {
	const current = peopleWorld();
	const db = openPersonalDb(current.backend);
	const schema = await readSchema(db);
	const before = await hashPersonRows(db, schema, current.people.B.subject);
	const result = await attempt();
	assert.deepEqual(
		changedTables(before, await hashPersonRows(db, schema, current.people.B.subject)),
		[],
		"none of B's rows changed",
	);
	return result;
}

function assertRefusedLikeUnknown(
	theirs: ActorResponse,
	nobody: ActorResponse,
	theirIds: readonly string[],
	nobodyIds: readonly string[],
): void {
	assert.ok(theirs.status >= 400 && theirs.status < 500, `refused: ${theirs.status} ${theirs.text}`);
	assert.ok(
		sameRefusal(theirs, nobody, theirIds, nobodyIds),
		`B's thing answers like an unknown one:\n${theirs.text}\n${nobody.text}`,
	);
	assert.equal(containsTarget(theirs.text, peopleWorld().people.B.subject), false, "no B subject in the answer");
}

/** A aims one upload route at B's upload connection and at an id nobody has. Then B uses the same request. */
async function aTargetsBsConnection(route: string): Promise<void> {
	const current = peopleWorld();
	const a = actAs(current, personActor(current, "A"));
	const target = current.people.B.upload.connectionId;
	const unknown = unknownTarget(target);
	await leavingBUntouched(async () => {
		const send = (id: string) =>
			a.as(`${uploadPath(route)}&connection_id=${encodeURIComponent(id)}`, {
				body: CHAT,
				headers: UPLOAD,
				method: "POST",
			});
		assertRefusedLikeUnknown(await send(target), await send(unknown), [target], [unknown]);
	});
	assert.equal(await artifactStatus("B", stagedByB), "staged", "B's waiting file is still waiting");
}

test("AS POST /_ref/connectors/:connectorId/manual-upload-staged-artifact", async (t) => {
	await aTargetsBsConnection("manual-upload-staged-artifact");
	t.diagnostic(`People source/setup backend: ${peopleWorld().backend}`);
});

test("AS POST /_ref/connectors/:connectorId/manual-upload-validation-preview", async (t) => {
	await aTargetsBsConnection("manual-upload-validation-preview");
	t.diagnostic(`People source/setup backend: ${peopleWorld().backend}`);
});

test("AS POST /_ref/connectors/:connectorId/manual-upload-draft-connection", async (t) => {
	await aTargetsBsConnection("manual-upload-draft-connection");
	t.diagnostic(`People source/setup backend: ${peopleWorld().backend}`);
});

test("AS POST /_ref/connectors/:connectorId/manual-upload-set", async (t) => {
	const current = peopleWorld();
	const a = actAs(current, personActor(current, "A"));
	const connector = encodeURIComponent(current.people.A.upload.connectorId);
	const unknown = unknownTarget(stagedByB);
	await leavingBUntouched(async () => {
		const send = (id: string) =>
			a.as(`/_ref/connectors/${connector}/manual-upload-set`, {
				body: { artifact_ids: [id] },
				method: "POST",
			});
		assertRefusedLikeUnknown(await send(stagedByB), await send(unknown), [stagedByB], [unknown]);
	});
	assert.equal(await artifactStatus("B", stagedByB), "staged", "B's waiting file was not claimed");
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});

// Last, because these requests change B's rows and finish some work after they answer.
test("control: the refused requests are well formed, so B's own succeed", async () => {
	const current = peopleWorld();
	const b = actAs(current, personActor(current, "B"));
	const target = `&connection_id=${encodeURIComponent(current.people.B.upload.connectionId)}`;
	const preview = await b.as(`${uploadPath("manual-upload-validation-preview")}${target}`, {
		body: CHAT,
		headers: UPLOAD,
		method: "POST",
	});
	assert.equal(preview.status, 200, preview.text);
	const draft = await b.as(`${uploadPath("manual-upload-draft-connection")}${target}`, {
		body: CHAT,
		headers: UPLOAD,
		method: "POST",
	});
	assert.ok(draft.status === 200 || draft.status === 201, draft.text);
	const set = await b.as(`/_ref/connectors/${encodeURIComponent(current.people.A.upload.connectorId)}/manual-upload-set`, {
		body: { artifact_ids: [stagedByB] },
		method: "POST",
	});
	assert.ok(set.status === 200 || set.status === 201, set.text);
});
