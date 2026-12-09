// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { sourceRecordLabel, sourceRecordLabelInSentence, type OwnerStreamDeclaration } from "./source-record-label.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { isOwnerRecordKind, isPickerOfferedKind } from "./source-record-label.ts";


function shipped(name: string): OwnerStreamDeclaration[] {
  return (JSON.parse(readFileSync(new URL(
    `../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/${name}/manifest.json`,
    import.meta.url,
  ), "utf8")) as { streams: OwnerStreamDeclaration[] }).streams;
}

test("owner history and access hide only declared inventory on the shipped manifests", () => {
  const claude = shipped("claude_code");
  const codex = shipped("codex");
  const health = shipped("apple_health");
  for (const [name, streams] of [["file_history", claude], ["history", codex], ["session_index", codex], ["backup_inventory", claude]] as const) {
    assert.equal(isOwnerRecordKind(name, streams), false, name);
  }
  for (const [name, streams, label] of [
    ["attachments", claude, "Claude Code events"],
    ["usage", claude, "Your Claude Code usage"],
    ["coverage_diagnostics", health, "What was imported"],
  ] as const) {
    assert.equal(isOwnerRecordKind(name, streams), true, name);
    assert.equal(sourceRecordLabel(name, streams), label);
  }
  assert.equal(isOwnerRecordKind("history", undefined), true, "a missing manifest must not guess by name");
  assert.equal(isOwnerRecordKind("history", [{ name: "history", coverage_policy: "collect" }]), true);
});

test("the approval picker keeps offering what it offered; the shipped declarations do not yet say the same", () => {
  for (const name of ["coverage_diagnostics", "config_inventory", "cache_inventory", "backup_inventory", "context_mode", "session_index"]) assert.equal(isPickerOfferedKind(name, "mail"), false, name);
  for (const name of ["attachments", "usage", "file_history", "debug_artifacts", "downloads", "logs"]) assert.equal(isPickerOfferedKind(name, "claude-code"), false, name);
  for (const name of ["history", "memories"]) assert.equal(isPickerOfferedKind(name, "codex"), false, name);
  for (const name of ["events", "messages", "sessions", "orders", "usage", "history", "attachments"]) assert.equal(isPickerOfferedKind(name, "mail"), true, name);
  // What the picker would newly offer if it followed the declarations alone. When a manifest declares one of these,
  // drop it here; when this list is empty, delete the picker's own rule (see isPickerOfferedKind).
  const undeclared = [
    ["claude_code", "claude-code", "attachments"], ["claude_code", "claude-code", "usage"], ["apple_health", "apple-health", "coverage_diagnostics"],
  ] as const;
  for (const [fixture, connectorId, name] of undeclared) {
    assert.equal(isPickerOfferedKind(name, connectorId), false, `${connectorId}/${name} is withheld by the picker`);
    assert.equal(isOwnerRecordKind(name, shipped(fixture)), true, `${connectorId}/${name} is not declared inventory only`);
  }
});

// Round 10 (F17): a record kind inside a sentence drops its capital, by this one function.
test("a record kind inside a sentence is lower-cased when it opens with a common word", () => {
  const streams = [{ name: "friends", display: { label: "Your Steam friends" } }] as never;
  assert.equal(sourceRecordLabelInSentence("friends", streams, { displayName: "Steam" }), "your Steam friends");
  assert.equal(sourceRecordLabelInSentence("transactions"), "transactions");
});

test("a kind's first word is lowered whatever it is, except the service's own name", () => {
  const streams = [
    { name: "message_bodies", display: { label: "The text of your emails" } },
    { name: "transactions", display: { label: "Your USAA transactions" } },
    { name: "plays", display: { label: "Steam games" } },
  ] as never;
  assert.equal(sourceRecordLabelInSentence("message_bodies", streams, { displayName: "Gmail" }), "the text of your emails");
  assert.equal(sourceRecordLabelInSentence("transactions", streams, { displayName: "USAA" }), "your USAA transactions");
  assert.equal(sourceRecordLabelInSentence("plays", streams, { displayName: "Steam" }), "Steam games");
  assert.equal(sourceRecordLabelInSentence("plays", streams, { displayName: "Other" }), "steam games");
});
