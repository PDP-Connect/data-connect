// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ActingClient } from "./helpers/people/actors.ts";
import { actAs, personActor, sendActorRequest } from "./helpers/people/actors.ts";
import { gmailManifest, startPeopleWorld, uploadManifest } from "./helpers/people/world.ts";

const A_REQUEST = "PAR review for A";
const B_REQUEST = "PAR review for B";
const FOREIGN_HINT = "PAR with someone else's connection";

function detail(
  instanceId: string,
  purpose: string,
  sourceId = gmailManifest().source.id,
) {
  return {
    access_mode: "continuous",
    purpose_code: "https://pdpp.dev/purpose/personalization",
    purpose_description: purpose,
    source: { id: sourceId, kind: "connector" },
    streams: [{ fields: ["id"], instance_ids: [instanceId], name: "messages" }],
    type: "https://pdpp.dev/data-access",
  };
}

async function push(client: Pick<ActingClient, "as">, instanceId: string, purpose: string): Promise<string> {
  const response = await client.as("/oauth/par", {
    body: { authorization_details: [detail(instanceId, purpose)], client_id: "longview" },
    method: "POST",
  });
  assert.equal(response.status, 201, response.text);
  const requestUri = (response.body as { request_uri?: unknown }).request_uri;
  assert.equal(typeof requestUri, "string");
  return requestUri as string;
}

async function list(client: Pick<ActingClient, "as">) {
  const response = await client.as("/_ref/approvals");
  assert.equal(response.status, 200, response.text);
  return (
    response.body as {
      data: Array<{ approval_id: string; grant_preview: { purpose_description: string | null } | null }>;
    }
  ).data;
}

async function pendingPar(client: ActingClient): Promise<string[]> {
  return (await list(client))
    .flatMap(({ grant_preview }) => grant_preview?.purpose_description ?? [])
    .filter((purpose) => [A_REQUEST, B_REQUEST, FOREIGN_HINT].includes(purpose));
}

async function approvalIds(client: Pick<ActingClient, "as">): Promise<string[]> {
  return (await list(client)).map(({ approval_id }) => approval_id).sort();
}

async function pushDevice(
  client: Pick<ActingClient, "as">,
  resource: string,
  details: ReturnType<typeof detail>[],
): Promise<void> {
  const response = await client.as("/oauth/device_authorization", {
    body: new URLSearchParams({
      authorization_details: JSON.stringify(details),
      client_id: "longview",
      resource: `${resource}/mcp`,
    }),
    method: "POST",
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(typeof (response.body as { device_code?: unknown }).device_code, "string");
}

async function review(client: ActingClient, requestUri: string): Promise<void> {
  const response = await client.as("/consent/review", { body: { request_uri: requestUri }, method: "POST" });
  assert.equal(response.status, 200, response.text);
}

test("public PAR enters only the signed-in reviewer's pending list", async () => {
  const world = await startPeopleWorld();
  try {
    const A = actAs(world, personActor(world, "A"));
    const B = actAs(world, personActor(world, "B"));
    const requestA = await push(A, world.people.A.connectionId, A_REQUEST);
    const requestB = await push(B, world.people.B.connectionId, B_REQUEST);
    await push(B, world.people.A.connectionId, FOREIGN_HINT);

    assert.deepEqual(await pendingPar(A), [], "a public PAR connection hint must not select A's pending list");
    assert.deepEqual(await pendingPar(B), [], "a PAR without a signed-in reviewer is not visible");

    await review(A, requestA);
    await review(B, requestB);
    assert.deepEqual(await pendingPar(A), [A_REQUEST]);
    assert.deepEqual(await pendingPar(B), [B_REQUEST]);
  } finally {
    await world.close();
  }
});

test("a public batched PAR leaves both shared pending lists unchanged before review", async () => {
  const world = await startPeopleWorld();
  try {
    const A = actAs(world, personActor(world, "A"));
    const B = actAs(world, personActor(world, "B"));
    const beforeA = await approvalIds(A);
    const beforeB = await approvalIds(B);
    const request = await B.as("/oauth/par", {
      body: {
        authorization_details: [
          detail(world.people.A.connectionId, "batch gmail"),
          detail(world.people.A.upload.connectionId, "batch whatsapp", uploadManifest().source.id),
        ],
        client_id: "longview",
      },
      method: "POST",
    });
    assert.equal(request.status, 201, request.text);
    assert.equal(typeof (request.body as { request_uri?: unknown }).request_uri, "string");
    assert.deepEqual(await approvalIds(A), beforeA);
    assert.deepEqual(await approvalIds(B), beforeB);
  } finally {
    await world.close();
  }
});

test("public grant-scoped device authorization leaves both shared pending lists unchanged", async () => {
  const world = await startPeopleWorld();
  try {
    const A = actAs(world, personActor(world, "A"));
    const B = actAs(world, personActor(world, "B"));
    const beforeA = await approvalIds(A);
    const beforeB = await approvalIds(B);
    await pushDevice(B, world.rsUrl, [detail(world.people.A.connectionId, "device gmail")]);
    const afterOrdinaryA = await approvalIds(A);
    const afterOrdinaryB = await approvalIds(B);
    await pushDevice(B, world.rsUrl, [
      detail(world.people.A.connectionId, "device batch gmail"),
      detail(world.people.A.upload.connectionId, "device batch whatsapp", uploadManifest().source.id),
    ]);
    assert.deepEqual(
      [afterOrdinaryA, afterOrdinaryB, await approvalIds(A), await approvalIds(B)],
      [beforeA, beforeB, beforeA, beforeB],
      "neither ordinary nor batched device selections can enroll an unreviewed item in a shared inbox",
    );
  } finally {
    await world.close();
  }
});

test("a genuine solo-owner inbox still lists unreviewed app consent requests", async () => {
  const world = await startPeopleWorld({ soloOwner: true });
  try {
    const app: Pick<ActingClient, "as"> = { as: (path, init) => sendActorRequest(world.asUrl, path, {}, init) };
    const owner: Pick<ActingClient, "as"> = {
      as: (path, init) => sendActorRequest(world.asUrl, path, { Cookie: world.people.A.sessionCookie }, init),
    };
    await push(app, world.people.A.connectionId, "solo PAR");
    await pushDevice(app, world.rsUrl, [detail(world.people.A.connectionId, "solo device")]);
    const purposes = (await list(owner)).map(({ grant_preview }) => grant_preview?.purpose_description);
    assert.ok(purposes.includes("solo PAR"));
    assert.ok(purposes.includes("solo device"));
  } finally {
    await world.close();
  }
});
