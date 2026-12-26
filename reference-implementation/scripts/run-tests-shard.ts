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

export interface ShardSetup {
  /** Non-test job time in seconds, indexed by shard. */
  secondsByShard: readonly number[];
  /** Files that must stay on the shard that performs the setup. */
  requiredShardByFile: Readonly<Record<string, number>>;
}

const SHARD_PLANNING_WORKERS = 4;
// Console setup: mean of two PR #1121 observations; PostgreSQL shard 0 includes its 19s artifact upload.
// Shard 0 also runs steps outside the runner: memory-default 57s of staged-upload and
// run-recovery tests plus 9s of MCP client contract (measured on PR #1187); postgres 79s of
// PR89 receipt verification plus 1s of upload (measured on PR #1180). Shard 4 also runs the
// private-network tests: 56s in memory-default, 127s in postgres (measured in December 2026).
const PROFILE_SHARD_SETUP: Readonly<
  Record<string, { count: number; secondsByShard: readonly number[]; requiredShardByFile: Record<string, number> }>
> = {
  "memory-default": {
    count: 6,
    secondsByShard: [72 + 66, 0, 0, 67, 56, 0],
    requiredShardByFile: {
      "test/dashboard-proxy-redirect.test.ts": 0,
      "test/composed-origin.test.ts": 3,
    },
  },
  postgres: {
    count: 7,
    secondsByShard: [102 + 80, 0, 0, 0, 74 + 127, 0, 0],
    requiredShardByFile: {
      "test/composed-origin.test.ts": 0,
      "test/dashboard-proxy-redirect.test.ts": 4,
    },
  },
};

/** The reference CI runner resolves four file workers; overhead seconds use the same work units as test time. */
export function shardSetupForProfile(profile: string, count: number): ShardSetup {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error("invalid test shard count");
  }
  const profileSetup = PROFILE_SHARD_SETUP[profile];
  if (!profileSetup) {
    return { secondsByShard: new Array<number>(count).fill(0), requiredShardByFile: {} };
  }
  if (profileSetup.count !== count) {
    throw new Error("unexpected shard count for profile " + profile);
  }
  if (profileSetup.secondsByShard.length !== count) {
    throw new Error("unexpected setup costs for profile " + profile);
  }
  return {
    secondsByShard: [...profileSetup.secondsByShard],
    requiredShardByFile: profileSetup.requiredShardByFile,
  };
}

// A file's weight never reaches zero, so a shard that holds a file always
// outweighs an empty one and no shard is left empty while files remain.
const MIN_WEIGHT_SECONDS = 0.001;

function shardPolicyFile(file: string): string {
  const repositoryPrefix = "reference-implementation/";
  return file.startsWith(repositoryPrefix) ? file.slice(repositoryPrefix.length) : file;
}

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
 * Fixed per-shard job time is included in the load, and files that need the
 * console build stay on a build shard. The result is a pure function of its inputs, so every
 * shard and the aggregate check recompute the same partition. Ties break on
 * the path, then the lower shard index. The shard's list keeps longest-first
 * order, which is also the best order for the worker pool to start them in.
 */
export function selectTestShard(
  files: readonly string[],
  index: number,
  count: number,
  timings: ShardTimings = {},
  setup: ShardSetup = { secondsByShard: [], requiredShardByFile: {} }
): string[] {
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(index) || index < 0 || index >= count) {
    throw new Error("invalid test shard index or count");
  }
  if (setup.secondsByShard.length !== 0 && setup.secondsByShard.length !== count) {
    throw new Error("shard setup count does not match shard count");
  }
  const fallback = medianOf(Object.values(timings));
  const weighted = files.map((file) => ({
    file,
    weight: Math.max(Object.hasOwn(timings, file) ? (timings[file] as number) : fallback, MIN_WEIGHT_SECONDS),
  }));
  weighted.sort((a, b) => b.weight - a.weight || compareStrings(a.file, b.file));
  const totals = Array.from({ length: count }, (_, shard) => (setup.secondsByShard[shard] ?? 0) * SHARD_PLANNING_WORKERS);
  const selected: string[] = [];
  for (const { file, weight } of weighted) {
    const requiredShard = setup.requiredShardByFile[shardPolicyFile(file)];
    let target = requiredShard ?? 0;
    if (requiredShard === undefined) {
      for (let shard = 1; shard < count; shard += 1) {
        if ((totals[shard] as number) < (totals[target] as number)) {
          target = shard;
        }
      }
    }
    if (!Number.isSafeInteger(target) || target < 0 || target >= count) {
      throw new Error("pinned test file has invalid shard: " + file);
    }
    totals[target] = (totals[target] as number) + weight;
    if (target === index) {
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
  const childEnv = { ...env };
  delete childEnv.PDPP_TEST_SHARD_COUNT;
  delete childEnv.PDPP_TEST_SHARD_INDEX;
  delete childEnv.PDPP_TEST_SHARD_POSTGRES_FILES_ONLY;
  delete childEnv.PDPP_TEST_SHARD_RECEIPT;
  return childEnv;
}
