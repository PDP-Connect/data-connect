// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { technicalPasswordNote } from "./technical-words.ts";

test("desktop: the password note points at DataConnect's own Settings", () => {
  assert.match(technicalPasswordNote(true), /Settings, Password and sign-in/);
});

test("self-hosted: the password note says whoever runs the server sets it", () => {
  const note = technicalPasswordNote(false);
  assert.match(note, /set by whoever runs this server/);
  assert.doesNotMatch(note, /Settings/);
});
