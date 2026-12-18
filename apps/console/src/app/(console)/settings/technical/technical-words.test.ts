// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { technicalCapabilityLabel, technicalPasswordState } from "./technical-words.ts";

test("the password reads one way on every page", () => {
  assert.equal(technicalPasswordState(true), "Password set");
  assert.equal(technicalPasswordState(false), "No password yet");
});

test("a known host capability reads as a sentence; an unknown id has no label, so the page prints the code", () => {
  assert.equal(technicalCapabilityLabel("installer.execute"), "Can run installers");
  assert.equal(technicalCapabilityLabel("runtime.durable"), "Saved route records remain after a restart");
  assert.equal(technicalCapabilityLabel("something.new"), null);
});
