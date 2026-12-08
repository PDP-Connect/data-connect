// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { withConnectorKnowledge } from "../server/connector-knowledge.ts";

function shipped(name: string): any {
  return JSON.parse(readFileSync(new URL(`./fixtures/shipped-manifests/connectors/${name}/manifest.json`, import.meta.url), "utf8"));
}

test("fills owner visibility in real Claude and Codex streams without creating any stream", () => {
  for (const [name, streamName] of [["claude_code", "attachments"], ["codex", "history"]] as const) {
    const original = shipped(name);
    const before = JSON.stringify(original);
    const result = withConnectorKnowledge(original);
    assert.ok(Array.isArray(result.streams));
    assert.equal(result.streams.length, original.streams.length);
    const row = result.streams.find((stream: { name: string }) => stream.name === streamName);
    assert.equal(row?.display.hide_from_owner_records, true);
    assert.equal(result.connector_id, original.connector_id);
    assert.equal(result.version, original.version);
    assert.equal(JSON.stringify(original), before);
  }
});

test("declared false visibility and declared per-format labels beat defaults", () => {
  const original = shipped("claude_code");
  const stream = original.streams.find((row: {name: string}) => row.name === "attachments");
  stream.display.hide_from_owner_records = false;
  const enriched = withConnectorKnowledge(original);
  assert.ok(Array.isArray(enriched.streams));
  assert.equal(enriched.streams.find((row: { name: string }) => row.name === "attachments").display.hide_from_owner_records, false);

  const strava = shipped("strava");
  strava.setup.manual_or_upload.file_format_labels = { strava_account_export_csv: "Declared title" };
  assert.deepEqual(withConnectorKnowledge(strava).setup, {
    ...strava.setup,
    manual_or_upload: { ...strava.setup.manual_or_upload, file_format_labels: {
      strava_account_export_csv: "Declared title", strava_account_export_zip: "Activity archive",
    } },
  });
});

test("fills platform hints without replacing a declared runtime requirement", () => {
  const original = shipped("apple_photos");
  assert.deepEqual(withConnectorKnowledge(original).runtime_requirements, {
    ...original.runtime_requirements, supported_platforms: ["darwin"],
    local_setup_instructions: "On the Mac with your Photos library, choose File > Export > Export Unmodified Originals and save the files in ~/.pdpp/imports/apple_photos/. Set APPLE_PHOTOS_EXPORT_DIR to use a different folder before running the command. The data source reads your export, not the library database.",
  });
  original.runtime_requirements.supported_platforms = [];
  assert.deepEqual((withConnectorKnowledge(original).runtime_requirements as Record<string, unknown>).supported_platforms, []);
});

test("a declared display name beats an alias, and external tooling a manifest declares stays as declared", () => {
  const github = shipped("github");
  assert.equal(withConnectorKnowledge(github), github);
  const messages = shipped("google_messages");
  const enriched = withConnectorKnowledge(messages) as { runtime_requirements: { external_tools: unknown } };
  assert.deepEqual(enriched.runtime_requirements.external_tools, messages.runtime_requirements.external_tools);
  const unnamed = { ...shipped("amazon"), display_name: "" };
  assert.equal((withConnectorKnowledge(unnamed) as { display_name: string }).display_name, "Amazon");
});

test("unlisted connectors are untouched", () => {
  for (const name of ["signal", "slack"]) {
    const manifest = shipped(name);
    assert.equal(withConnectorKnowledge(manifest), manifest);
  }
});
