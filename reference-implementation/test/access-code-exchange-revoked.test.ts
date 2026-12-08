// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { requireActiveOAuthCodeExchangeBinding } from "../server/auth.ts";

const undated = { grant_expires_at: null, token_expires_at: null };

test("a missing usable code-exchange binding returns invalid_grant", () => {
  assert.throws(() => requireActiveOAuthCodeExchangeBinding(undefined), { code: "invalid_grant" });
});

test("a previously revoked or otherwise inactive authorization is refused", () => {
  for (const status of [null, "revoked", "pending"]) {
    assert.throws(
      () => requireActiveOAuthCodeExchangeBinding({ ...undated, binding_status: status }),
      { code: "invalid_grant" }
    );
  }
});

test("the transaction gate refuses an already expired access or grant deadline", () => {
  const active = { ...undated, binding_status: "active" };
  const expired = "2000-01-01T00:00:00.000Z";
  assert.throws(
    () => requireActiveOAuthCodeExchangeBinding({ ...active, token_expires_at: expired }),
    { code: "invalid_grant" }
  );
  assert.throws(
    () => requireActiveOAuthCodeExchangeBinding({ ...active, grant_expires_at: expired }),
    { code: "invalid_grant" }
  );
  assert.doesNotThrow(() => requireActiveOAuthCodeExchangeBinding(active));
});
