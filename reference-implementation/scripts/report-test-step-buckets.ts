// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Print runner-time buckets from completed reference-implementation CI shard logs.
// Usage: node --import tsx scripts/report-test-step-buckets.ts RUN_ID [RUN_ID ...]
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO = "PDP-Connect/data-connect";
const BUCKETS = ["fixed", "provision-cold", "provision-clone", "drop", "server-fast", "server-full", "remainder"] as const;
type Bucket = (typeof BUCKETS)[number];
type Totals = {
  counts: Record<Bucket, number>;
  ms: Record<Bucket, number>;
  files: Record<Bucket, Map<string, number>>;
  tempDbLifecycle: { count: number; ms: number; files: Map<string, number> };
  cpuMs: Map<string, number>;
  rssKb: Map<string, number>;
  fixedCpuMs: Map<string, number>;
  selectedFiles: number;
};

function totals(): Totals {
  return {
    counts: Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0])) as Record<Bucket, number>,
    ms: Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0])) as Record<Bucket, number>,
    files: Object.fromEntries(BUCKETS.map((bucket) => [bucket, new Map()])) as Record<Bucket, Map<string, number>>,
    tempDbLifecycle: { count: 0, ms: 0, files: new Map() },
    cpuMs: new Map(),
    rssKb: new Map(),
    fixedCpuMs: new Map(),
    selectedFiles: 0,
  };
}

