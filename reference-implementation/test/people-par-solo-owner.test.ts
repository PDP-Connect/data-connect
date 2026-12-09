// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActingClient } from "./helpers/people/actors.ts";
import { sendActorRequest } from "./helpers/people/actors.ts";
import { detail, list, push, pushDevice } from "./helpers/people/par-requests.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";

// A request naming a connection is link-only until its owner reviews it, on a solo install too;
// only a request naming no connection reaches the solo owner's list unreviewed.
test("a genuine solo-owner inbox still lists unreviewed app consent requests that name no connection", async () => {
  const world = await startPeopleWorld({ soloOwner: true });
  try {
    const app: Pick<ActingClient, "as"> = { as: (path, init) => sendActorRequest(world.asUrl, path, {}, init) };
    const owner: Pick<ActingClient, "as"> = {
      as: (path, init) => sendActorRequest(world.asUrl, path, { Cookie: world.people.A.sessionCookie }, init),
    };
    await push(app, null, "solo PAR");
    await pushDevice(app, world.rsUrl, [detail(null, "solo device")]);
    await push(app, world.people.A.connectionId, "solo named PAR");
    const purposes = (await list(owner)).map(({ grant_preview }) => grant_preview?.purpose_description);
    assert.ok(purposes.includes("solo PAR"));
    assert.ok(purposes.includes("solo device"));
    assert.ok(!purposes.includes("solo named PAR"), "a request naming a connection is link-only until review");
  } finally {
    await world.close();
  }
});
