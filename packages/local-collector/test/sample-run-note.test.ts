// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { sampleRunNote } from "../src/sample-run-note.ts";

const result = { recordsSeen: 0, sampleLimit: 10, anotherRunActive: false, skippedScanForBacklog: false, stoppedAtRunLimit: false };

test("a skipped scan says why nothing was read, not that it was a complete pass", () => {
  const note = sampleRunNote({ ...result, skippedScanForBacklog: true });
  assert.equal(note, "Nothing was read because earlier work must be sent or cleared first.");
  assert.doesNotMatch(note, /complete pass/i);
});

test("a scan which actually finished preserves the existing complete-pass wording, including an empty source", () => {
  for (const recordsSeen of [0, 4]) {
    assert.equal(sampleRunNote({ ...result, recordsSeen }), `The connector finished on its own after ${recordsSeen} record(s), under the 10 sample limit — this was a complete pass, not a truncated one.`);
  }
});

test("a sample stopped at its limit preserves the existing truncated-pass wording", () => {
  assert.equal(sampleRunNote({ ...result, recordsSeen: 10 }), "Sample stopped after 10 record(s) (limit 10). These records are durably queued but this is NOT a complete collection — the connector was stopped before finishing its scan, so no coverage checkpoint was recorded. Run `run` (without --sample) to collect the full source, or `recover --apply` to drain what was already queued.");
});

test("another active run preserves the existing no-work wording", () => {
  assert.equal(sampleRunNote({ ...result, anotherRunActive: true }), "Another run of this source is still at work, so this one did nothing.");
});

test("a scan that stopped at the most one run reads is not called complete", () => {
  const note = sampleRunNote({ ...result, recordsSeen: 4, stoppedAtRunLimit: true });
  assert.match(note, /More history is still to come/);
  assert.doesNotMatch(note, /complete pass/i);
});
