// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverSelectedTestFiles } from "./run-tests-discovery.ts";
import {
  parseShardTimingHistory,
  parseShardTimings,
  readShardTimings,
  shardSetupForProfile,
  type ShardTimings,
  selectTestShard,
  withoutShardEnvironment,
} from "./run-tests-shard.ts";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const SHARD_TIMINGS_ERROR = /shard timings/;
const ZERO_FILES_ERROR = /zero files/;
const INVALID_SHARD_ERROR = /shard/;

test("shards partition the actual unsharded file list exactly and deterministically, with and without timings", async () => {
  const full = await discoverSelectedTestFiles(repoRoot, join(repoRoot, "test"), undefined);
  const cases: [number, ShardTimings][] = [
    [5, {}],
    [5, readShardTimings("memory-default")],
    [6, readShardTimings("postgres")],
  ];
  for (const [count, timings] of cases) {
    const shards = Array.from({ length: count }, (_, index) => selectTestShard(full, index, count, timings));
    assert.ok(shards.every((files) => files.length > 0));
    assert.deepEqual(shards.flat().sort(), full);
    assert.equal(new Set(shards.flat()).size, full.length);
    assert.deepEqual(
      shards,
      Array.from({ length: count }, (_, index) => selectTestShard(full, index, count, timings))
    );
  }
});

test("the split does not depend on the order of the file list", () => {
  const files = ["a", "b", "c", "d", "e", "f", "g"];
  const timings: ShardTimings = { a: 9, b: 7, c: 7, d: 3, e: 3, f: 1 };
  for (const index of [0, 1, 2]) {
    assert.deepEqual(
      selectTestShard(files, index, 3, timings),
      selectTestShard([...files].reverse(), index, 3, timings)
    );
  }
});

test("console build and shard-0 step time are charged to their shard and readers remain beside that build", () => {
  const memorySetup = shardSetupForProfile("memory-default", 6);
  assert.deepEqual(memorySetup.secondsByShard, [138, 0, 0, 67, 56, 0]);
  assert.deepEqual(memorySetup.requiredShardByFile, {
    "test/dashboard-proxy-redirect.test.ts": 0,
    "test/composed-origin.test.ts": 3,
  });

  const postgresSetup = shardSetupForProfile("postgres", 7);
  assert.deepEqual(postgresSetup.secondsByShard, [182, 0, 0, 0, 201, 0, 0]);
  assert.deepEqual(postgresSetup.requiredShardByFile, {
    "test/composed-origin.test.ts": 0,
    "test/dashboard-proxy-redirect.test.ts": 4,
  });
  assert.throws(() => shardSetupForProfile("postgres", 5), /unexpected shard count/);
});

test("recorded timings balance a skewed set where the file index would not", () => {
  // Every third file is heavy, so splitting by index puts all of them in shard 0.
  const files = Array.from({ length: 30 }, (_, index) => `f${String(index).padStart(2, "0")}`);
  const timings: Record<string, number> = {};
  files.forEach((file, index) => {
    timings[file] = index % 3 === 0 ? 100 : 5;
  });
  const total = (shard: readonly string[]) => shard.reduce((sum, file) => sum + (timings[file] as number), 0);
  const byIndex = [0, 1, 2].map((index) => files.filter((_, position) => position % 3 === index));
  const balanced = [0, 1, 2].map((index) => selectTestShard(files, index, 3, timings));
  const lowerBound = Math.max(100, total(files) / 3);
  assert.ok(Math.max(...byIndex.map(total)) > 2 * lowerBound);
  assert.ok(Math.max(...balanced.map(total)) <= (4 / 3) * lowerBound, "LPT stays within 4/3 of the lower bound");
  assert.equal(balanced.flat().length, files.length);
});

test("a shard lists its files longest first", () => {
  const timings: ShardTimings = { a: 1, b: 50, c: 20, d: 30 };
  assert.deepEqual(selectTestShard(["a", "b", "c", "d"], 0, 1, timings), ["b", "d", "c", "a"]);
});

test("a file with no recorded time weighs the median of the recorded files", () => {
  const timings: ShardTimings = { a: 10, b: 30, c: 20 };
  // x weighs the median, 20, so it joins c's shard; as a 1 second file it would join b's.
  const shards = [0, 1].map((index) => selectTestShard(["a", "b", "c", "x"], index, 2, timings));
  assert.deepEqual(shards, [
    ["b", "a"],
    ["c", "x"],
  ]);
});

test("no shard stays empty while files remain, even for zero-second timings", () => {
  const files = ["a", "b", "c", "d"];
  const timings: ShardTimings = { a: 0, b: 0, c: 0, d: 0 };
  for (const index of [0, 1, 2, 3]) {
    assert.equal(selectTestShard(files, index, 4, timings).length, 1);
  }
});

test("timings files accept legacy values and use the median of recent observations", () => {
  assert.deepEqual(parseShardTimings('{"a": 1.5, "b": 0}'), { a: 1.5, b: 0 });
  assert.deepEqual(parseShardTimingHistory('{"a": [1.5, 3.5], "b": 0}'), { a: [1.5, 3.5], b: [0] });
  assert.deepEqual(parseShardTimings('{"a": [1.5, 3.5], "b": [1, 2, 8]}'), { a: 2.5, b: 2 });
  for (const bad of ["[]", "null", '{"a": "1"}', '{"a": -1}', '{"a": null}', '{"a": []}', '{"a": [1, -1]}', "{"]) {
    assert.throws(() => parseShardTimings(bad), bad === "{" ? SyntaxError : SHARD_TIMINGS_ERROR);
  }
  assert.deepEqual(readShardTimings("no-such-profile"), {});
});

test("sharding uses the selected list and rejects invalid or empty slices", () => {
  assert.deepEqual(selectTestShard(["a", "b", "c"], 1, 2), ["b"]);
  assert.throws(() => selectTestShard(["a"], 1, 2), ZERO_FILES_ERROR);
  const invalidShards: [number, number][] = [
    [-1, 2],
    [2, 2],
    [0, 0],
    [0.5, 2],
    [0, 2.5],
  ];
  for (const [index, count] of invalidShards) {
    assert.throws(() => selectTestShard(["a"], index, count), INVALID_SHARD_ERROR);
  }
});

test("test children do not inherit outer shard controls", () => {
  const outer = {
    PDPP_TEST_PROFILE: "memory-default",
    PDPP_TEST_SHARD_COUNT: "5",
    PDPP_TEST_SHARD_INDEX: "2",
    PDPP_TEST_SHARD_POSTGRES_FILES_ONLY: "1",
    PDPP_TEST_SHARD_RECEIPT: "/scratch/shard.json",
  };
  assert.deepEqual(withoutShardEnvironment(outer), { PDPP_TEST_PROFILE: "memory-default" });
  assert.equal(outer.PDPP_TEST_SHARD_INDEX, "2", "the parent environment is unchanged");
});
