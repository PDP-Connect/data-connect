// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ConnectionSetupStatus } from "../../../lib/ref-client.ts";
import { flatConnectorError, unknownSyncStop } from "../../../lib/sync-cause.ts";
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

const page = (terminal: object) =>
  firstSyncOutcome(status, "Northwind", { connectorError: flatConnectorError(terminal), failureReason: "connector_reported_failed", runStatus: "failed" });

test("a refused key is named as refused when the run carries only the connector's message", () => {
  const outcome = page({ connector_error_message: "northwind_auth_failed", connector_error_retryable: false });
  assert.equal(outcome.title, "Northwind didn’t accept the key.");
  assert.notEqual(outcome.note, unknownSyncStop());
});

test("the status page, the sync page and its technical details read the run's error that way", () => {
  for (const file of ["./page.tsx", "../../../syncs/[runId]/load-one-sync.ts", "../../../syncs/[runId]/technical-page.tsx"]) {
    assert.match(readFileSync(new URL(file, import.meta.url), "utf8"), /flatConnectorError\((terminal\?\.data|failure\.data)\)/, file);
  }
});
