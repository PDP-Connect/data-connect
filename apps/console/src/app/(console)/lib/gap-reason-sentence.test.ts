// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { gapReasonSentence, gapSentence } from "./gap-reason-sentence.ts";
import { slowDownCause } from "./source-status-words.ts";

const SOURCE = "Steam";
const NOT_OWNER_VOICE_RE = /\bwe\b|\bwe'|—|–| - /i;

test("each recorded reason has a sentence without a retry promise", () => {
  assert.equal(gapReasonSentence("temporary_unavailable", SOURCE), "DataConnect could not finish copying these records.");
  assert.equal(gapReasonSentence("connector_transform_failed", SOURCE), "DataConnect can’t read these records yet.");
  assert.equal(gapReasonSentence("retry_exhausted", SOURCE), "DataConnect ran out of retries during the sync.");
  assert.equal(gapReasonSentence("run_cap_deferred", SOURCE), "The sync copied as much as one sync allows.");
  assert.equal(gapReasonSentence("rate_limited", SOURCE), "Steam asked DataConnect to slow down.");
  assert.equal(gapReasonSentence("upstream_pressure", SOURCE), "Steam asked DataConnect to slow down.");
});

test("the slow-down sentence is the page’s one definition", () => {
  assert.equal(gapReasonSentence("rate_limited", SOURCE), slowDownCause(SOURCE));
  assert.equal(gapReasonSentence("upstream_pressure", SOURCE), slowDownCause(SOURCE));
});

test("a reason that is not retried by DataConnect, or none, adds no sentence", () => {
  for (const reason of ["auth_failure", "quarantined", "gone", "not_found", "permanent_forbidden", "not_available_in_mode", "out_of_scope", "source_unrepresentable", "user_disabled", "something_new", "", undefined]) {
    assert.equal(gapReasonSentence(reason, SOURCE), null, String(reason));
  }
});

test("informational reasons use their recorded meaning", () => {
  assert.equal(gapSentence("out_of_scope", SOURCE, "informational"), "This item is outside what you’ve chosen to collect.");
  assert.equal(gapSentence("user_disabled", SOURCE, "informational"), "This was turned off in your collection settings.");
  assert.equal(gapSentence("not_available_in_mode", SOURCE, "informational"), "This item is not available with the settings you’ve chosen.");
  assert.equal(gapSentence("new_informational_code", SOURCE, "informational"), "This item was not copied because it was marked informational.");
  assert.equal(gapSentence("out_of_scope", SOURCE), "Some records could not be copied, and DataConnect doesn’t know why.");
});

test("no sentence says we, uses a dash, or lacks a full stop", () => {
  for (const reason of ["rate_limited", "temporary_unavailable", "retry_exhausted", "run_cap_deferred"]) {
    const sentence = gapReasonSentence(reason, SOURCE) ?? "";
    assert.ok(sentence.endsWith("."), sentence);
    assert.doesNotMatch(sentence, NOT_OWNER_VOICE_RE, sentence);
  }
});
