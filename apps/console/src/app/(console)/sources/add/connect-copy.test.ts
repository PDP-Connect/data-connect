// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { type ConnectorReadinessReason, READINESS_REASONS } from "../../lib/connector-readiness-contract.ts";
import { addSourceBlockCopy, browserSetupBlock, fileRejectionCopy } from "./connect-copy.ts";

test("browser setup describes a pending catalog as a check in progress", () => {
  const block = browserSetupBlock("Example (browser session)", "catalog_loading");
  assert.equal(block.message, "Checking whether Example can be added…");
  assert.equal(block.autoCheck, true);
});

test("browser setup uses the unchecked fallback for an unknown readiness reason", () => {
  assert.deepEqual(
    browserSetupBlock("Example", "future_reason" as ConnectorReadinessReason),
    addSourceBlockCopy("Example", "unchecked")
  );
});

test("each browser readiness reason gives a recovery action or a new check", () => {
  for (const reason of READINESS_REASONS) {
    const block = browserSetupBlock("Example", reason);
    assert.match(block.message, /Example/);
    assert.ok(block.links.length || block.checkAgain);
    assert.doesNotMatch(block.message, /\b(host|artifact|catalog|manifest|binding|requirement)\b/i);
  }
  assert.equal(browserSetupBlock("Example", "host_requirement_unmet").message, "This server can't open the browser Example needs.");
  assert.equal(browserSetupBlock("Example", null).message, "Couldn't check whether Example can be added.");
  assert.equal(browserSetupBlock("Example", "artifact_invalid").links[0]?.href, "/settings/data-source-updates");
});

test("storage recovery explains the missing setting and links to a guide", () => {
  const block = addSourceBlockCopy("Example", "key-storage", ["EXAMPLE_STORAGE_SETTING"]);
  assert.deepEqual(block.settings, ["EXAMPLE_STORAGE_SETTING"]);
  assert.equal(block.links[0]?.label, "Open setup guide");
  assert.equal(block.checkAgain, true);
});

test("an unsupported browser option explains the browser restriction", () => {
  assert.equal(
    browserSetupBlock("Example (browser session)", "not_implemented").message,
    "This version of DataConnect can't set up browser sign-in for Example.",
  );
});

test("a recognized export error takes precedence over the run-start fallback", () => {
  const fallback = "Couldn’t start reading the export";
  assert.equal(fileRejectionCopy("unexpected_run_error", "Example", fallback), fallback);
  assert.match(fileRejectionCopy("manual_upload_artifact_not_found", "Example", fallback), /Choose it again/);
});
