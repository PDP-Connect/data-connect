// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { type ConnectorReadinessReason, READINESS_REASONS } from "../../lib/connector-readiness-contract.ts";
import { acceptedFilesLine, accountCopy, addSourceBlockCopy, askSentence, browserSetupBlock, fileRejectionCopy, isWrongFileKind, newServiceNote, notThisKindOfFile, uploadFileLabel, youChoseFile } from "./connect-copy.ts";

test("whom to ask is decided by who is reading", () => {
  assert.equal(askSentence("member"), "Ask an admin.");
  assert.equal(askSentence("admin"), "");
  assert.equal(askSentence("unknown"), "If someone else runs this server, ask them.");
});

test("browser setup describes a pending catalog as a check in progress", () => {
  const block = browserSetupBlock("Example", "catalog_loading");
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
  assert.equal(browserSetupBlock("Example", "host_requirement_unmet").message, "This server can’t open the browser Example needs.");
  assert.equal(browserSetupBlock("Example", null).message, "Couldn’t check whether Example can be added.");
  assert.equal(browserSetupBlock("Example", "artifact_invalid").links[0]?.href, "/settings/data-source-updates");
});

test("storage recovery explains the missing setting and links to a guide", () => {
  const block = addSourceBlockCopy("Example", "key-storage", ["EXAMPLE_STORAGE_SETTING"], true);
  assert.deepEqual(block.settings, ["EXAMPLE_STORAGE_SETTING"]);
  assert.equal(block.links[0]?.label, "Open setup guide");
  assert.equal(block.checkAgain, true);
});

test("an unsupported browser option explains the browser restriction", () => {
  assert.equal(
    browserSetupBlock("Example", "not_implemented").message,
    "This version of DataConnect can’t set up browser sign-in for Example.",
  );
});

test("a recognized export error takes precedence over the run-start fallback", () => {
  const fallback = "Couldn’t start reading the export";
  assert.equal(fileRejectionCopy("unexpected_run_error", "Example", fallback), fallback);
  assert.match(fileRejectionCopy("manual_upload_artifact_not_found", "Example", fallback), /Choose it again/);
});

test("missing storage gives the person who runs the server the setup link and everyone else the person to ask", () => {
  for (const kind of ["key-storage", "sign-in-storage"] as const) {
    const admin = addSourceBlockCopy("Example", kind, ["SETTING"], true);
    assert.deepEqual(admin.links.map((link) => link.label), ["Open setup guide"]);
    assert.doesNotMatch(admin.message, /Ask the person/);
    // Not confirmed (a member, or an answer that could not be read) is never treated as the person who runs it.
    for (const viewer of [false, undefined] as const) {
      const other = addSourceBlockCopy("Example", kind, ["SETTING"], viewer);
      assert.deepEqual(other.links, []);
      assert.equal(other.settings, undefined);
      assert.match(other.message, /^This server is not set up to store sign-in (keys|details) yet\. Ask an admin\.$/);
    }
  }
  assert.equal(
    addSourceBlockCopy("Example", "sign-in-storage", [], false).message,
    "This server is not set up to store sign-in details yet. Ask an admin.",
  );
});

test("a refused file is named for the kind it is not, with what was chosen, in the data source’s own label", () => {
  assert.equal(notThisKindOfFile("Strava account export"), "This isn’t a Strava account export.");
  assert.equal(notThisKindOfFile("Instagram data download"), "This isn’t an Instagram data download.");
  assert.equal(youChoseFile("wrong.txt"), "You chose: wrong.txt");
  assert.equal(isWrongFileKind("import_file_unsupported"), true);
  assert.equal(isWrongFileKind("import_file_name_rejected"), true);
  for (const other of ["import_file_empty", "import_file_too_large", "import_file_duplicate", undefined]) assert.equal(isWrongFileKind(other), false);
});

test("the upload label is the one the manifest declares, else the service name and 'export'", () => {
  assert.equal(uploadFileLabel({ setup: { manual_or_upload: { label: " WhatsApp chat export " } } }, "WhatsApp"), "WhatsApp chat export");
  assert.equal(uploadFileLabel({ display_name: "Strava" }, "x"), "Strava export");
  assert.equal(uploadFileLabel(null, "Fallback"), "Fallback export");
});

test("a data source is called a data source, and the new-source note and name example read as plain words", () => {
  assert.equal(acceptedFilesLine([], [], null), "Accepted: the file the data source exports.");
  assert.equal(newServiceNote("Steam"), "Steam is new in DataConnect. It has not been tried with many accounts yet.");
  assert.equal(accountCopy.namePlaceholder("Steam"), "For example: Steam, work");
  for (const kind of ["host", "testing", "unsupported-browser", "unsupported-import", "unsupported", "browser-host"] as const) {
    assert.equal(addSourceBlockCopy("Example", kind).links[0]?.label, "Choose another data source");
  }
});
