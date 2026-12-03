// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseShardTimings } from "./run-tests-shard.ts";
import { formatShardTimings, mergeRunTimings, parseShardJobLog, predictShardSeconds } from "./update-shard-timings.ts";

const stamp = "2026-12-03T17:35:47.7674355Z";

test("a shard log yields seconds for each file with a header and a timing line", () => {
  const log = [
    `﻿${stamp} PDPP_TEST_FILE_WORKERS {"availableCpus":4,"workers":4,"selectedFiles":3}`,
    `${stamp} `,
    `${stamp} ==> test/a.test.ts`,
    `${stamp} PDPP_TEST_ACCOUNTING_EVENT {"type":"test:pass"}`,
    `${stamp} PDPP_TEST_FILE_TIMING {"file":"test/a.test.ts","ms":1234}`,
    `${stamp} ==> test/b.test.ts`,
    `${stamp} PDPP_TEST_FILE_TIMING {"file":"test/b.test.ts","ms":500}`,
    `${stamp} PDPP_TEST_FILE_TIMING {"file":"test/no-header.test.ts","ms":9000}`,
    `${stamp} PDPP_TEST_FILE_TIMING {"file":"test/bad.test.ts","ms":"slow"}`,
    `\u001b[32m${stamp} ==> test/color.test.ts\u001b[0m`,
    `\u001b[32m${stamp} PDPP_TEST_FILE_TIMING {"file":"test/color.test.ts","ms":750}\u001b[0m`,
  ].join("\n");
  const { seconds, workers } = parseShardJobLog(log);
  assert.equal(workers, 4);
  assert.deepEqual(
    [...seconds],
    [
      ["test/a.test.ts", 1.234],
      ["test/b.test.ts", 0.5],
      ["test/color.test.ts", 0.75],
    ]
  );
});

test("a nested runner's echoed line does not override the outer file's own line", () => {
  const log = [
    `${stamp} ==> test/outer.test.ts`,
    `${stamp} PDPP_TEST_FILE_TIMING {"file":"test/outer.test.ts","ms":10}`,
    `${stamp} PDPP_TEST_FILE_TIMING {"file":"test/outer.test.ts","ms":60000}`,
  ].join("\n");
  assert.equal(parseShardJobLog(log).seconds.get("test/outer.test.ts"), 60);
});

test("new observations blend with prior timings and keep only the last five", () => {
  const merged = mergeRunTimings(
    [
      new Map([
        ["a", 100],
        ["b", 6],
      ]),
    ],
    {
      a: [10, 20, 30, 40, 50],
      b: [1, 2, 3, 4, 5],
    }
  );
  assert.deepEqual(merged, { a: [20, 30, 40, 50, 100], b: [2, 3, 4, 5, 6] });
  assert.deepEqual(parseShardTimings(formatShardTimings(merged)), { a: 40, b: 4 });
});

test("new files start a history from their observations", () => {
  assert.deepEqual(
    mergeRunTimings(
      [
        new Map([
          ["existing", 9],
          ["new", 2.04],
        ]),
      ],
      { existing: [8] }
    ),
    { existing: [8, 9], new: [2] }
  );
});

test("files absent from current runs are dropped, while an uninstrumented run preserves history", () => {
  const previous = { kept: [2, 3], removed: [7] };
  assert.deepEqual(mergeRunTimings([new Map([["kept", 4]])], previous), { kept: [2, 3, 4] });
  assert.deepEqual(mergeRunTimings([], previous), previous);
});

test("a timings file lists keys in code-point order, one per line", () => {
  assert.equal(
    formatShardTimings({ "scripts/a.ts": [1.5], "test/b.ts": [2, 3] }),
    '{\n  "scripts/a.ts": [1.5],\n  "test/b.ts": [2,3]\n}\n'
  );
});

test("a shard's predicted time is its total over the workers, never below its longest file", () => {
  // Two shards: {300} and {10, 10, 10, 10}.
  const timings = { big: 300, s1: 10, s2: 10, s3: 10, s4: 10 };
  const [first, second] = predictShardSeconds(timings, 2, 4);
  assert.equal(first, 300);
  assert.equal(second, 10);
  assert.deepEqual(predictShardSeconds({ a: 8, b: 8 }, 1, 4), [8]);
  assert.deepEqual(predictShardSeconds({ a: 8, b: 8, c: 8, d: 8, e: 8 }, 1, 4), [10]);
});
