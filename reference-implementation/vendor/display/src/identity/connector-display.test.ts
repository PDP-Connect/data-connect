// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveSourceDisplayNameFallback,
  formatConnectionDisplayName,
  formatConnectorKeyForDisplay,
  formatSourceForDisplay,
  isFallbackConnectionLabel,
} from "./connector-display.ts";

test("key-only labels use generic casing, not brand aliases", () => {
  // PAGE-RULES 6: connector names use the shared display rule.
  assert.equal(formatConnectorKeyForDisplay("github"), "Github");
  // PAGE-RULES 6: source labels use the same shared connector-name rule.
  assert.equal(formatSourceForDisplay({ id: "github", kind: "connector" }), "Github");
});

test("absent display name is a fallback", () => {
  assert.equal(isFallbackConnectionLabel({ connectorId: "gmail", displayName: null }), true);
  assert.equal(isFallbackConnectionLabel({ connectorId: "gmail", displayName: "" }), true);
  assert.equal(isFallbackConnectionLabel({ connectorId: "gmail", displayName: "   " }), true);
});

test("a registry URL display name is a fallback", () => {
  assert.equal(
    isFallbackConnectionLabel({
      connectorId: "gmail",
      displayName: "https://registry.pdpp.dev/connectors/gmail",
    }),
    true
  );
});

test("a local-device binding display name is a fallback", () => {
  assert.equal(
    isFallbackConnectionLabel({
      connectorId: "claude-code",
      displayName: "local-device:laptop:claude-code",
    }),
    true
  );
});

test("a legacy placeholder display name is a fallback", () => {
  assert.equal(isFallbackConnectionLabel({ connectorId: "gmail", displayName: "legacy" }), true);
  assert.equal(isFallbackConnectionLabel({ connectorId: "gmail", displayName: "legacy_default" }), true);
});

test("a label equal to the connector type name is a fallback", () => {
  assert.equal(isFallbackConnectionLabel({ connectorId: "gmail", displayName: "gmail" }), true);
  assert.equal(isFallbackConnectionLabel({ connectorId: "gmail", displayName: "Gmail" }), true);
  assert.equal(isFallbackConnectionLabel({ connectorId: "amazon", displayName: "Amazon", name: "Amazon" }), true);
  assert.equal(isFallbackConnectionLabel({ connectorId: "claude-code", displayName: "Claude Code" }), true);
});

test("an owner-meaningful label is not a fallback", () => {
  assert.equal(isFallbackConnectionLabel({ connectorId: "gmail", displayName: "Personal Gmail" }), false);
  assert.equal(isFallbackConnectionLabel({ connectorId: "amazon", displayName: "Shared Amazon" }), false);
});

test("deriveSourceDisplayNameFallback uses manifest name when available", () => {
  assert.equal(
    deriveSourceDisplayNameFallback({
      connectorId: "gmail",
      name: "Gmail",
    }),
    "Gmail source"
  );
  assert.equal(
    deriveSourceDisplayNameFallback({
      connectorId: "amazon",
      name: "Amazon",
    }),
    "Amazon source"
  );
  assert.equal(
    deriveSourceDisplayNameFallback({
      connectorId: "google-maps",
      name: "Google Maps",
    }),
    "Google Maps source"
  );
});

test("deriveSourceDisplayNameFallback falls back to formatted connectorId when no manifest name", () => {
  assert.equal(
    deriveSourceDisplayNameFallback({
      connectorId: "gmail",
    }),
    "Gmail source"
  );
  assert.equal(
    deriveSourceDisplayNameFallback({
      connectorId: "unknown_connector",
    }),
    "Unknown Connector source"
  );
});

test("deriveSourceDisplayNameFallback prioritizes manifest name over connectorId formatting", () => {
  assert.equal(
    deriveSourceDisplayNameFallback({
      connectorId: "google-maps",
      name: "Google Maps",
    }),
    "Google Maps source"
  );
});

test("deriveSourceDisplayNameFallback ignores displayName (already filtered by isFallbackConnectionLabel)", () => {
  assert.equal(
    deriveSourceDisplayNameFallback({
      connectorId: "gmail",
      displayName: "My Gmail",
      name: "Gmail",
    }),
    "Gmail source"
  );
});

test("deriveSourceDisplayNameFallback converts underscores/hyphens to spaces for unknown IDs", () => {
  assert.equal(
    deriveSourceDisplayNameFallback({
      connectorId: "custom_provider",
    }),
    "Custom Provider source"
  );
  assert.equal(
    deriveSourceDisplayNameFallback({
      connectorId: "my-new-connector",
    }),
    "My New Connector source"
  );
});

test("a connection name the server saved, not a person, falls back to the connector name", () => {
  for (const saved of [
    "github",
    "GitHub",
    "legacy",
    "local-device:github:abc123",
    "https://registry.pdpp.dev/connectors/github",
  ]) {
    assert.equal(formatConnectionDisplayName(saved, "GitHub", "github"), "GitHub", saved);
    assert.equal(formatConnectionDisplayName(saved, null, "github"), "this data source", saved);
  }
});

test("a connection name a person gave is shown as written", () => {
  assert.equal(formatConnectionDisplayName("  Work email ", "Gmail", "gmail"), "Work email");
});

test("a registry address gets the same display name as its bare connector key", () => {
  assert.equal(formatConnectorKeyForDisplay("https://registry.pdpp.dev/connectors/github"), "Github");
  assert.equal(formatConnectorKeyForDisplay("https://registry.pdpp.dev/connectors/chatgpt"), "Chatgpt");
  assert.equal(formatConnectorKeyForDisplay("https://registry.pdpp.dev/connectors/spotify"), "Spotify");
});

test("owner and manifest names retain their authored words", () => {
  assert.equal(formatConnectionDisplayName("Work (Live Session)", "Example (Live Session)", "one"), "Work (Live Session)");
  assert.equal(formatConnectionDisplayName(null, "Example (Live Session)", "one"), "Example (Live Session)");
  assert.notEqual(formatConnectionDisplayName("Work", null, "one"), formatConnectionDisplayName("Work (Live Session)", null, "two"));
});
