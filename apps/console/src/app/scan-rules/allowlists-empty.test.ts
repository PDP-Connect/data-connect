// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { allowlistEntries } from "../../lib/source-scan.ts";

/** Off while the area sweeps move call sites; the last structural change turns it on for good. */
const ENFORCE = false;

test("source: every scan allowlist is empty", { skip: ENFORCE ? false : "turned on once the area sweeps finish" }, () => {
  assert.deepEqual(allowlistEntries(), [], "A rule's debt is paid only when its scan-allowlists folder is empty.");
});
