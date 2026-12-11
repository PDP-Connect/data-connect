// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { SCHEDULED_OWNER_WAIT_EVENT } from "../lib/scheduled-owner-waits.ts";
import { readFileSync } from "node:fs";

test("recommendation requires three explicit scheduled-run waits by the exact owner and connection", () => {
  const query = readFileSync(new URL("../lib/scheduled-owner-waits.ts", import.meta.url), "utf8");
  assert.match(query, /c.owner_subject_id = \? AND r.trigger_kind = 'scheduled'/u);
  assert.match(query, /l.ordinal <= 3/u);
  assert.match(query, /COUNT\(\*\) = 3/u);
  assert.match(query, /e.connector_instance_id = l.connector_instance_id\s+AND e.run_id = l.run_id/u);
  assert.match(query, /THEN 1 ELSE 0 END\) = 3/u);
  assert.equal(SCHEDULED_OWNER_WAIT_EVENT, "run.scheduled_owner_wait_observed");
});
