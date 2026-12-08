// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import type { ActingClient } from "./helpers/people/actors.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { detail, list, push, pushDevice } from "./helpers/people/par-requests.ts";
import { type PeopleWorld, startPeopleWorld, uploadManifest } from "./helpers/people/world.ts";

// One world for the file: a PostgreSQL test database admits a single world, and its rows stay after it closes.
let world: PeopleWorld;
before(async () => {
  world = await startPeopleWorld();
});
after(async () => world?.close());

const A_REQUEST = "PAR review for A";
const B_REQUEST = "PAR review for B";
const FOREIGN_HINT = "PAR with someone else's connection";

async function pendingPar(client: ActingClient): Promise<string[]> {
  return (await list(client))
    .flatMap(({ grant_preview }) => grant_preview?.purpose_description ?? [])
    .filter((purpose) => [A_REQUEST, B_REQUEST, FOREIGN_HINT].includes(purpose));
}

async function approvalIds(client: Pick<ActingClient, "as">): Promise<string[]> {
  return (await list(client)).map(({ approval_id }) => approval_id).sort();
}

async function review(client: ActingClient, requestUri: string): Promise<void> {
  const response = await client.as("/consent/review", { body: { request_uri: requestUri }, method: "POST" });
  assert.equal(response.status, 200, response.text);
}

test("public PAR enters only the signed-in reviewer's pending list", async () => {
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
});

test("a public batched PAR leaves both shared pending lists unchanged before review", async () => {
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
});

test("public grant-scoped device authorization leaves both shared pending lists unchanged", async () => {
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
});

test("signed-in authorize with an explicit connection waits for that connection's owner to review", async () => {
  const A = actAs(world, personActor(world, "A"));
  const B = actAs(world, personActor(world, "B"));
  const redirectUri = "https://client.example/callback";
  const client = await B.as("/oauth/register", {
    body: {
      application_type: "web",
      client_name: "Pending authorize fixture",
      grant_types: ["authorization_code"],
      redirect_uris: [redirectUri],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    method: "POST",
  });
  assert.equal(client.status, 201, client.text);
  const { client_id } = client.body as { client_id: string };
  const beforeA = await approvalIds(A);
  const beforeB = await approvalIds(B);
  const purpose = "signed-in authorize before review";
  const query = new URLSearchParams({
    authorization_details: JSON.stringify([detail(world.people.A.connectionId, purpose)]),
    client_id,
    code_challenge: createHash("sha256").update("pending-authorize-fixture").digest("base64url"),
    code_challenge_method: "S256",
    redirect_uri: redirectUri,
    response_type: "code",
  });
  const staged = await B.as(`/oauth/authorize?${query}`);
  assert.equal(staged.status, 302, staged.text);
  const location = staged.headers.get("location");
  assert.ok(location);
  const requestUri = new URL(location, world.asUrl).searchParams.get("request_uri");
  assert.ok(requestUri, "authorize staged a private consent request");

  const afterStagingA = await approvalIds(A);
  const afterStagingB = await approvalIds(B);
  const foreign = await B.as("/consent/review", { body: { request_uri: requestUri }, method: "POST" });
  assert.equal(foreign.status, 404, "the request-link flow still respects the explicit connection owner");
  await review(A, requestUri);
  const reviewed = (await list(A)).filter(({ grant_preview }) => grant_preview?.purpose_description === purpose);
  assert.equal(reviewed.length, 1, "A's completed review put the request in A's list");
  assert.deepEqual(await approvalIds(B), beforeB, "B does not inherit a request they started but A reviewed");
  assert.deepEqual(afterStagingB, beforeB);
  assert.deepEqual(afterStagingA, beforeA, "starting authorize cannot enroll an unreviewed item in A's inbox");
});
