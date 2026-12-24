// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  LIFECYCLE_RECOVERY_TYPE,
  parseLifecycleRecoveryAuthorizationDetails,
} from "../server/stores/lifecycle-recovery.ts";

test("recovery selection recognizes only its dedicated non-read authorization detail", () => {
  const detail = { type: LIFECYCLE_RECOVERY_TYPE, grant_ids: ["fixture-grant-a", "fixture-grant-b"] };
  assert.deepEqual(parseLifecycleRecoveryAuthorizationDetails([detail]), {
    kind: "recovery",
    grantIds: ["fixture-grant-a", "fixture-grant-b"],
  });
  assert.deepEqual(parseLifecycleRecoveryAuthorizationDetails([{ type: "fixture-other" }]), { kind: "not-recovery" });
  for (const invalid of [
    detail,
    [detail, { type: "fixture-other" }],
    [{ ...detail, grant_ids: [] }],
    [{ ...detail, grant_ids: ["fixture-grant-a", "fixture-grant-a"] }],
    [{ ...detail, grant_ids: [""] }],
    [{ ...detail, grant_ids: [null] }],
    [{ ...detail, read: true }],
  ]) {
    assert.deepEqual(parseLifecycleRecoveryAuthorizationDetails(invalid), { kind: "invalid_authorization_details" });
  }
  assert.deepEqual(parseLifecycleRecoveryAuthorizationDetails([detail], "fixture-read"), {
    kind: "invalid_authorization_details",
  });
});
