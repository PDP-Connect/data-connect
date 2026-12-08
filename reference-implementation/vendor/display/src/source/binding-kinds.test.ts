// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { BROWSER_SESSION_BINDING_KINDS, isBrowserSessionBindingKind } from "./binding-kinds.ts";

test("session repair recognizes both connection binding kinds, not a static or absent binding", () => {
  assert.deepEqual([...BROWSER_SESSION_BINDING_KINDS], ["browser_collector", "browser_enrollment_shell"]);
  for (const kind of BROWSER_SESSION_BINDING_KINDS) {
    assert.equal(isBrowserSessionBindingKind(kind), true);
  }
  for (const other of ["static_secret", "manual_upload_draft", "browser", "", null, undefined]) {
    assert.equal(isBrowserSessionBindingKind(other), false);
  }
});
