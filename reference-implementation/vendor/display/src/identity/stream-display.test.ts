// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { streamDisplayLabel, streamSingularLabel } from "./stream-display.ts";

test("stream kind labels trim authored text and humanize an absent or blank label", () => {
  const name = "recent_activity";
  const humanized = streamSingularLabel(name);
  assert.notEqual(humanized, name);
  assert.equal(streamDisplayLabel(name, undefined), humanized);
  for (const label of ["", "  "]) {
    const stream = { name, display: { label } };
    assert.equal(streamDisplayLabel(name, stream), humanized);
    assert.equal(streamDisplayLabel(name, stream, "person"), undefined);
  }

  assert.equal(streamDisplayLabel(name, { name, display: { label: name } }), name);
  const stream = { name, display: { label: "  Your saved activity  " } };
  assert.equal(streamDisplayLabel(name, stream), "Your saved activity");
  assert.equal(streamDisplayLabel(name, stream, "person"), "saved activity");
  assert.equal(streamDisplayLabel(name, { name, display: { label: "Your   " } }, "person"), undefined);
});
