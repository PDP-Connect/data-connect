// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Refresh scripts/shard-timings/<profile>.json from the shard jobs of CI runs.
//
//   node scripts/update-shard-timings.ts RUN_ID [RUN_ID ...] [--repo OWNER/NAME]
//
// Pass the runs of each lane to refresh (the PostgreSQL lane and the default
// lane are separate workflow runs). Each run's shard jobs must all have passed.
// The runner prints one `PDPP_TEST_FILE_TIMING` line per file. Recent seconds
// are kept per file and the runner splits on their median. Runs from before the
// timing line are skipped. Needs an authenticated `gh`.

import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { stripAnsiCsi } from "./report-test-step-buckets.ts";
import { discoverSelectedTestFiles, PRIVATE_NETWORK_TEST_FILES } from "./run-tests-discovery.ts";
import { postgresLaneFiles } from "./run-tests-postgres-lane.ts";
import {
  medianOf,
  parseShardTimingHistory,
  shardSetupForProfile,
  type ShardSetup,
  type ShardTimingHistory,
  type ShardTimings,
  selectTestShard,
  shardTimingsPath,
} from "./run-tests-shard.ts";
import { compareStrings } from "./test-accounting/inventory.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_REPO = "PDP-Connect/data-connect";
const REFERENCE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TEST_DIRECTORY = join(REFERENCE_ROOT, "test");
const TIMING_HISTORY_LIMIT = 5;
const TIMING_LINE = /PDPP_TEST_FILE_TIMING (\{.*\})\s*$/;
const HEADER_LINE = /(?:^|Z )==> (\S+)\s*$/;
const WORKERS_LINE = /PDPP_TEST_FILE_WORKERS (\{.*\})\s*$/;
const SHARD_NAME = /shard (\d+)$/;
const RUN_ID = /^\d+$/;

export interface ShardJobTimings {
  /** Seconds per file, for the files that have both a header and a timing line. */
  seconds: Map<string, number>;
  /** Worker count the runner logged for the job. */
  workers: number | undefined;
}

function parseTimingEntry(payload: string): { file: string; milliseconds: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    throw new Error("PDPP_TEST_FILE_TIMING entry is not valid JSON", { cause: error });
  }
  const { file, ms } = (parsed ?? {}) as { file?: unknown; ms?: unknown };
  if (typeof file !== "string") {
    throw new Error("PDPP_TEST_FILE_TIMING entry must name a file");
  }
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw new Error(`PDPP_TEST_FILE_TIMING for ${JSON.stringify(file)} has an invalid duration in milliseconds`);
  }
  return { file, milliseconds: ms };
}

/**
 * Read one shard job's log. A test file may itself start a runner whose lines
 * land in the outer file's output, so only a file that also has a `==>` header
 * counts, and when a file has several timing lines the last wins: the outer
 * runner prints its line after the file's whole output. A file with more than
 * one `==>` header ran more than once in this shard, which a timing run must
 * not hide, so it fails.
 */
export function parseShardJobLog(log: string): ShardJobTimings {
  const headers = new Set<string>();
  const milliseconds = new Map<string, number>();
  let workers: number | undefined;
  for (const line of stripAnsiCsi(log).split("\n")) {
    const timing = TIMING_LINE.exec(line);
    if (timing) {
      const { file, milliseconds: ms } = parseTimingEntry(timing[1] as string);
      milliseconds.set(file, ms);
      continue;
    }
    const header = HEADER_LINE.exec(line);
    if (header) {
      const file = header[1] as string;
      if (headers.has(file)) {
        throw new Error(`shard log runs test file ${JSON.stringify(file)} more than once`);
      }
      headers.add(file);
      continue;
    }
    const workerLine = WORKERS_LINE.exec(line);
    if (workerLine && workers === undefined) {
      const parsed = JSON.parse(workerLine[1] as string) as { workers?: unknown };
      workers = typeof parsed.workers === "number" ? parsed.workers : undefined;
    }
  }
  const seconds = new Map<string, number>();
  for (const [file, ms] of milliseconds) {
    if (headers.has(file)) {
      seconds.set(file, ms / 1000);
    }
  }
  return { seconds, workers };
}

/**
 * One shard job also runs the private-network files, in a step of its own. They are in no shard's plan
 * (discovery leaves them out), so their times do not belong in the timings file.
 */
export function shardPlanTimings(seconds: ReadonlyMap<string, number>): Map<string, number> {
  return new Map([...seconds].filter(([file]) => !PRIVATE_NETWORK_TEST_FILES.includes(file)));
}

