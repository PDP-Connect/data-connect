// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Print runner-time buckets from completed reference-implementation CI shard logs.
// Usage: node --import tsx scripts/report-test-step-buckets.ts RUN_ID [RUN_ID ...]
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO = "PDP-Connect/data-connect";
const BUCKETS = ["fixed", "provision-cold", "provision-clone", "drop", "server", "temp-db", "remainder"] as const;
type Bucket = (typeof BUCKETS)[number];
type Totals = { counts: Record<Bucket, number>; ms: Record<Bucket, number>; files: Record<Bucket, Map<string, number>> };

function totals(): Totals {
  return { counts: Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0])) as Record<Bucket, number>, ms: Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0])) as Record<Bucket, number>, files: Object.fromEntries(BUCKETS.map((bucket) => [bucket, new Map()])) as Record<Bucket, Map<string, number>> };
}

async function gh(args: string[]): Promise<string> {
  return (await execFileAsync("gh", ["api", "--allow-escape-sequences", ...args], { maxBuffer: 256 * 1024 * 1024 })).stdout;
}

function add(target: Totals, bucket: Bucket, file: string, ms: number, count = 1): void {
  target.counts[bucket] += count;
  target.ms[bucket] += ms;
  target.files[bucket].set(file, (target.files[bucket].get(file) ?? 0) + ms);
}

function validMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseShard(log: string, lane: string, laneTotals: Totals, allTotals: Totals): void {
  const cleanLog = log.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
  const runIdMatch = /PDPP_TEST_FILE_WORKERS \{[^\n]*"runId":"([a-f0-9]+)"/.exec(cleanLog);
  if (!runIdMatch) throw new Error(`${lane}: no timing run id in shard log`);
  const runId = runIdMatch[1];
  const fileTotal = new Map<string, number>();
  const perFileBuckets = new Map<string, number>();
  const lines = cleanLog.split(/\r?\n/);
  for (const line of lines) {
    const fileTiming = /PDPP_TEST_FILE_TIMING (\{.*\})$/.exec(line);
    if (fileTiming) {
      const data = JSON.parse(fileTiming[1] as string) as { file?: unknown; ms?: unknown; runId?: unknown };
      if (data.runId === runId && typeof data.file === "string" && validMs(data.ms) !== undefined) {
        fileTotal.set(data.file, data.ms as number);
      }
      continue;
    }
    const match = /PDPP_TEST_(CHILD_TIMING|DB_PROVISION|DB_DROP|SERVER_BOOT|TEMP_DB) (\{.*\})$/.exec(line);
    if (!match) continue;
    const event = match[1] as string;
    const data = JSON.parse(match[2] as string) as Record<string, unknown>;
    if (data.runId !== runId) continue;
    const file = typeof data.file === "string" ? data.file : "unknown";
    const ms = validMs(event === "CHILD_TIMING" ? data.firstTestEventMs : data.ms);
    if (event === "CHILD_TIMING") {
      const childMs = validMs(data.totalMs);
      if (childMs !== undefined) {
        if (ms !== undefined) {
          add(laneTotals, "fixed", file, ms); add(allTotals, "fixed", file, ms);
          perFileBuckets.set(file, (perFileBuckets.get(file) ?? 0) + ms);
        }
      }
      continue;
    }
    if (ms === undefined) continue;
    const bucket: Bucket | undefined = event === "DB_PROVISION"
      ? data.path === "template-clone" ? "provision-clone" : "provision-cold"
      : event === "DB_DROP" ? "drop" : event === "SERVER_BOOT" ? "server" : "temp-db";
    add(laneTotals, bucket, file, ms); add(allTotals, bucket, file, ms);
    perFileBuckets.set(file, (perFileBuckets.get(file) ?? 0) + ms);
  }
  for (const [file, fileMs] of fileTotal) {
    const remainder = Math.max(0, fileMs - (perFileBuckets.get(file) ?? 0));
    add(laneTotals, "remainder", file, remainder); add(allTotals, "remainder", file, remainder);
  }
  process.stderr.write(`${lane}: ${fileTotal.size} file timing records\n`);
}

async function main(runIds: string[]): Promise<void> {
  if (runIds.length === 0 || runIds.some((id) => !/^\d+$/.test(id))) throw new Error("usage: report-test-step-buckets.ts RUN_ID [RUN_ID ...]");
  const all = totals();
  const lanes = new Map<string, Totals>();
  for (const runId of runIds) {
    const listing = await gh([`repos/${REPO}/actions/runs/${runId}/jobs?per_page=100`]);
    const jobs = (JSON.parse(listing) as { jobs: { id: number; name: string; conclusion: string | null }[] }).jobs
      .filter((job) => /shard \d+$/.test(job.name));
    if (jobs.length === 0 || jobs.some((job) => job.conclusion !== "success")) throw new Error(`run ${runId}: missing or unsuccessful shard jobs`);
    const byLane = new Map<string, typeof jobs>();
    for (const job of jobs) {
      const lane = job.name.includes("postgres") ? "postgres" : "memory-default";
      byLane.set(lane, [...(byLane.get(lane) ?? []), job]);
    }
    for (const [lane, laneJobs] of byLane) {
      const laneTotal = lanes.get(lane) ?? totals(); lanes.set(lane, laneTotal);
      for (const job of laneJobs) parseShard(await gh([`repos/${REPO}/actions/jobs/${job.id}/logs`]), lane, laneTotal, all);
    }
  }
  for (const [lane, result] of [...lanes, ["summed", all] as const]) {
    process.stdout.write(`\n${lane}\n| Bucket | Count | Runner seconds |\n|---|---:|---:|\n`);
    for (const bucket of BUCKETS) process.stdout.write(`| ${bucket} | ${result.counts[bucket]} | ${(result.ms[bucket] / 1000).toFixed(1)} |\n`);
    for (const bucket of BUCKETS) {
      process.stdout.write(`\nTop 30 ${bucket} files\n`);
      const top = [...result.files[bucket]].sort((a, b) => b[1] - a[1]).slice(0, 30);
      for (const [file, ms] of top) process.stdout.write(`${(ms / 1000).toFixed(2)}\t${file}\n`);
    }
  }
}

await main(process.argv.slice(2));
