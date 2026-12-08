// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { planFeedbackFiles } from "./run-tests-feedback-plan.ts";

function files(n: number) {
  return Array.from({ length: n }, (_, index) => `test/f${String(index).padStart(3, "0")}.test.ts`);
}

test("splits only at ten per profile shard and assigns every file once", () => {
  for (const [profile, threshold, count] of [["memory-default", 50, 5], ["postgres", 60, 6]] as const) {
    const small = files(threshold - 1);
    assert.equal(planFeedbackFiles({ files: small, consoleFiles: [] }, profile, {}).include.length, 1);
    const large = files(threshold);
    const consoleFile = large.at(-1) as string;
    const matrix = planFeedbackFiles({ files: large, consoleFiles: [consoleFile] }, profile, {}).include;
    assert.equal(matrix.length, count);
    assert.ok(matrix.every((row) => row.files.length));
    assert.deepEqual(matrix.flatMap((row) => row.files).sort(), large);
    assert.deepEqual(matrix.filter((row) => row.console), matrix.filter((row) => row.files.includes(consoleFile)));
  }
});

test("takes largest times first, uses median for missing timings and assigns no full-suite affinity", () => {
  const input = { files: files(50), consoleFiles: [] };
  const timings = { [input.files[0] as string]: 100, [input.files[1] as string]: 80, [input.files[2] as string]: 1 };
  const { include } = planFeedbackFiles(input, "memory-default", timings);
  assert.equal(include[0]?.files[0], input.files[0]);
  assert.equal(include[1]?.files[0], input.files[1]);
  assert.equal(include[2]?.files[0], input.files[3]); // unknown median outweighs the measured one-second file
  assert.throws(() => planFeedbackFiles({ files: [], consoleFiles: [] }, "memory-default", {}), /invalid/);
  assert.throws(() => planFeedbackFiles({ files: [input.files[0], input.files[0]] as string[], consoleFiles: [] }, "postgres", {}), /invalid/);
});
