// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseAccessTokenLifetimeSeconds } from "../server/access-token-lifetime.ts";

test("access-token lifetime defaults and accepted bounds", () => {
  assert.equal(parseAccessTokenLifetimeSeconds(undefined), 600);
  assert.equal(parseAccessTokenLifetimeSeconds(""), 600);
  assert.equal(parseAccessTokenLifetimeSeconds("5"), 5);
  assert.equal(parseAccessTokenLifetimeSeconds("30"), 30);
  assert.equal(parseAccessTokenLifetimeSeconds("600"), 600);
});

test("invalid access-token lifetime is an explicit configuration error", () => {
  for (const value of ["4", "601", "abc", "60.5", "1e2", " ", "Infinity", "-30"]) {
    assert.throws(() => parseAccessTokenLifetimeSeconds(value), /PDPP_ACCESS_TOKEN_LIFETIME_SECONDS.*5 to 600/);
  }
});
