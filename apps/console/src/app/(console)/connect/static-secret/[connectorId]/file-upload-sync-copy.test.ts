// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { fileUploadSyncStartError, otherSyncInTheWay } from "./file-upload-sync-copy.ts";

// The code the server really refuses a second sync with (runtime/manual-start-admission.ts, RUN_ALREADY_ACTIVE_REFUSAL).
const REFUSAL = "run_already_active";

test("a sync that is already there is named, so the owner knows what to wait for", () => {
  assert.equal(fileUploadSyncStartError(REFUSAL, "Example"), "The files were saved. Example is already syncing or waiting for you. Start a new sync when that one has ended.");
  assert.equal(otherSyncInTheWay(REFUSAL), true);
});
test("the sentence reads well without a name", () => {
  assert.match(fileUploadSyncStartError(REFUSAL), /This source is already syncing/);
});
test("every other reason keeps the advice to try again", () => {
  for (const code of [undefined, "connection_run_active", "unknown"]) {
    assert.equal(fileUploadSyncStartError(code, "Example"), "The files were saved. The sync couldn’t start. Try again.");
    assert.equal(otherSyncInTheWay(code), false);
  }
});
