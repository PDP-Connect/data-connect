// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { completionSourceSummary } from "./completion-source-summary.ts";

test("completion uses every readable name through three, then first two and a count", () => {
  assert.equal(completionSourceSummary([], "en-US"), "");
  assert.equal(completionSourceSummary(["Travel"], "en-US"), "Travel");
  assert.equal(completionSourceSummary(["Travel", "Mail"], "en-US"), "Travel and Mail");
  assert.equal(completionSourceSummary(["Travel", "Mail", "Photos"], "en-US"), "Travel, Mail and Photos");
  assert.equal(completionSourceSummary(["Travel", "Mail", "Photos", "Notes"], "en-US"), "Travel, Mail and 2 more");
  assert.equal(completionSourceSummary(["Travel", "Mail", "Photos", "Notes", "Books"], "en-US"), "Travel, Mail and 3 more");
});

test("blank names do not use a slot; punctuation in actual names and the local conjunction are kept", () => {
  assert.equal(completionSourceSummary(["North, West", "", "Mail", " ", "Photos"], "en-US"), "North, West, Mail and Photos");
  assert.equal(completionSourceSummary(["", " "], "en-US"), "");
  assert.equal(completionSourceSummary(["Reisen", "Post", "Fotos"], "de-DE"), "Reisen, Post und Fotos");
});
