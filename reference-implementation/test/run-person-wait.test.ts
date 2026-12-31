// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";

import { openPersonWait, type RunWaitEvent } from "../lib/run-person-wait.ts";

let second = 0;
const event = (event_type: string, data: Record<string, unknown> = {}, interaction_id: string | null = null): RunWaitEvent => ({
  data, event_type, interaction_id, occurred_at: `2026-11-01T00:00:${String(second++ % 60).padStart(2, "0")}.000Z`,
});
const asked = (id: string, extra: Record<string, unknown> = {}) =>
  event("run.assistance_requested", { assistance_request_id: id, kind: "otp", message: "the question", owner_action: "provide_value", ...extra });

test("an open request is a wait with its kind and time, and without its text", () => {
  const request = asked("a");
  assert.deepEqual(openPersonWait([event("run.started"), request, event("run.progress_reported")]), { kind: "otp", since: request.occurred_at });
});

test("a request that was answered, cancelled, escalated or timed out is no wait", () => {
  for (const end of ["resolved", "cancelled", "escalated", "timed_out"]) {
    assert.equal(openPersonWait([asked("a"), event(`run.assistance_${end}`, { assistance_request_id: "a" })]), null, end);
    assert.equal(openPersonWait([asked("a"), event(`run.assistance_${end}`)]), null, `${end} without an id closes the newest`);
  }
  assert.equal(openPersonWait([event("run.interaction_required", { kind: "otp" }, "a"), event("run.interaction_completed", {}, "a")]), null);
});

test("one question stored as an interaction and as a request is closed once for both", () => {
  const pair = [event("run.interaction_required", { kind: "otp" }, "a"), asked("a")];
  assert.equal(openPersonWait(pair)?.kind, "otp");
  assert.equal(openPersonWait([...pair, event("run.assistance_resolved")]), null);
});

test("the newest open request counts, also after an older one was answered", () => {
  assert.equal(openPersonWait([asked("a"), event("run.assistance_resolved", { assistance_request_id: "a" }), asked("b", { kind: "credentials" })])?.kind, "credentials");
});

test("a message that asks for nothing is no wait", () => {
  assert.equal(openPersonWait([asked("a", { owner_action: "none" })]), null);
});

test("a notice does not hide or revive a request that needs the person", () => {
  const request = asked("a");
  const notice = asked("notice", { owner_action: "none" });
  assert.equal(openPersonWait([request, notice])?.since, request.occurred_at);
  assert.equal(openPersonWait([request, event("run.assistance_resolved", { assistance_request_id: "a" }), notice]), null);
});

test("a kind that is not a plain word does not go out", () => {
  assert.equal(openPersonWait([asked("a", { kind: "code for ada@example.test", owner_action: undefined })])?.kind, "other");
  assert.equal(openPersonWait([asked("a", { kind: undefined, owner_action: "act_elsewhere" })])?.kind, "act_elsewhere");
});
