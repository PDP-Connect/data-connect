// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { exploreAccountLabel, exploreRecordSecond } from "./explore-presentation.ts";

const plain = { connectionDisplayName: null, preview: undefined, recordLabel: undefined, stream: "owned_games" } as const;

test("the account label is the part of the source name after the connector's own name", () => {
  assert.equal(exploreAccountLabel("Gmail - ada@example.com", "gmail"), "ada@example.com");
  assert.equal(exploreAccountLabel("Gmail", "gmail"), undefined);
  assert.equal(exploreAccountLabel(null, "gmail"), undefined);
  assert.equal(exploreAccountLabel("Work mail", "gmail"), "Work mail");
});

test("a row names its account only when the caller passes one", () => {
  assert.equal(exploreRecordSecond(plain, { hideKind: true }), undefined);
  assert.equal(exploreRecordSecond(plain, { account: "ada@example.com", hideKind: true }), "ada@example.com");
});

test("a row never repeats its title on the second line", () => {
  // A record with no name of its own is titled by its kind; the kind is not said twice.
  assert.equal(exploreRecordSecond(plain), undefined);
});
