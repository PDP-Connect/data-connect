// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { technicalCapabilityLabel, technicalPasswordNote, technicalPasswordState } from "./technical-words.ts";

test("desktop: the password note points at DataConnect's own Settings", () => {
  assert.match(technicalPasswordNote(true), /Settings, My sign-in/);
});

test("self-hosted: the password note names the admin with the one admin word", () => {
  const note = technicalPasswordNote(false);
  assert.match(note, /set by the admin\./);
  assert.doesNotMatch(note, /whoever runs this server/);
  assert.doesNotMatch(note, /Settings/);
});

test("the password reads one way on every page", () => {
  assert.equal(technicalPasswordState(true), "Password set");
  assert.equal(technicalPasswordState(false), "No password yet");
});

test("a known host capability reads as a sentence; an unknown id has no label, so the page prints the code", () => {
  assert.equal(technicalCapabilityLabel("installer.execute"), "Can run installers");
  assert.equal(technicalCapabilityLabel("runtime.durable"), "Saved route records remain after a restart");
  assert.equal(technicalCapabilityLabel("something.new"), null);
});
