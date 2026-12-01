// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "vitest"
import compatibility from "../runner-compat.cjs"

test("a legacy author selector failure is not presented as sign-in failure", () => {
  const classify = error =>
    compatibility.normalizeConnectorResult(
      { success: false, error },
      { requestedScopes: ["example.entries"] }
    ).errors[0].errorClass

  assert.equal(classify("author selector not found"), "selector_error")
  assert.equal(classify("the author lookup timed out"), "timeout")
  assert.equal(classify("OAuth failed"), "auth_failed")
  assert.equal(classify("please sign in again"), "auth_failed")
})
