// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { describeError } from "../lib/describe-error.ts";
import { noRecordOfApp } from "./no-record-request-words.ts";

// Risk: the page that says "no record of the app" shows for the wrong failures, or never shows for the real answer.
// Oracle: the message the approve step keeps (describeError of the server's answer), for the answers the server gives.
test("only the server's answer that it has no record of the app opens the no-record page", () => {
  // The envelope the server writes for a thrown invalid_client (handleError, then pdppError): { error: { code, message } }.
  const noRecord = describeError({ error: { code: "invalid_client", message: "Unknown client_id: https://app.example/id.json", type: "invalid_request_error" } }, "consent approval failed (400)");
  assert.equal(noRecordOfApp(noRecord), true);
  assert.equal(noRecordOfApp("invalid_client: Unknown client_id"), true);
  for (const other of [
    describeError({ error: { code: "not_found", message: "Pending consent request not found" } }, "consent approval failed (404)"),
    describeError({ error: { code: "invalid_request", message: "approval_review_revision does not match" } }, "consent approval failed (409)"),
    "consent approval failed (500)",
    "",
    undefined,
  ]) {
    assert.equal(noRecordOfApp(other), false, String(other));
  }
});
