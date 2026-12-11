// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { viewerOwnsRun } from "./viewer-owns-run.ts";

test("an owner session owns the run on a one-person instance, where no person is named", () => {
  assert.equal(viewerOwnsRun({ isInstanceOwner: true }), true);
  assert.equal(viewerOwnsRun({ isInstanceOwner: true }, {}), true);
  assert.equal(viewerOwnsRun({ isInstanceOwner: true, personId: "p_a" }, {}), true);
  assert.equal(viewerOwnsRun({ isInstanceOwner: true }, { personId: "p_a" }), true);
});

test("with a person on both sides, only the same person owns the run", () => {
  assert.equal(viewerOwnsRun({ isInstanceOwner: true, personId: "p_a" }, { personId: "p_a" }), true);
  assert.equal(viewerOwnsRun({ isInstanceOwner: true, personId: "p_a" }, { personId: "p_b" }), false);
});

test("a session without viewer context, or not the instance owner, owns nothing", () => {
  assert.equal(viewerOwnsRun(undefined), false);
  assert.equal(viewerOwnsRun(null, { personId: "p_a" }), false);
  assert.equal(viewerOwnsRun({ isInstanceOwner: false }), false);
  assert.equal(viewerOwnsRun({ isInstanceOwner: false, personId: "p_a" }, { personId: "p_a" }), false);
});
