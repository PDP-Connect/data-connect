// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { fileUploadSyncStartError, otherSyncInTheWay } from "./file-upload-sync-copy.ts";

// The code the server really refuses a second sync with (runtime/manual-start-admission.ts, RUN_ALREADY_ACTIVE_REFUSAL).
const REFUSAL = "run_already_active";

test("a sync that is already there is named, so the owner knows what to wait for", () => {
  assert.equal(fileUploadSyncStartError(REFUSAL, "Example"), "Your files are uploaded. Example is busy with another sync. Import them when it is done.");
  assert.equal(otherSyncInTheWay(REFUSAL), true);
});
test("the sentence reads well without a name", () => {
  assert.match(fileUploadSyncStartError(REFUSAL), /This source is busy with another sync/);
});
test("every other reason keeps the advice to try again", () => {
  for (const code of [undefined, "connection_run_active", "unknown"]) {
    assert.equal(fileUploadSyncStartError(code, "Example"), "Your files are uploaded, but the import didn’t start. Try again.");
    assert.equal(otherSyncInTheWay(code), false);
  }
});