function addTotals(target: Totals, source: Totals): void {
  target.tempDbLifecycle.count += source.tempDbLifecycle.count;
  target.tempDbLifecycle.ms += source.tempDbLifecycle.ms;
  for (const [file, ms] of source.tempDbLifecycle.files) {
    target.tempDbLifecycle.files.set(file, (target.tempDbLifecycle.files.get(file) ?? 0) + ms);
  }
  for (const bucket of BUCKETS) {
    target.counts[bucket] += source.counts[bucket];
    target.ms[bucket] += source.ms[bucket];
    for (const [file, ms] of source.files[bucket]) {
      target.files[bucket].set(file, (target.files[bucket].get(file) ?? 0) + ms);
    }
  }
  for (const [file, ms] of source.cpuMs) {
    target.cpuMs.set(file, (target.cpuMs.get(file) ?? 0) + ms);
  }
  for (const [file, kb] of source.rssKb) {
    target.rssKb.set(file, Math.max(target.rssKb.get(file) ?? 0, kb));
  }
  for (const [file, ms] of source.fixedCpuMs) {
    target.fixedCpuMs.set(file, (target.fixedCpuMs.get(file) ?? 0) + ms);
  }
  target.selectedFiles += source.selectedFiles;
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

export function stripAnsiCsi(log: string): string {
  return log.split("\u001b").map((chunk, index) => {
    if (index === 0) return chunk;
    const sequence = /^\[[0-?]*[ -/]*[@-~]/.exec(chunk)?.[0];
    return sequence ? chunk.slice(sequence.length) : `\u001b${chunk}`;
  }).join("");
}

export function parseShardLog(log: string, lane: string): Totals {
  const cleanLog = stripAnsiCsi(log);
  const workersLine = cleanLog.split(/\r?\n/).find((line) => line.includes("PDPP_TEST_FILE_WORKERS "));
  if (!workersLine) throw new Error(`${lane}: missing worker record`);
  let workers: Record<string, unknown>;
  try {
    workers = JSON.parse(workersLine.slice(workersLine.indexOf("PDPP_TEST_FILE_WORKERS ") + "PDPP_TEST_FILE_WORKERS ".length)) as Record<string, unknown>;
  } catch {
    throw new Error(`${lane}: invalid worker record`);
  }
  const runId = workers.runId;
  const selectedFiles = workers.selectedFiles;
  if (typeof runId !== "string" || !/^[a-f0-9]+$/.test(runId) || typeof selectedFiles !== "number" || !Number.isInteger(selectedFiles) || selectedFiles < 1) {
    throw new Error(`${lane}: worker record has invalid run id or selected file count`);
  }
  const result = totals();
  result.selectedFiles = selectedFiles;
  const fileTotal = new Map<string, number>();
  const perFileBuckets = new Map<string, number>();
  const childFiles = new Set<string>();
  const childTiming = new Map<string, { firstMs: number; totalMs: number }>();
  const lines = cleanLog.split(/\r?\n/);
  for (const line of lines) {
    const fileTiming = /PDPP_TEST_FILE_TIMING (\{.*\})$/.exec(line);
    if (fileTiming) {
      const data = JSON.parse(fileTiming[1] as string) as { file?: unknown; ms?: unknown; runId?: unknown };
      if (data.runId !== runId) continue;
      if (typeof data.file !== "string" || validMs(data.ms) === undefined) throw new Error(`${lane}: invalid file timing record`);
      if (fileTotal.has(data.file)) throw new Error(`${lane}: duplicate file timing record for ${data.file}`);
      fileTotal.set(data.file, data.ms as number);
      continue;
    }
    const rusage = /PDPP_TEST_CHILD_RUSAGE (\{.*\})$/.exec(line);
    if (rusage) {
      const data = JSON.parse(rusage[1] as string) as { file?: unknown; userMs?: unknown; systemMs?: unknown; maxRssKb?: unknown };
      if (typeof data.file !== "string" || validMs(data.userMs) === undefined || validMs(data.systemMs) === undefined || validMs(data.maxRssKb) === undefined) continue;
      const cpuMs = (data.userMs as number) + (data.systemMs as number);
      result.cpuMs.set(data.file, (result.cpuMs.get(data.file) ?? 0) + cpuMs);
      result.rssKb.set(data.file, Math.max(result.rssKb.get(data.file) ?? 0, data.maxRssKb as number));
      continue;
    }
    const match = /PDPP_TEST_(CHILD_TIMING|DB_PROVISION|DB_DROP|SERVER_BOOT|TEMP_DB) (\{.*\})$/.exec(line);
    if (!match) continue;
    const event = match[1] as string;
    const data = JSON.parse(match[2] as string) as Record<string, unknown>;
    if (data.runId !== runId) continue;
    const file = data.file;
    if (typeof file !== "string") throw new Error(`${lane}: ${event} record has no file`);
    const ms = validMs(event === "CHILD_TIMING" ? data.firstTestEventMs : data.ms);
    if (event === "CHILD_TIMING") {
      const childMs = validMs(data.totalMs);
      if (ms === undefined || childMs === undefined) throw new Error(`${lane}: invalid child timing record for ${file}`);
      if (childFiles.has(file)) throw new Error(`${lane}: duplicate child timing record for ${file}`);
      childFiles.add(file);
      if (ms <= childMs) childTiming.set(file, { firstMs: ms, totalMs: childMs });
      add(result, "fixed", file, ms);
      perFileBuckets.set(file, (perFileBuckets.get(file) ?? 0) + ms);
      continue;
    }
    if (ms === undefined) throw new Error(`${lane}: invalid ${event} duration for ${file}`);
    if (event === "TEMP_DB") {
      result.tempDbLifecycle.count += 1;
      result.tempDbLifecycle.ms += ms;
      result.tempDbLifecycle.files.set(file, (result.tempDbLifecycle.files.get(file) ?? 0) + ms);
      continue;
    }
    const bucket: Bucket | undefined = event === "DB_PROVISION"
      ? data.path === "template-clone" ? "provision-clone" : data.path === "cold-bootstrap" ? "provision-cold" : undefined
      : event === "DB_DROP" ? "drop"
      : event === "SERVER_BOOT" && typeof data.bootstrapSkipped === "boolean"
        ? data.bootstrapSkipped ? "server-fast" : "server-full"
        : undefined;
    if (!bucket) throw new Error(`${lane}: invalid database provision path for ${file}`);
    add(result, bucket, file, ms);
    perFileBuckets.set(file, (perFileBuckets.get(file) ?? 0) + ms);
  }
  if (fileTotal.size !== selectedFiles) throw new Error(`${lane}: expected ${selectedFiles} file timing records, found ${fileTotal.size}`);
  if (childFiles.size !== selectedFiles) throw new Error(`${lane}: expected ${selectedFiles} child timing records, found ${childFiles.size}`);
  for (const file of childFiles) {
    if (!fileTotal.has(file)) throw new Error(`${lane}: child timing record has no file timing record for ${file}`);
  }
  for (const [file, cpuMs] of result.cpuMs) {
    const timing = childTiming.get(file);
    if (!timing || timing.totalMs <= 0) continue;
    result.fixedCpuMs.set(file, cpuMs * Math.min(1, timing.firstMs / timing.totalMs));
  }
  for (const bucket of BUCKETS.filter((bucket) => bucket !== "fixed" && bucket !== "remainder")) {
    for (const [file, ms] of [...result.files[bucket]]) {
      if (fileTotal.has(file)) continue;
      // Restore databases are allocated for a selected test file but carry a
      // `.restore` suffix in their timing records.
      const ownerFile = file.endsWith(".restore") ? file.slice(0, -".restore".length) : undefined;
      if (!ownerFile || !fileTotal.has(ownerFile)) {
        throw new Error(`${lane}: ${bucket} record references unknown file ${file}`);
      }
      result.files[bucket].delete(file);
      result.files[bucket].set(ownerFile, (result.files[bucket].get(ownerFile) ?? 0) + ms);
      perFileBuckets.set(ownerFile, (perFileBuckets.get(ownerFile) ?? 0) + (perFileBuckets.get(file) ?? 0));
      perFileBuckets.delete(file);
    }
  }
  for (const [file, fileMs] of fileTotal) {
    const remainder = Math.max(0, fileMs - (perFileBuckets.get(file) ?? 0));
    add(result, "remainder", file, remainder);
  }
  return result;
}

export function sumLaneTotals(lanes: Totals[]): Totals {
  const result = totals();
  for (const lane of lanes) {
    addTotals(result, lane);
  }
  return result;
}

async function main(runIds: string[]): Promise<void> {
  if (runIds.length === 0 || runIds.some((id) => !/^\d+$/.test(id))) throw new Error("usage: report-test-step-buckets.ts RUN_ID [RUN_ID ...]");
  const lanes = new Map<string, Totals>();
  const unavailable = new Map<string, string>();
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
      if (unavailable.has(lane)) continue;
      const laneTotal = lanes.get(lane) ?? totals(); lanes.set(lane, laneTotal);
      for (const job of laneJobs) {
        try {
          const shard = parseShardLog(await gh([`repos/${REPO}/actions/jobs/${job.id}/logs`]), lane);
          addTotals(laneTotal, shard);
        } catch (error) {
          unavailable.set(lane, error instanceof Error ? error.message : String(error));
          break;
        }
      }
    }
  }
  for (const [lane, result] of lanes) {
    if (unavailable.has(lane)) {
      process.stdout.write(`\n${lane} unavailable: ${unavailable.get(lane)}\n`);
      continue;
    }
    process.stdout.write(`\n${lane}\n| Bucket | Count | Runner seconds |\n|---|---:|---:|\n`);
    for (const bucket of BUCKETS) process.stdout.write(`| ${bucket} | ${result.counts[bucket]} | ${(result.ms[bucket] / 1000).toFixed(1)} |\n`);
    for (const bucket of BUCKETS) {
      process.stdout.write(`\nTop 30 ${bucket} files\n`);
      const top = [...result.files[bucket]].sort((a, b) => b[1] - a[1]).slice(0, 30);
      for (const [file, ms] of top) process.stdout.write(`${(ms / 1000).toFixed(2)}\t${file}\n`);
    }
    process.stdout.write(`\nTemporary database callback lifecycle (overlaps other buckets; diagnostic only)\n| Count | Runner seconds |\n|---:|---:|\n| ${result.tempDbLifecycle.count} | ${(result.tempDbLifecycle.ms / 1000).toFixed(1)} |\n`);
    process.stdout.write(`\nTop 30 temporary database lifecycles (overlapping)\n`);
    const tempDbFiles = [...result.tempDbLifecycle.files].sort((a, b) => b[1] - a[1]).slice(0, 30);
    for (const [file, ms] of tempDbFiles) process.stdout.write(`${(ms / 1000).toFixed(2)}\t${file}\n`);
    printResourceRanks(result);
  }
  if (unavailable.size > 0) {
    process.stdout.write(`\nsummed unavailable: ${[...unavailable].map(([lane, reason]) => `${lane}: ${reason}`).join("; ")}\n`);
  } else {
    const summed = sumLaneTotals([...lanes.values()]);
    process.stdout.write(`\nsummed\n| Bucket | Count | Runner seconds |\n|---|---:|---:|\n`);
    for (const bucket of BUCKETS) process.stdout.write(`| ${bucket} | ${summed.counts[bucket]} | ${(summed.ms[bucket] / 1000).toFixed(1)} |\n`);
    for (const bucket of BUCKETS) {
      process.stdout.write(`\nTop 30 ${bucket} files\n`);
      const top = [...summed.files[bucket]].sort((a, b) => b[1] - a[1]).slice(0, 30);
      for (const [file, ms] of top) process.stdout.write(`${(ms / 1000).toFixed(2)}\t${file}\n`);
    }
    process.stdout.write(`\nTemporary database callback lifecycle (overlaps other buckets; diagnostic only)\n| Count | Runner seconds |\n|---:|---:|\n| ${summed.tempDbLifecycle.count} | ${(summed.tempDbLifecycle.ms / 1000).toFixed(1)} |\n`);
    process.stdout.write(`\nTop 30 temporary database lifecycles (overlapping)\n`);
    const tempDbFiles = [...summed.tempDbLifecycle.files].sort((a, b) => b[1] - a[1]).slice(0, 30);
    for (const [file, ms] of tempDbFiles) process.stdout.write(`${(ms / 1000).toFixed(2)}\t${file}\n`);
    printResourceRanks(summed);
  }
}