/** A successful run must time every discovered file once, with a valid duration. */
export function validateRunFileTimings(
  expectedFiles: readonly string[],
  shardTimings: readonly ReadonlyMap<string, number>[],
  runId: string
): Map<string, number> {
  const expected = new Set(expectedFiles);
  if (expected.size !== expectedFiles.length) {
    throw new Error(`run ${runId}: discovered test-file list contains duplicate paths`);
  }

  const timings = new Map<string, number>();
  for (const shard of shardTimings) {
    for (const [file, seconds] of shard) {
      if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
        throw new Error(
          `run ${runId}: invalid duration for test file ${JSON.stringify(file)}; expected finite non-negative seconds`
        );
      }
      if (!expected.has(file)) {
        throw new Error(`run ${runId}: unexpected timing for test file ${JSON.stringify(file)}`);
      }
      if (timings.has(file)) {
        throw new Error(`run ${runId}: duplicate timing for test file ${JSON.stringify(file)}`);
      }
      timings.set(file, seconds);
    }
  }

  const missing = expectedFiles.filter((file) => !timings.has(file));
  if (missing.length > 0) {
    throw new Error(`run ${runId}: missing timings for ${missing.length} test file(s): ${missing.join(", ")}`);
  }
  return timings;
}

/**
 * The files a run's shards had to time. A PostgreSQL run on a change leaves out the files whose run would only repeat
 * their run in the default lane; if any of those was timed, the run was a complete one.
 */
export function expectedRunFiles(
  allFiles: readonly string[],
  laneFiles: readonly string[],
  shardTimings: readonly ReadonlyMap<string, number>[]
): readonly string[] {
  const lane = new Set(laneFiles);
  const complete = allFiles.some((file) => !lane.has(file) && shardTimings.some((shard) => shard.has(file)));
  return complete ? allFiles : laneFiles;
}

/** Keep the last five measurements for each file. A file no run timed keeps its history if it is in `stillThere`. */
export function mergeRunTimings(
  runs: readonly ReadonlyMap<string, number>[],
  previous: ShardTimingHistory = {},
  stillThere: readonly string[] = []
): ShardTimingHistory {
  const byFile = new Map<string, number[]>();
  for (const run of runs) {
    for (const [file, seconds] of run) {
      byFile.set(file, [...(byFile.get(file) ?? []), seconds]);
    }
  }
  if (byFile.size === 0) {
    return previous;
  }

  const merged: Record<string, readonly number[]> = {};
  for (const file of stillThere) {
    if (previous[file]) merged[file] = previous[file];
  }
  for (const [file, values] of byFile) {
    merged[file] = [...(previous[file] ?? []), ...values]
      .map((seconds) => Math.round(seconds * 10) / 10)
      .slice(-TIMING_HISTORY_LIMIT);
  }
  return merged;
}

/** The file's text: keys in code-point order, with each file's recent observations. */
export function formatShardTimings(history: ShardTimingHistory): string {
  const entries = Object.entries(history).sort(([a], [b]) => compareStrings(a, b));
  if (entries.length === 0) {
    return "{}\n";
  }
  return `{
${entries.map(([file, observations]) => `  ${JSON.stringify(file)}: ${JSON.stringify(observations)}`).join(",\n")}
}\n`;
}

