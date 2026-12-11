// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { setupAttemptVisibility } from "./setup-attempt-visibility.ts";
import type { RefConnectorSummary } from "./ref-client.ts";

function settingUp(overrides: Record<string, unknown>): RefConnectorSummary {
  return {
    connection_health: { conditions: [] },
    owner_state: { resolver: "setup_in_progress" },
    ...overrides,
  } as unknown as RefConnectorSummary;
}

test("a setup attempt with saved records stays visible even when one stream has not reported", () => {
  const missing = { stream: "threads", record_count: null, last_updated: null };
  const held = { stream: "messages", record_count: 12, count_state: "known", last_updated: null };
  assert.equal(setupAttemptVisibility(settingUp({ total_records: 12, total_records_state: "known", stream_records: [held, missing] })), "show");
});

test("a setup attempt with no records and no sign-in stays hidden", () => {
  assert.equal(setupAttemptVisibility(settingUp({ total_records: 0, total_records_state: "known_zero", stream_records: [] })), "hide");
});
