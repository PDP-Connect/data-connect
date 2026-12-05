// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { type PersonRecord, serverOwnerName } from "../server/stores/people-store.ts";

function person(personId: string, name: string, overrides: Partial<PersonRecord> = {}): PersonRecord {
  return {
    createdAt: 100,
    hasRecoveryCode: false,
    hasVerifier: true,
    isAdmin: false,
    lastSignedInAt: null,
    name,
    pausedAt: null,
    personId,
    purgedAt: null,
    removedAt: null,
    signInName: name.toLowerCase(),
    subjectId: `subject-${personId}`,
    ...overrides,
  };
}

test("whose server it is: the earliest-created active admin", () => {
  const everyone = [
    person("c", "Later admin", { createdAt: 300, isAdmin: true }),
    person("a", "Member", { createdAt: 100 }),
    person("b", "Earlier admin", { createdAt: 200, isAdmin: true }),
  ];
  assert.equal(serverOwnerName(everyone), "Earlier admin", "whatever order the list comes in");
  assert.equal(serverOwnerName([...everyone].reverse()), "Earlier admin");
});

test("whose server it is: equal creation times fall to the person id, so the answer never depends on list order", () => {
  const a = person("a", "Ada", { isAdmin: true });
  const b = person("b", "Bo", { isAdmin: true });
  assert.equal(serverOwnerName([b, a]), "Ada");
  assert.equal(serverOwnerName([a, b]), "Ada");
});

test("whose server it is: a paused or removed admin is passed over, and several or zero admins both have an answer", () => {
  const paused = person("a", "Paused", { createdAt: 1, isAdmin: true, pausedAt: 5 });
  const removed = person("b", "Removed", { createdAt: 2, isAdmin: true, removedAt: 5 });
  const active = person("c", "Active", { createdAt: 3, isAdmin: true });
  assert.equal(serverOwnerName([paused, removed, active]), "Active");
  assert.equal(serverOwnerName([paused, removed]), null, "no active admin: no name");
  assert.equal(serverOwnerName([person("d", "Member")]), null, "no admin at all: no name");
  assert.equal(serverOwnerName([]), null);
});
