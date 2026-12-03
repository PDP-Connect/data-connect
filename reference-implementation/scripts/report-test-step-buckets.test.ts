// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseShardLog } from "./report-test-step-buckets.ts";

const runId = "abc123";
const worker = `PDPP_TEST_FILE_WORKERS ${JSON.stringify({ runId, selectedFiles: 2 })}`;
const fileA = "PDPP_TEST_FILE_TIMING " + JSON.stringify({ file: "test/a.test.ts", ms: 100, runId });
const fileB = "PDPP_TEST_FILE_TIMING " + JSON.stringify({ file: "test/b.test.ts", ms: 100, runId });
const childA = "PDPP_TEST_CHILD_TIMING " + JSON.stringify({ file: "test/a.test.ts", firstTestEventMs: 10, totalMs: 50, runId });
const childB = "PDPP_TEST_CHILD_TIMING " + JSON.stringify({ file: "test/b.test.ts", firstTestEventMs: 10, totalMs: 50, runId });

test("rejects a successful shard that is missing a selected file timing record", () => {
  assert.throws(
    () => parseShardLog([worker, fileA, childA, childB].join("\n"), "postgres"),
    /expected 2 file timing records, found 1/
  );
});

test("rejects bucket records for files absent from the selected file records", () => {
  const orphan = "PDPP_TEST_SERVER_BOOT " + JSON.stringify({ file: "test/orphan.test.ts", ms: 5, runId });
  assert.throws(
    () => parseShardLog([worker, fileA, fileB, childA, childB, orphan].join("\n"), "postgres"),
    /server record references unknown file test\/orphan.test.ts/
  );
});
