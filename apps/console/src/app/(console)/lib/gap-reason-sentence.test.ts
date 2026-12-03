// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { gapReasonSentence } from "./gap-reason-sentence.ts";
import { slowDownSentence } from "./source-status-words.ts";

const SOURCE = "Steam";
const NOT_OWNER_VOICE_RE = /\bwe\b|\bwe'|—|–| - /i;

test("each retried reason has exactly this sentence", () => {
  assert.equal(gapReasonSentence("temporary_unavailable", SOURCE), "DataConnect could not finish this yet. The next sync tries again.");
  assert.equal(gapReasonSentence("retry_exhausted", SOURCE), "DataConnect ran out of retries in this sync. The next sync continues from here.");
  assert.equal(gapReasonSentence("run_cap_deferred", SOURCE), "This sync copied as much as one sync allows. The next sync copies the rest.");
  assert.equal(gapReasonSentence("rate_limited", SOURCE), "Steam asked DataConnect to slow down. It will try again on its own.");
  assert.equal(gapReasonSentence("upstream_pressure", SOURCE), "Steam asked DataConnect to slow down. It will try again on its own.");
});

test("the slow-down sentence is the page's one definition", () => {
  assert.equal(gapReasonSentence("rate_limited", SOURCE), slowDownSentence(SOURCE));
  assert.equal(gapReasonSentence("upstream_pressure", SOURCE), slowDownSentence(SOURCE));
});

test("a reason that is not retried by DataConnect, or none, adds no sentence", () => {
  for (const reason of ["auth_failure", "quarantined", "gone", "not_found", "permanent_forbidden", "not_available_in_mode", "out_of_scope", "source_unrepresentable", "user_disabled", "something_new", "", undefined]) {
    assert.equal(gapReasonSentence(reason, SOURCE), null, String(reason));
  }
});

test("no sentence says we, uses a dash, or lacks a full stop", () => {
  for (const reason of ["rate_limited", "temporary_unavailable", "retry_exhausted", "run_cap_deferred"]) {
    const sentence = gapReasonSentence(reason, SOURCE) ?? "";
    assert.ok(sentence.endsWith("."), sentence);
    assert.doesNotMatch(sentence, NOT_OWNER_VOICE_RE, sentence);
  }
});