async function readExistingHistory(profile: string): Promise<ShardTimingHistory> {
  try {
    return parseShardTimingHistory(await readFile(shardTimingsPath(profile), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

/**
 * Predicted wall seconds per shard: max(longest file, total file time / workers),
 * plus that shard's fixed non-test job time.
 */
export function predictShardSeconds(
  timings: ShardTimings,
  count: number,
  workers: number,
  setup: ShardSetup = { secondsByShard: [], requiredShardByFile: {} }
): number[] {
  const files = Object.keys(timings);
  return Array.from({ length: count }, (_, index) => {
    const seconds = selectTestShard(files, index, count, timings, setup).map((file) => timings[file] as number);
    return Math.max(Math.max(...seconds), seconds.reduce((sum, value) => sum + value, 0) / workers) +
      (setup.secondsByShard[index] ?? 0);
  });
}

async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("gh", [...args, "--allow-escape-sequences"], { maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

interface ShardJob {
  id: number;
  index: number;
  profile: "memory-default" | "postgres";
}

async function shardJobs(repo: string, runId: string): Promise<ShardJob[]> {
  const listing = await gh([
    "api",
    "--paginate",
    `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`,
    "--jq",
    '.jobs[] | select(.name | test("shard [0-9]+$")) | [.id, .name, .conclusion] | @tsv',
  ]);
  const jobs: ShardJob[] = [];
  for (const line of listing.split("\n").filter(Boolean)) {
    const [id, name, conclusion] = line.split("\t") as [string, string, string];
    if (conclusion !== "success") {
      throw new Error(`run ${runId}: "${name}" concluded ${conclusion}; refresh from a run whose shards all passed`);
    }
    jobs.push({
      id: Number(id),
      index: Number(SHARD_NAME.exec(name)?.[1]),
      profile: name.includes("(postgres)") ? "postgres" : "memory-default",
    });
  }
  const profiles = new Set(jobs.map((job) => job.profile));
  if (jobs.length === 0 || profiles.size !== 1) {
    throw new Error(`run ${runId}: expected the shard jobs of exactly one lane, found ${jobs.length} jobs`);
  }
  const indexes = jobs.map((job) => job.index).sort((a, b) => a - b);
  if (!indexes.every((index, position) => index === position)) {
    throw new Error(`run ${runId}: shard jobs ${indexes.join(",")} are not 0..${indexes.length - 1}`);
  }
  return jobs;
}

function parseArguments(argv: string[]): { runIds: string[]; repo: string } {
  const runIds: string[] = [];
  let repo = DEFAULT_REPO;
  for (let position = 0; position < argv.length; position += 1) {
    const argument = argv[position] as string;
    if (argument === "--repo") {
      position += 1;
      repo = argv[position] ?? "";
    } else if (RUN_ID.test(argument)) {
      runIds.push(argument);
    } else {
      throw new Error("usage: update-shard-timings.ts RUN_ID [RUN_ID ...] [--repo OWNER/NAME]");
    }
  }
  if (runIds.length === 0 || !repo) {
    throw new Error("usage: update-shard-timings.ts RUN_ID [RUN_ID ...] [--repo OWNER/NAME]");
  }
  return { repo, runIds };
}

interface ProfileTimingRuns {
  runs: Map<string, number>[];
  shards: number;
  workers: number;
}

interface RunTimingObservation {
  profile: ShardJob["profile"];
  shards: number;
  timings: Map<string, number>;
  workers: number;
}

async function readRunTimings(
  repo: string,
  runId: string,
  expectedFiles: readonly string[]
): Promise<RunTimingObservation | undefined> {
  const jobs = await shardJobs(repo, runId);
  const firstJob = jobs[0] as ShardJob;
  const { profile } = firstJob;
  const shardTimings: Map<string, number>[] = [];
  const shardsWithoutTimings: number[] = [];
  let workers = 0;
  const observedJobs = await Promise.all(
    jobs.map(async (job) => ({
      job,
      parsed: parseShardJobLog(await gh(["api", `repos/${repo}/actions/jobs/${job.id}/logs`])),
    }))
  );
  for (const { job, parsed } of observedJobs) {
    if (parsed.seconds.size === 0) {
      shardsWithoutTimings.push(job.index);
      continue;
    }
    shardTimings.push(shardPlanTimings(parsed.seconds));
    workers = parsed.workers ?? workers;
  }
  if (shardsWithoutTimings.length === jobs.length) {
    process.stderr.write(`run ${runId}: no per-file timing lines; skipping this pre-instrumentation run\n`);
    return undefined;
  }
  if (shardsWithoutTimings.length > 0) {
    throw new Error(`run ${runId}: shards ${shardsWithoutTimings.join(",")} have no PDPP_TEST_FILE_TIMING lines`);
  }
  const laneFiles = profile === "postgres" ? postgresLaneFiles(REFERENCE_ROOT, expectedFiles) : expectedFiles;
  const timings = validateRunFileTimings(expectedRunFiles(expectedFiles, laneFiles, shardTimings), shardTimings, runId);
  return { profile, shards: jobs.length, timings, workers };
}

async function writeProfileTimings(
  profile: string,
  runs: ProfileTimingRuns,
  expectedFiles: readonly string[]
): Promise<void> {
  const history = mergeRunTimings(runs.runs, await readExistingHistory(profile), expectedFiles);
  const timings = Object.fromEntries(
    Object.entries(history).map(([file, observations]) => [file, Math.round(medianOf(observations) * 10) / 10])
  );
  if (Object.keys(timings).length === 0) {
    throw new Error(`${profile}: no timing history is available to write`);
  }
  await writeFile(shardTimingsPath(profile), formatShardTimings(history));
  const setup = shardSetupForProfile(profile, runs.shards);
  const predicted = predictShardSeconds(timings, runs.shards, Math.max(1, runs.workers), setup);
  const total = Object.values(timings).reduce((sum, seconds) => sum + seconds, 0);
  process.stdout.write(
    `${profile}: ${Object.keys(timings).length} files, ${Math.round(total)} s total; predicted shard seconds on ${runs.workers} workers: ${predicted.map((seconds) => Math.round(seconds)).join(" ")}\n`
  );
}

async function main(argv: string[]): Promise<void> {
  const { runIds, repo } = parseArguments(argv);
  const expectedFiles = await discoverSelectedTestFiles(REFERENCE_ROOT, TEST_DIRECTORY, undefined);
  const runsByProfile = new Map<ShardJob["profile"], ProfileTimingRuns>();
  const observations = await Promise.all(runIds.map((runId) => readRunTimings(repo, runId, expectedFiles)));
  for (const observation of observations) {
    if (!observation) {
      continue;
    }
    const entry = runsByProfile.get(observation.profile) ?? {
      runs: [],
      shards: observation.shards,
      workers: observation.workers,
    };
    entry.runs.push(observation.timings);
    entry.workers = observation.workers;
    runsByProfile.set(observation.profile, entry);
  }
  await Promise.all([...runsByProfile].map(([profile, runs]) => writeProfileTimings(profile, runs, expectedFiles)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
