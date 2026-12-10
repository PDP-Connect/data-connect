// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { personScopeFromBearer, personScopeFromOwnerToken } from "../server/person-scope.ts";

test("checked token scope cannot be made without a bound subject", () => {
  for (const tokenInfo of [{}, { subject_id: null }, { subject_id: "" }, { subject_id: " \t" }]) {
    assert.throws(() => personScopeFromBearer(tokenInfo), { code: "authentication_error" });
    assert.throws(() => personScopeFromOwnerToken({ tokenInfo }), { code: "authentication_error" });
  }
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
