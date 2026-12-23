// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Core section 7, lifecycle durability: the server keeps an erasure instruction, and what the app needs to ask about it, until
// the app's duty is resolved. Removing a person deletes their data after the retention period. An app that was told to delete
// its copy before that, and asks only afterwards, must still get the instruction.

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createBrowserProfilePurger } from "../server/browser-profile-purge.ts";
import { sweepExpiredPeople } from "../server/index.ts";
import { createPeopleStore, PERSON_REMOVAL_RETENTION_SECONDS, sqlAll } from "../server/stores/people-store.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => { world = await startPeopleWorld({ appManagedPassword: true }); });
after(async () => { await world?.close(); });

test("an app still learns that it must delete its copy after the person's data is gone", async () => {
  const { A, B } = world.people;
  const ask = async (person: typeof A) => {
    const response = await fetch(new URL("/oauth/grant-lifecycle", world.asUrl), {
      body: new URLSearchParams({ grant_id: person.app.grantId, token: person.app.accessToken }),
      method: "POST",
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return { entry: JSON.parse(text).grants[0], text };
  };
  const revoked = await fetch(new URL(`/grants/${B.app.grantId}/revoke`, world.asUrl), {
    body: JSON.stringify({ pdpp_disposition: "delete" }),
    headers: { Authorization: `Bearer ${B.ownerToken}`, "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(revoked.status, 200, await revoked.text());
  const before = (await ask(B)).entry;
  assert.equal(before.held_data, "erase");

  const person = await createPeopleStore().findBySubject(B.subject);
  assert.ok(person);
  const removed = await fetch(new URL(`/owner/people/${person.personId}/access`, world.asUrl), {
    body: JSON.stringify({ action: "remove" }),
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: A.sessionCookie },
    method: "POST",
  });
  assert.equal(removed.status, 204, await removed.text());
  const now = Math.floor(Date.now() / 1000);
  await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [now - PERSON_REMOVAL_RETENTION_SECONDS, B.subject]);
  await sweepExpiredPeople({
    importBaseDir: join(tmpdir(), "unused-people-purge-uploads"),
    now,
    purgeBrowserProfile: createBrowserProfilePurger({ env: { PDPP_BROWSER_PROFILE_ROOT: "/nonexistent-people-purge-test-profiles" } }),
  });
  assert.deepEqual(await sqlAll("SELECT grant_id FROM grants WHERE grant_id = ?", [B.app.grantId]), [], "the person's data is gone");

  const { entry, text } = await ask(B);
  assert.deepEqual(entry.erasure, before.erasure);
  assert.deepEqual([entry.read_state, entry.held_data, entry.ended_at], ["revoked", "erase", before.ended_at]);
  assert.ok(!text.includes(B.recordKey), "the answer holds none of the deleted data");
  assert.equal((await ask(A)).entry.held_data, "permitted");
});
