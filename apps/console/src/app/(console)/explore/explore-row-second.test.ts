// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { exploreAccountLabel, exploreRecordSecond } from "./explore-presentation.ts";

const plain = { connectionDisplayName: null, preview: undefined, recordLabel: undefined, stream: "owned_games" } as const;

test("Explore keeps the shared source name", () => {
  assert.equal(exploreAccountLabel("Gmail - ada@example.com", "gmail"), "Gmail - ada@example.com");
  assert.equal(exploreAccountLabel("Gmail", "gmail"), undefined);
  assert.equal(exploreAccountLabel(null, "gmail"), undefined);
  assert.equal(exploreAccountLabel("Work mail", "gmail"), "Work mail");
});

test("a row names its account only when the caller passes one", () => {
  assert.equal(exploreRecordSecond(plain, { hideKind: true }), undefined);
  assert.equal(exploreRecordSecond(plain, { account: "ada@example.com", hideKind: true }), "ada@example.com");
});

test("a row never repeats its title on the second line", () => {
  // A record with no text of its own is titled "<Kind> from <date>"; the kind is not said twice.
  assert.equal(exploreRecordSecond(plain), undefined);
});

test("the row does not repeat its snippet when the snippet supplies its title", () => {
  const entry = {
    ...plain,
    stream: "messages",
    preview: { kind: "message", author: "ada@example.test", body: "Hello there", titleFallback: { bodyFirstLine: "Hello there", titleRoleDeclared: true } },
  } as const;
  assert.equal(exploreRecordSecond(entry, { hideKind: true }), undefined);
});
