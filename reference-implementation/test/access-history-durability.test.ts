// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { accessHistoryDurability } from "../server/access-history-durability.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";

test("both storage backends explain undetected restore and the owner's next steps", () => {
  for (const backend of ["sqlite", "postgres"] as const) {
    const result = accessHistoryDurability(backend);
    assert.equal(result.backend, backend);
    assert.deepEqual(result.detected_restore_paths, []);
    const words = result.statement.join(" ");
    for (const expected of ["does not notice", "access again", "deletion", "one-time permission", "sign-in code", "renewal key", "check your list of apps"]) {
      assert.ok(words.includes(expected), expected);
    }
    assert.match(words, /lost unless/);
    assert.doesNotMatch(words, /survives? the loss of (that|the) disk/i);
  }
  assert.match(accessHistoryDurability("sqlite").statement.join(" "), /database on this server’s disk/);
  assert.match(accessHistoryDurability("postgres").statement.join(" "), /cannot verify that/);
});

test("GET /_ref/access-history-durability needs an owner session and only returns backend wording", async () => {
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
    assert.deepEqual(a.body, b.body);
    const body = a.body as { backend: "sqlite" | "postgres" };
    assert.ok(["sqlite", "postgres"].includes(body.backend));
    assert.deepEqual(a.body, accessHistoryDurability(body.backend));
  } finally { await world.close(); }
});