function printResourceRanks(result: Totals): void {
  const rows = [...result.cpuMs].sort((a, b) => b[1] - a[1]);
  const totalCpuMs = rows.reduce((sum, [, ms]) => sum + ms, 0);
  const fixedCpuMs = [...result.fixedCpuMs.values()].reduce((sum, ms) => sum + ms, 0);
  process.stdout.write(`\nChild CPU: ${(totalCpuMs / 1000).toFixed(1)} CPU-seconds across ${result.cpuMs.size}/${result.selectedFiles} selected files; estimated before-first-test CPU ${(fixedCpuMs / 1000).toFixed(1)}s, test-after-first-event ${(Math.max(0, totalCpuMs - fixedCpuMs) / 1000).toFixed(1)}s. Fixed split estimates CPU by first-test-event wall-time fraction.\nTop 30 files by CPU-seconds\n| File | CPU seconds | Fixed CPU estimate | Test CPU estimate |\n|---|---:|---:|---:|\n`);
  for (const [file, ms] of rows.slice(0, 30)) {
    const fixed = result.fixedCpuMs.get(file) ?? 0;
    process.stdout.write(`| ${file} | ${(ms / 1000).toFixed(2)} | ${(fixed / 1000).toFixed(2)} | ${(Math.max(0, ms - fixed) / 1000).toFixed(2)} |\n`);
  }
  process.stdout.write("\nTop 30 files by peak RSS\n");
  for (const [file, kb] of [...result.rssKb].sort((a, b) => b[1] - a[1]).slice(0, 30)) process.stdout.write(`${(kb / 1024).toFixed(1)} MiB\t${file}\n`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main(process.argv.slice(2));
