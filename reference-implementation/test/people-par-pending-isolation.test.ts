// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ActingClient } from "./helpers/people/actors.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { gmailManifest, startPeopleWorld } from "./helpers/people/world.ts";

const A_REQUEST = "PAR review for A";
const B_REQUEST = "PAR review for B";
const FOREIGN_HINT = "PAR with someone else's connection";

async function push(client: ActingClient, instanceId: string, purpose: string): Promise<string> {
  const response = await client.as("/oauth/par", {
    body: {
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: purpose,
          source: { id: gmailManifest().source.id, kind: "connector" },
          streams: [{ fields: ["id"], instance_ids: [instanceId], name: "messages" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: "longview",
    },
    method: "POST",
  });
  assert.equal(response.status, 201, response.text);
  const requestUri = (response.body as { request_uri?: unknown }).request_uri;
  assert.equal(typeof requestUri, "string");
  return requestUri as string;
}

async function pendingPar(client: ActingClient): Promise<string[]> {
  const response = await client.as("/_ref/approvals");
  assert.equal(response.status, 200, response.text);
  const { data } = response.body as {
    data: Array<{ grant_preview: { purpose_description: string | null } | null }>;
  };
  return data
    .flatMap(({ grant_preview }) => grant_preview?.purpose_description ?? [])
    .filter((purpose) => [A_REQUEST, B_REQUEST, FOREIGN_HINT].includes(purpose));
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
