// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { senderLabel } from "./sender-label.ts";

test("sender labels use a supplied name before the address", () => {
  assert.equal(senderLabel({ name: " Studio 54 ", email: "studio@example.test" }), "Studio 54");
  assert.equal(senderLabel({ name: "  ", email: "ada@example.test" }), "ada@example.test");
  assert.equal(senderLabel({ name: "田中 太郎" }), "田中 太郎");
});

test("the sender label does not fall back to identifiers", () => {
  const source = { id: "unspecified-person", email: "not-an-address" };
  assert.equal(senderLabel(source), undefined);
  assert.equal(senderLabel({}), undefined);
});
