// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseShardLog, sumLaneTotals } from "./report-test-step-buckets.ts";

const runId = "abc123";
const worker = `PDPP_TEST_FILE_WORKERS ${JSON.stringify({ runId, selectedFiles: 2 })}`;
const fileA = "PDPP_TEST_FILE_TIMING " + JSON.stringify({ file: "test/a.test.ts", ms: 100, runId });
const fileB = "PDPP_TEST_FILE_TIMING " + JSON.stringify({ file: "test/b.test.ts", ms: 100, runId });
const childA = "PDPP_TEST_CHILD_TIMING " + JSON.stringify({ file: "test/a.test.ts", firstTestEventMs: 10, totalMs: 50, runId });
const childB = "PDPP_TEST_CHILD_TIMING " + JSON.stringify({ file: "test/b.test.ts", firstTestEventMs: 10, totalMs: 50, runId });
const rusageA = "PDPP_TEST_CHILD_RUSAGE " + JSON.stringify({ file: "test/a.test.ts", userMs: 70, systemMs: 30, maxRssKb: 4096 });
const rusageB = "PDPP_TEST_CHILD_RUSAGE " + JSON.stringify({ file: "test/b.test.ts", userMs: 20, systemMs: 10, maxRssKb: 8192 });

test("rejects a successful shard that is missing a selected file timing record", () => {
  assert.throws(
    () => parseShardLog([worker, fileA, childA, childB].join("\n"), "postgres"),
    /expected 2 file timing records, found 1/
  );
});

test("rejects bucket records for files absent from the selected file records", () => {
  const orphan = "PDPP_TEST_SERVER_BOOT " + JSON.stringify({ file: "test/orphan.test.ts", ms: 5, bootstrapSkipped: false, runId });
  assert.throws(
    () => parseShardLog([worker, fileA, fileB, childA, childB, orphan].join("\n"), "postgres"),
    /server-full record references unknown file test\/orphan.test.ts/
  );
});

test("attributes restore database timing to its selected test file", () => {
  const restoreProvision = "PDPP_TEST_DB_PROVISION " + JSON.stringify({ file: "test/a.test.ts.restore", path: "cold-bootstrap", ms: 20, runId });
  const restoreDrop = "PDPP_TEST_DB_DROP " + JSON.stringify({ file: "test/a.test.ts.restore", ms: 5, runId });
  const tempDb = "PDPP_TEST_TEMP_DB " + JSON.stringify({ file: "test/a.test.ts", ms: 80, path: "cold-bootstrap", runId });
  const oneFileWorker = `PDPP_TEST_FILE_WORKERS ${JSON.stringify({ runId, selectedFiles: 1 })}`;
  const oneFileTiming = "PDPP_TEST_FILE_TIMING " + JSON.stringify({ file: "test/a.test.ts", ms: 100, runId });
  const shard = parseShardLog([oneFileWorker, oneFileTiming, childA, restoreProvision, restoreDrop, tempDb].join("\n"), "postgres");
  assert.deepEqual([shard.counts["provision-cold"], shard.ms["provision-cold"]], [1, 20]);
  assert.equal(shard.counts.drop, 1);
  assert.equal(shard.ms.drop, 5);
  assert.equal(shard.ms.remainder, 65);
  assert.deepEqual([shard.tempDbLifecycle.count, shard.tempDbLifecycle.ms], [1, 80]);
});

test("sums lane milliseconds once and combines per-file totals", () => {
  const tempDb = "PDPP_TEST_TEMP_DB " + JSON.stringify({ file: "test/a.test.ts", ms: 25, path: "template-clone", runId });
  const shard = parseShardLog([worker, fileA, fileB, childA, childB, rusageA, rusageB, tempDb].join("\n"), "memory-default");
  const summed = sumLaneTotals([shard, shard]);
  assert.equal(summed.counts.fixed, 4);
  assert.equal(summed.ms.fixed, 40);
  assert.deepEqual([summed.files.fixed.get("test/a.test.ts"), summed.files.fixed.get("test/b.test.ts")], [20, 20]);
  assert.deepEqual([summed.tempDbLifecycle.count, summed.tempDbLifecycle.ms], [2, 50]);
  assert.equal(summed.cpuMs.get("test/a.test.ts"), 200);
  assert.equal(summed.fixedCpuMs.get("test/a.test.ts"), 40);
  assert.equal(summed.rssKb.get("test/b.test.ts"), 8192);
  assert.equal(summed.selectedFiles, 4);
});

test("splits server boots by whether the verified bootstrap was skipped", () => {
  const oneWorker = `PDPP_TEST_FILE_WORKERS ${JSON.stringify({ runId, selectedFiles: 1 })}`;
  const oneFile = "PDPP_TEST_FILE_TIMING " + JSON.stringify({ file: "test/a.test.ts", ms: 100, runId });
  const child = "PDPP_TEST_CHILD_TIMING " + JSON.stringify({ file: "test/a.test.ts", firstTestEventMs: 10, totalMs: 50, runId });
  const fast = "PDPP_TEST_SERVER_BOOT " + JSON.stringify({ file: "test/a.test.ts", ms: 20, bootstrapSkipped: true, runId });
  const full = "PDPP_TEST_SERVER_BOOT " + JSON.stringify({ file: "test/a.test.ts", ms: 30, bootstrapSkipped: false, runId });
  const shard = parseShardLog([oneWorker, oneFile, child, fast, full].join("\n"), "postgres");
  assert.equal(shard.counts["server-fast"], 1);
  assert.equal(shard.counts["server-full"], 1);
  assert.equal(shard.ms["server-fast"], 20);
  assert.equal(shard.ms["server-full"], 30);
});
