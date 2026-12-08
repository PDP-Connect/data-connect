// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { resolveSyncCause } from "./sync-cause.ts";

test("whole reported sign-in identifiers use the existing repair step; arbitrary prose and suffixes do not", () => {
  for (const code of ["example_auth_failed", "example_source_auth_or_challenge"]) {
    const cause = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { code } }, "Example");
    assert.equal(cause.action, "Sign in again");
    assert.equal(cause.needsPerson, true);
  }
  for (const code of ["oauth_failed", "example_auth_failed_later", "previously saw example_auth_failed"]) {
    const cause = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { code } }, "Example");
    assert.equal(cause.unrecognised, true);
    assert.notEqual(cause.action, "Sign in again");
  }
});

test("typed runtime wording wins; an unrecognised source explanation is distinct from no explanation", () => {
  const typed = resolveSyncCause({
    reason: "controller_terminated_while_awaiting_owner_interaction",
    connector_error: { code: "example_auth_failed" },
  }, "Example");
  assert.equal(typed.sentence, "DataConnect restarted while this sync was waiting for you. Start it again.");
  assert.equal(typed.stop?.failure, false);
  assert.equal(resolveSyncCause({
    reason: "connector_reported_failed",
    connector_error: { code: "controller_terminated_while_awaiting_owner_interaction" },
  }, "Example").unrecognised, true);

  const supplied = resolveSyncCause({ reason: "connector_reported_failed", connector_error: { code: "example_unknown_marker" } }, "Example");
  assert.equal(supplied.sentence, "The last sync stopped. DataConnect doesn’t recognise the reason this data source gave.");
  assert.doesNotMatch(JSON.stringify(supplied), /example_unknown_marker/);
  const absent = resolveSyncCause({ reason: "connector_reported_failed", connector_error: {} }, "Example");
  assert.match(absent.sentence, /doesn’t know why/);
});

test("a retryable report does not infer sign-in, and an explicit refresh hint still does", () => {
  const evidence = { reason: "connector_reported_failed", connector_error: { code: "example_auth_failed", retryable: true } };
  assert.notEqual(resolveSyncCause(evidence, "Example").action, "Sign in again");
  assert.equal(resolveSyncCause({
    ...evidence, connector_error: { ...evidence.connector_error, recovery_hint: { action: "refresh_credentials" } },
  }, "Example").action, "Sign in again");
});
