// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectionSetupStatus } from "../../../lib/ref-client.ts";
import { firstSyncOutcome } from "./first-sync-outcome.ts";

const status = {
  connection_id: "conn_1",
  connector_id: "northwind",
  credential: { captured_at: null, credential_kind: "api_token", present: true, rotated_at: null },
  last_error: null,
  run: { finished_at: null, records_emitted: null, reported_records_emitted: null, run_id: "run_1", started_at: null, status: "failed" },
  setup_kind: "static_secret",
  setup_state: "first_sync_failed",
  status: "draft",
} as unknown as ConnectionSetupStatus;

const outcome = (viewerMayUpdate: boolean) =>
  firstSyncOutcome(status, "Northwind", { kinds: null, schedule: undefined, failureReason: "unsupported_required_binding", runStatus: "failed", viewerMayUpdate });

test("a refused connector version says an update is needed and leads to Data source updates, not to Try again", () => {
  const page = outcome(true);
  assert.match(page.note ?? "", /needs an update/);
  assert.deepEqual(page.primary, { href: "/settings/data-source-updates", label: "Open Data source updates" });
  assert.equal(page.secondary, undefined);
});

test("someone who may not update is told whom to ask", () => {
  const page = outcome(false);
  assert.match(page.note ?? "", /Ask an admin to update it\./);
  assert.doesNotMatch(JSON.stringify(page), /Try again|data-source-updates/);
});
