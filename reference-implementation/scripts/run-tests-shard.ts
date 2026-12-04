// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareStrings } from "./test-accounting/inventory.ts";
import type { ProcessEnvLike } from "./test-env.ts";

/** Seconds a test file took on a recorded CI run, keyed by its path in the runner's file list. */
export type ShardTimings = Readonly<Record<string, number>>;

/** Recent per-file observations stored in the shard timings file. */
export type ShardTimingHistory = Readonly<Record<string, readonly number[]>>;

// A file's weight never reaches zero, so a shard that holds a file always
// outweighs an empty one and no shard is left empty while files remain.
const MIN_WEIGHT_SECONDS = 0.001;

/** Median of the values; 1 for none, the weight of an untimed file when nothing is timed. */
export function medianOf(values: readonly number[]): number {
  if (values.length === 0) {
    return 1;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/**
 * Slice the runner's already selected file list into `count` shards and return
 * shard `index`. Files go longest first to the shard with the least total so
 * far (LPT bin packing: the longest shard is within 4/3 of the best possible),
 * so a shard finishes near when the others do instead of when its unluckiest
 * file lands in it. Weights come from `timings`; a file it lacks weighs the
 * median of the recorded files, and with no timings every file weighs the same.
 * The result is a pure function of (files, count, timings): every shard and the
 * aggregate check recompute the same partition. Ties break on the path, then
 * the lower shard index. The shard's own list keeps longest-first order, which
 * is also the best order for the worker pool to start them in.
 */
export function selectTestShard(
  files: readonly string[],
  index: number,
  count: number,
  timings: ShardTimings = {}
): string[] {
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(index) || index < 0 || index >= count) {
    throw new Error("invalid test shard index or count");
  }
  const fallback = medianOf(Object.values(timings));
  const weighted = files.map((file) => ({
    file,
    weight: Math.max(Object.hasOwn(timings, file) ? (timings[file] as number) : fallback, MIN_WEIGHT_SECONDS),
  }));
  weighted.sort((a, b) => b.weight - a.weight || compareStrings(a.file, b.file));
  const totals = new Array<number>(count).fill(0);
  const selected: string[] = [];
  for (const { file, weight } of weighted) {
    let lightest = 0;
    for (let shard = 1; shard < count; shard += 1) {
      if ((totals[shard] as number) < (totals[lightest] as number)) {
        lightest = shard;
      }
    }
    totals[lightest] = (totals[lightest] as number) + weight;
    if (lightest === index) {
      selected.push(file);
    }
  }
  if (selected.length === 0) {
    throw new Error(`test shard ${index}/${count} selected zero files`);
  }
  return selected;
}

function parseShardTimingData(text: string): { history: ShardTimingHistory; timings: ShardTimings } {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("shard timings must be a JSON object of file path to seconds or observations");
  }
  const history: Record<string, readonly number[]> = {};
  const timings: Record<string, number> = {};
  for (const [file, value] of Object.entries(parsed)) {
    const observations = Array.isArray(value) ? value : [value];
    if (
      observations.length === 0 ||
      !observations.every((seconds) => typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0)
    ) {
      throw new Error(`shard timings: ${file} must be a non-negative number or a non-empty list of seconds`);
    }
    history[file] = observations as number[];
    timings[file] = Array.isArray(value) ? Math.round(medianOf(observations as number[]) * 10) / 10 : (value as number);
  }
  return { history, timings };
}

/** Read a timings file's recent observations, accepting the previous numeric format. */
export function parseShardTimingHistory(text: string): ShardTimingHistory {
  return parseShardTimingData(text).history;
}

/** Read a timings file as the per-file median of its observations. */
export function parseShardTimings(text: string): ShardTimings {
  return parseShardTimingData(text).timings;
}

/** Where the recorded timings for a storage profile live. */
export function shardTimingsPath(profile: string): string {
  return join(dirname(fileURLToPath(import.meta.url)), "shard-timings", `${profile}.json`);
}

/**
 * Timings recorded for `profile`. A profile with no file splits evenly by file
 * count; an unreadable or malformed file throws, because a shard that split on
 * different weights than its siblings would drop or repeat files.
 */
export function readShardTimings(profile: string): ShardTimings {
  let text: string;
  try {
    text = readFileSync(shardTimingsPath(profile), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  return parseShardTimings(text);
}

/** A test file may start a nested runner; it must select its own files. */
export function withoutShardEnvironment(env: ProcessEnvLike): ProcessEnvLike {
  const {
    PDPP_TEST_SHARD_COUNT: _shardCount,
    PDPP_TEST_SHARD_INDEX: _shardIndex,
    PDPP_TEST_SHARD_RECEIPT: _shardReceipt,
    ...childEnv
  } = env;
  return childEnv;
}
