// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { needKind } from "./need-groups.ts";
import type { RefConnectorSummary } from "./ref-client.ts";
import { sourceAnswer } from "./source-status-words.ts";

const draft = (reason: string | null) => ({
  connection_id: "cin_1",
  connector_id: "northwind",
  connector_display_name: "Northwind",
  connection_health: { state: "unknown", axes: {}, conditions: [] },
  last_run: reason ? { run_id: "run_1", status: "cancelled", terminal_reason: reason, failure_reason: reason } : null,
  owner_state: { resolver: "setup_in_progress" },
  status: "draft",
  streams: [],
}) as unknown as RefConnectorSummary;

const options = { now: new Date("2026-12-01T12:00:00Z"), viewerIsRunOwner: true };

test("a setup the person stopped does not wait for them to finish a step", () => {
  const answer = sourceAnswer(draft("owner_cancelled"), options);
  assert.equal(answer.words, "You stopped setup");
  assert.equal(answer.needsYou, false);
  assert.equal(answer.action?.label, "Start again");
});

test("a setup nobody stopped is still in progress and needs them", () => {
  const source = draft(null);
  const answer = sourceAnswer(source, options);
  assert.equal(answer.words, "Setup in progress");
  assert.equal(answer.needsYou, true);
  assert.equal(needKind({ actionSurface: null, source, status: answer }), "waiting");
});
