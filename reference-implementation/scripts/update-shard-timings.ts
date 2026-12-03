// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Refresh scripts/shard-timings/<profile>.json from the shard jobs of CI runs.
//
//   node scripts/update-shard-timings.ts RUN_ID [RUN_ID ...] [--repo OWNER/NAME]
//
// Pass the run of each lane to refresh (the PostgreSQL lane and the default
// lane are separate workflow runs). Each run's shard jobs must all have passed.
// The runner prints one `PDPP_TEST_FILE_TIMING` line per file; the files'
// seconds replace the profile's recorded timings, and the next run splits on
// them (scripts/run-tests-shard.ts). Needs an authenticated `gh`.

import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { medianOf, selectTestShard, shardTimingsPath, type ShardTimings } from "./run-tests-shard.ts";
import { compareStrings } from "./test-accounting/inventory.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_REPO = "PDP-Connect/data-connect";
const TIMING_LINE = /PDPP_TEST_FILE_TIMING (\{.*\})\s*$/;
const HEADER_LINE = /(?:^|Z )==> (\S+)\s*$/;
const WORKERS_LINE = /PDPP_TEST_FILE_WORKERS (\{.*\})\s*$/;

export interface ShardJobTimings {
  /** Seconds per file, for the files that have both a header and a timing line. */
  seconds: Map<string, number>;
  /** Worker count the runner logged for the job. */
  workers: number | undefined;
}

/**
 * Read one shard job's log. A test file may itself start a runner whose lines
 * land in the outer file's output, so only a file that also has a `==>` header
 * counts, and when a file has several timing lines the last wins: the outer
 * runner prints its line after the file's whole output.
 */
export function parseShardJobLog(log: string): ShardJobTimings {
  const headers = new Set<string>();
  const milliseconds = new Map<string, number>();
  let workers: number | undefined;
  for (const line of log.split("\n")) {
    const timing = TIMING_LINE.exec(line);
    if (timing) {
      const parsed: unknown = JSON.parse(timing[1] as string);
      const { file, ms } = (parsed ?? {}) as { file?: unknown; ms?: unknown };
      if (typeof file === "string" && typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
        milliseconds.set(file, ms);
      }
      continue;
    }
    const header = HEADER_LINE.exec(line);
    if (header) {
      headers.add(header[1] as string);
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

/** Median of a file's seconds over the runs given; one run gives its own value. */
export function mergeRunTimings(runs: readonly ReadonlyMap<string, number>[]): ShardTimings {
  const byFile = new Map<string, number[]>();
  for (const run of runs) {
    for (const [file, seconds] of run) {
      byFile.set(file, [...(byFile.get(file) ?? []), seconds]);
    }
  }
  const merged: Record<string, number> = {};
  for (const [file, values] of byFile) {
    merged[file] = Math.round(medianOf(values) * 10) / 10;
  }
  return merged;
}

/** The file's text: keys in code-point order and one entry per line, so a refresh diffs cleanly. */
export function formatShardTimings(timings: ShardTimings): string {
  const sorted = Object.fromEntries(Object.entries(timings).sort(([a], [b]) => compareStrings(a, b)));
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/**
 * Seconds each shard needs on `workers` workers: its files' total over the
 * workers, but never less than its longest file.
 */
export function predictShardSeconds(timings: ShardTimings, count: number, workers: number): number[] {
  const files = Object.keys(timings);
  return Array.from({ length: count }, (_, index) => {
    const seconds = selectTestShard(files, index, count, timings).map((file) => timings[file] as number);
    return Math.max(Math.max(...seconds), seconds.reduce((sum, value) => sum + value, 0) / workers);
  });
}

async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, { maxBuffer: 256 * 1024 * 1024 });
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
      index: Number(/shard (\d+)$/.exec(name)?.[1]),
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

async function main(argv: string[]): Promise<void> {
  const runIds: string[] = [];
  let repo = DEFAULT_REPO;
  for (let position = 0; position < argv.length; position++) {
    const argument = argv[position] as string;
    if (argument === "--repo") {
      repo = argv[++position] ?? "";
    } else if (/^\d+$/.test(argument)) {
      runIds.push(argument);
    } else {
      throw new Error("usage: update-shard-timings.ts RUN_ID [RUN_ID ...] [--repo OWNER/NAME]");
    }
  }
  if (runIds.length === 0 || !repo) {
    throw new Error("usage: update-shard-timings.ts RUN_ID [RUN_ID ...] [--repo OWNER/NAME]");
  }

  const runsByProfile = new Map<ShardJob["profile"], { runs: Map<string, number>[]; shards: number; workers: number }>();
  for (const runId of runIds) {
    const jobs = await shardJobs(repo, runId);
    const profile = (jobs[0] as ShardJob).profile;
    const merged = new Map<string, number>();
    let workers = 0;
    for (const job of jobs) {
      const log = await gh(["api", `repos/${repo}/actions/jobs/${job.id}/logs`]);
      const parsed = parseShardJobLog(log);
      if (parsed.seconds.size === 0) {
        throw new Error(`run ${runId} shard ${job.index}: no PDPP_TEST_FILE_TIMING lines; the run predates the timing line`);
      }
      for (const [file, seconds] of parsed.seconds) {
        merged.set(file, seconds);
      }
      workers = parsed.workers ?? workers;
    }
    const entry = runsByProfile.get(profile) ?? { runs: [], shards: jobs.length, workers };
    entry.runs.push(merged);
    runsByProfile.set(profile, entry);
  }

  for (const [profile, { runs, shards, workers }] of runsByProfile) {
    const timings = mergeRunTimings(runs);
    await writeFile(shardTimingsPath(profile), formatShardTimings(timings));
    const predicted = predictShardSeconds(timings, shards, Math.max(1, workers));
    const total = Object.values(timings).reduce((sum, seconds) => sum + seconds, 0);
    process.stdout.write(
      `${profile}: ${Object.keys(timings).length} files, ${Math.round(total)} s total; predicted shard seconds on ${workers} workers: ${predicted.map((seconds) => Math.round(seconds)).join(" ")}\n`
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
