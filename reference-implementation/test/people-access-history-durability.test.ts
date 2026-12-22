// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { accessHistoryDurability } from "../server/access-history-durability.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { samePublicReply } from "./helpers/people/server-isolation.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";

// The route needs an owner session and says the same words about the database to everyone on the server.
test("AS GET /_ref/access-history-durability", async () => {
  const world = await startPeopleWorld();
  try {
    const path = "/_ref/access-history-durability";
    const unsigned = await fetch(world.asUrl + path, { redirect: "manual", headers: { accept: "application/json" } });
    assert.ok([302, 303, 401, 403].includes(unsigned.status), String(unsigned.status));
    assert.doesNotMatch(await unsigned.text(), /detected_restore_paths/);
    const a = await actAs(world, personActor(world, "A")).as(path);
    const b = await actAs(world, personActor(world, "B")).as(path);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.ok(samePublicReply([a, b].map(({ body }) => Buffer.from(JSON.stringify(body)))), "person A and person B see the same bytes");
    const body = a.body as ReturnType<typeof accessHistoryDurability>;
    assert.deepEqual(a.body, accessHistoryDurability(body.backend));
  } finally { await world.close(); }
});
