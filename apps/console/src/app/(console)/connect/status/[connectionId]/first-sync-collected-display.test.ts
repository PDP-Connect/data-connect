// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectionSetupStatus } from "../../../lib/ref-client.ts";
import { firstSyncOutcome, type FirstSyncFacts } from "./first-sync-outcome.ts";

const status = {
  connection_id: "fixture_source",
  connector_id: "fixture",
  display_name: "Fixture",
  health_state: "healthy",
  pending: false,
  running: false,
  run: { run_id: "fixture_run", status: "completed" },
  setup_kind: "manual_upload",
  setup_state: "active",
  status: "active",
} as ConnectionSetupStatus;

const streams = [
  { name: "notes", display: { label: "Notebook entries" } },
  { name: "sketches", display: { label: "Drawings" } },
  { name: "cards", display: { label: "Index cards" } },
] as NonNullable<FirstSyncFacts["streams"]>;

/** Positive completed imports only: no server, account or action. */
function display(kinds: NonNullable<FirstSyncFacts["kinds"]>) {
  return firstSyncOutcome(status, "Fixture", { kinds, streams, schedule: null }).collected;
}

test("a positive single-kind import shows its collected count and label", () => {
  assert.deepEqual(display([{ kind: "notes", count: 17 }]), [
    { stream: "notes", label: "Notebook entries", count: 17 },
  ]);
});

test("a later completed import shows every collected kind, including kinds newly arriving", () => {
  assert.deepEqual(display([{ kind: "notes", count: 17 }]), [
    { stream: "notes", label: "Notebook entries", count: 17 },
  ]);
  assert.deepEqual(display([
    { kind: "notes", count: 19 },
    { kind: "sketches", count: 4 },
    { kind: "cards", count: 11 },
  ]), [
    { stream: "notes", label: "Notebook entries", count: 19 },
    { stream: "sketches", label: "Drawings", count: 4 },
    { stream: "cards", label: "Index cards", count: 11 },
  ]);
});
