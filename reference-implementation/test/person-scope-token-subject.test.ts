// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  personScopeForConnectionOwner,
  personScopeFromBearer,
  personScopeFromCheckedSubject,
  personScopeFromOwnerToken,
  systemScope,
} from "../server/person-scope.ts";

test("checked token scope cannot be made without a bound subject", () => {
  for (const tokenInfo of [{}, { subject_id: null }, { subject_id: "" }, { subject_id: " \t" }]) {
    assert.throws(() => personScopeFromBearer(tokenInfo), { code: "authentication_error" });
    assert.throws(() => personScopeFromOwnerToken({ tokenInfo }), { code: "authentication_error" });
  }
});

test("a subjectless token makes no scope, so no store, receipt or audit row can follow", () => {
  // The makers are the only way to get a scope and they throw before any
  // store is reached; a unit test can assert exactly that refusal.
  for (const makeScope of [
    () => personScopeFromBearer({ grant: { subject: { id: "" } } }),
    () => personScopeFromBearer({ grant: { subject: { id: "  " } }, subject_id: null }),
    () => personScopeFromBearer(null),
    () => personScopeFromOwnerToken({}),
    () => personScopeFromOwnerToken({ tokenInfo: null }),
  ]) {
    assert.throws(makeScope, { code: "authentication_error" });
  }
  // The shared maker behind every entry point refuses an empty person too.
  assert.throws(() => personScopeFromCheckedSubject("  ", "bearer"), /no default owner/);
  assert.throws(() => personScopeForConnectionOwner(systemScope("scheduled syncs"), "  "), /no default owner/);
});

test("owner and second-person tokens keep their own subjects", () => {
  assert.equal(personScopeFromOwnerToken({ tokenInfo: { subject_id: "owner_local" } }).personId, "owner_local");
  assert.equal(personScopeFromOwnerToken({ tokenInfo: { subject_id: "person-b" } }).personId, "person-b");
  assert.equal(personScopeFromBearer({ subject_id: "person-b" }).personId, "person-b");
  // A blank grant subject does not mask the token's own subject.
  assert.equal(
    personScopeFromBearer({ subject_id: "person-b", grant: { subject: { id: "  " } } }).personId,
    "person-b"
  );
});

test("valid checked token scopes preserve the exact owner and established bearer precedence", () => {
  const owner = personScopeFromOwnerToken({ tokenInfo: { subject_id: "person-b" } });
  assert.equal(owner.personId, "person-b");
  assert.equal(owner.source, "owner_token");
  const bearer = personScopeFromBearer({ subject_id: "person-b", grant: { subject: { id: "person-c" } } });
  assert.equal(bearer.personId, "person-c");
  const bearerWithoutGrant = personScopeFromBearer({ subject_id: "person-b" });
  assert.equal(bearerWithoutGrant.personId, "person-b");
});
