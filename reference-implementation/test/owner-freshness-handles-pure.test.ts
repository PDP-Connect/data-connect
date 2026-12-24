// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { projectOwnerFreshnessHandles } from "../server/owner-connection-read-handles.ts";

test("owner freshness maps only selected entries and preserves null times", () => {
  const entries = [
    { instance_id: "stored-a", last_success_at: "2026-01-01T00:00:00Z", last_failure_at: null },
    { instance_id: "stored-b", last_success_at: null, last_failure_at: null },
  ];
  const handles = new Map([["stored-a", "owner-a"], ["stored-b", "owner-b"], ["not-selected", "owner-c"]]);
  assert.deepEqual(projectOwnerFreshnessHandles(entries, handles), [
    { ...entries[0], instance_id: "owner-a" },
    { ...entries[1], instance_id: "owner-b" },
  ]);
  assert.equal(entries[0]?.instance_id, "stored-a");
  assert.deepEqual(projectOwnerFreshnessHandles(entries, new Map([["stored-a", "owner-a"]])), [
    { ...entries[0], instance_id: "owner-a" }, entries[1],
  ]);
  assert.equal(projectOwnerFreshnessHandles(null, handles), null);
});
