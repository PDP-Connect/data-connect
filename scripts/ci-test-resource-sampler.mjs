#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Best-effort Linux sampler for one CI test step. Samples every three seconds;
// its helper process is the test wrapper itself and adds no child per sample.

import { realpathSync } from 'node:fs';
import { appendFile, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const INTERVAL_MS = 3000;
const isEnabled = (value) => /^(1|true|yes)$/i.test(value ?? '');

async function readText(file) {
  try { return await readFile(file, 'utf8'); } catch { return null; }
}

function readCpuCounters(text) {
  const cpuLine = text?.split('\n').find((line) => /^cpu\s/.test(line));
  if (!cpuLine) return null;
  const values = cpuLine.trim().split(/\s+/).slice(1).map(Number);
  if (values.length < 4 || values.some((value) => !Number.isFinite(value))) return null;
  const idle = values[3] + (values[4] ?? 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  return { idle, total };
}

function parseKeyValues(text) {
  const values = {};
  for (const token of (text ?? '').trim().split(/\s+/)) {
    const index = token.indexOf('=');
    if (index > 0) values[token.slice(0, index)] = Number(token.slice(index + 1));
  }
  return values;
}

function readCpuUse(text) {
  const usage = Number(text?.match(/^usage_usec\s+(\d+)/m)?.[1]);
  return Number.isFinite(usage) ? usage : null;
}

async function getCgroupRoot() {
  const text = await readText('/proc/self/cgroup');
  const entry = text?.split('\n').find((line) => line.startsWith('0::'));
  return entry ? `/sys/fs/cgroup${entry.slice(3)}` : '/sys/fs/cgroup';
}

async function findCgroupSlice(name) {
  const wanted = name.endsWith('.slice') ? name : `${name}.slice`;
  const roots = ['/sys/fs/cgroup/user.slice', '/sys/fs/cgroup'];
  let visited = 0;
  for (const start of roots) {
    const stack = [{ directory: start, depth: 0 }];
    while (stack.length && visited < 5000) {
      const { directory, depth } = stack.pop();
      if (path.basename(directory) === wanted) return directory;
      if (depth >= 10) continue;
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        visited += 1;
        const child = path.join(directory, entry.name);
        if (entry.name === wanted) return child;
        stack.push({ directory: child, depth: depth + 1 });
      }
    }
    if (visited >= 5000) break;
  }
  return null;
}

async function vcpusFor(root) {
  const cpuMax = (await readText(path.join(root, 'cpu.max')))?.trim().split(/\s+/).map(Number);
  const cpuset = (await readText(path.join(root, 'cpuset.cpus.effective')))?.trim();
  const cpusetCount = cpuset?.split(',').reduce((sum, part) => {
    const [first, last = first] = part.split('-').map(Number);
    return sum + (Number.isFinite(first) && Number.isFinite(last) ? last - first + 1 : 0);
  }, 0);
  return cpuMax?.[0] > 0 && cpuMax?.[1] > 0 ? cpuMax[0] / cpuMax[1] : cpusetCount || os.availableParallelism();
}

async function readMemory(root) {
  const current = Number((await readText(path.join(root, 'memory.current')))?.trim());
  if (Number.isFinite(current) && current > 0) {
    const peak = Number((await readText(path.join(root, 'memory.peak')))?.trim());
    return { source: 'cgroup-v2', usedBytes: current, peakBytes: Number.isFinite(peak) && peak > 0 ? peak : current };
  }
  const meminfo = await readText('/proc/meminfo');
  if (meminfo) {
    const total = Number(meminfo.match(/^MemTotal:\s+(\d+)\s+kB/m)?.[1]) * 1024;
    const available = Number(meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m)?.[1]) * 1024;
    if (Number.isFinite(total) && Number.isFinite(available)) return { source: 'proc-meminfo', usedBytes: total - available };
  }
  return { source: 'unavailable', usedBytes: null };
}

async function processCount(name) {
  try {
    const entries = await (await import('node:fs/promises')).readdir('/proc');
    let count = 0;
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const comm = await readText(`/proc/${entry}/comm`);
      if (comm?.trim().startsWith(name)) count += 1;
    }
    return count;
  } catch { return null; }
}

async function postgresProcessStats() {
  const stats = new Map();
  try {
    const entries = await readdir('/proc');
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const comm = (await readText(`/proc/${entry}/comm`))?.trim();
      if (!comm?.startsWith('postgres')) continue;
      const stat = await readText(`/proc/${entry}/stat`);
      const fields = stat?.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      const status = await readText(`/proc/${entry}/status`);
      const cpuTicks = Number(fields?.[11]) + Number(fields?.[12]);
      const rssKb = Number(status?.match(/^VmRSS:\s+(\d+)\s+kB/m)?.[1]);
      if (Number.isFinite(cpuTicks)) stats.set(entry, { cpuTicks, rssKb: Number.isFinite(rssKb) ? rssKb : 0 });
    }
  } catch { /* procfs access is optional */ }
  return stats;
}

const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
};

// Samples until `signal` aborts. The caller owns the signal from before the test
// command starts, so a command that exits or fails to spawn during the first
// procfs scan still stops sampling. `postgresStats` is replaceable for tests.
export async function sampleResources(signal, { postgresStats = postgresProcessStats } = {}) {
  const cpuSamples = [];
  const memorySamples = [];
  const pgSamples = [];
  let previousPostgres = await postgresStats();
  let postgresCpuTicks = 0;
  let postgresPeakRssKb = 0;
  const jobCgroupRoot = await getCgroupRoot();
  let cgroupRoot = jobCgroupRoot;
  const requestedSlice = process.env.PDPP_TEST_RESOURCE_CGROUP;
  let sliceFound = !requestedSlice;
  let sliceSearches = 0;
  const startedAt = process.hrtime.bigint();
  let measurementStartedAt = startedAt;
  let vcpus = await vcpusFor(cgroupRoot);
  let initialCpuUse = readCpuUse(await readText(path.join(cgroupRoot, 'cpu.stat')));
  let cgroupCpuAvailable = initialCpuUse !== null;
  let previousCpuUse = initialCpuUse;
  let initialIo = parseIo(await readText(path.join(cgroupRoot, 'io.stat')));
  let initialMemoryEvents = parseEvents(await readText(path.join(cgroupRoot, 'memory.events')));
  let initialPeakBytes = Number((await readText(path.join(cgroupRoot, 'memory.peak')))?.trim());
  let peakResetAtMeasurementStart = false;
  if (Number.isFinite(initialPeakBytes)) {
    try { await writeFile(path.join(cgroupRoot, 'memory.peak'), '0'); initialPeakBytes = 0; peakResetAtMeasurementStart = true; } catch { /* reset is best effort */ }
  }
  let previous = readCpuCounters(await readText('/proc/stat'));
  let previousSampleAt = startedAt;
  let sampledMemorySource = 'unavailable';
  let peakMemoryBytes = 0;
  let sampleCount = 0;

  while (!signal.aborted) {
    try { await delay(INTERVAL_MS, undefined, { signal }); }
    catch { break; }
    try {
      const sampleAt = process.hrtime.bigint();
      if (!sliceFound && sliceSearches < 5) {
        sliceSearches += 1;
        const found = await findCgroupSlice(requestedSlice);
        if (found) {
          cgroupRoot = found;
          sliceFound = true;
          measurementStartedAt = sampleAt;
          vcpus = await vcpusFor(cgroupRoot);
          initialCpuUse = readCpuUse(await readText(path.join(cgroupRoot, 'cpu.stat')));
          cgroupCpuAvailable = initialCpuUse !== null;
          previousCpuUse = initialCpuUse;
          initialIo = parseIo(await readText(path.join(cgroupRoot, 'io.stat')));
          initialMemoryEvents = parseEvents(await readText(path.join(cgroupRoot, 'memory.events')));
          initialPeakBytes = Number((await readText(path.join(cgroupRoot, 'memory.peak')))?.trim());
          peakResetAtMeasurementStart = false;
          if (Number.isFinite(initialPeakBytes)) {
            try { await writeFile(path.join(cgroupRoot, 'memory.peak'), '0'); initialPeakBytes = 0; peakResetAtMeasurementStart = true; } catch { /* reset is best effort */ }
          }
          previous = readCpuCounters(await readText('/proc/stat'));
          previousSampleAt = sampleAt;
          cpuSamples.length = 0;
          memorySamples.length = 0;
          peakMemoryBytes = 0;
          sampledMemorySource = 'unavailable';
          sampleCount = 0;
          previousPostgres = await postgresStats();
          postgresCpuTicks = 0;
          postgresPeakRssKb = 0;
          continue;
        }
      }
      const elapsed = Number(sampleAt - previousSampleAt) / 1e9;
      const cpuUse = readCpuUse(await readText(path.join(cgroupRoot, 'cpu.stat')));
      if (cgroupCpuAvailable && Number.isFinite(cpuUse) && Number.isFinite(previousCpuUse) && elapsed > 0) {
        const usedSeconds = (cpuUse - previousCpuUse) / 1e6;
        cpuSamples.push(Math.max(0, Math.min(100, usedSeconds / (vcpus * elapsed) * 100)));
        previousCpuUse = cpuUse;
      } else {
        const current = readCpuCounters(await readText('/proc/stat'));
        if (previous && current) {
          const totalDelta = current.total - previous.total;
          const idleDelta = current.idle - previous.idle;
          if (totalDelta > 0 && idleDelta >= 0) cpuSamples.push(Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)));
        }
        previous = current;
      }
      previousSampleAt = sampleAt;
      const memory = await readMemory(cgroupRoot);
      sampledMemorySource = memory.source;
      if (memory.usedBytes !== null) {
        memorySamples.push(memory.usedBytes);
        peakMemoryBytes = Math.max(peakMemoryBytes, memory.peakBytes ?? memory.usedBytes);
      }
      const postgresCount = await processCount('postgres');
      if (postgresCount !== null) pgSamples.push(postgresCount);
      const currentPostgres = await postgresStats();
      for (const [pid, current] of currentPostgres) {
        const prior = previousPostgres.get(pid);
        if (prior) postgresCpuTicks += Math.max(0, current.cpuTicks - prior.cpuTicks);
        postgresPeakRssKb = Math.max(postgresPeakRssKb, current.rssKb);
      }
      previousPostgres = currentPostgres;
      sampleCount += 1;
    } catch {
      // Sampling is diagnostic only; a missing procfs or cgroup field is not a job failure.
    }
  }

  if (!peakMemoryBytes && memorySamples.length) peakMemoryBytes = Math.max(...memorySamples);
  const finalCpuUse = readCpuUse(await readText(path.join(cgroupRoot, 'cpu.stat')));
  const elapsedSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
  const measuredElapsedSeconds = Number(process.hrtime.bigint() - measurementStartedAt) / 1e9;
  const cpuSeconds = cgroupCpuAvailable && Number.isFinite(initialCpuUse) && Number.isFinite(finalCpuUse) ? Math.max(0, finalCpuUse - initialCpuUse) / 1e6 : null;
  const finalIo = parseIo(await readText(path.join(cgroupRoot, 'io.stat')));
  const io = subtractCounters(finalIo, initialIo);
  const finalMemoryEvents = parseEvents(await readText(path.join(cgroupRoot, 'memory.events')));
  const memoryEvents = subtractCounters(finalMemoryEvents, initialMemoryEvents);
  const finalPeakBytes = Number((await readText(path.join(cgroupRoot, 'memory.peak')))?.trim());
  const finalPostgres = await postgresStats();
  for (const [pid, current] of finalPostgres) {
    const prior = previousPostgres.get(pid);
    if (prior) postgresCpuTicks += Math.max(0, current.cpuTicks - prior.cpuTicks);
    postgresPeakRssKb = Math.max(postgresPeakRssKb, current.rssKb);
  }
  let clockTicks = 100;
  try { clockTicks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) || clockTicks; } catch { /* Linux default is 100 ticks/s */ }
  const cgroupPeakBytes = Number.isFinite(finalPeakBytes) ? finalPeakBytes : null;
  const measuredPeakBytes = Number.isFinite(initialPeakBytes) && initialPeakBytes === 0 ? cgroupPeakBytes : peakMemoryBytes || cgroupPeakBytes;
  const rawMeanCpu = cpuSeconds !== null && measuredElapsedSeconds > 0 ? cpuSeconds / (vcpus * measuredElapsedSeconds) * 100 : (cpuSamples.length ? cpuSamples.reduce((sum, value) => sum + value, 0) / cpuSamples.length : null);
  const meanCpu = rawMeanCpu === null ? null : Math.max(0, Math.min(100, rawMeanCpu));
  return {
    samples: sampleCount,
    intervalSeconds: INTERVAL_MS / 1000,
    elapsedSeconds,
    measurementElapsedSeconds: measuredElapsedSeconds,
    cgroupScope: requestedSlice && sliceFound ? `${requestedSlice}.slice` : 'wrapper process cgroup',
    overhead: 'One wrapper process; reads cgroup/procfs counters and process comm names every 3 seconds; looks up a requested systemd slice at most five times; sampling errors are ignored.',
    cpu: {
      source: cgroupCpuAvailable ? 'cgroup-v2 cpu.stat' : '/proc/stat fallback',
      allocatedVcpus: vcpus,
      cpuSeconds,
      utilizationPercent: { mean: meanCpu, p95: percentile(cpuSamples, 0.95), samples: cpuSamples.length },
      unconsumedAllocatedCpuPercent: meanCpu === null ? null : Math.max(0, 100 - meanCpu),
      note: cgroupCpuAvailable ? 'Usage divided by allocated vCPUs and elapsed time; unconsumed allocation includes idle time and I/O waits.' : 'Host-wide /proc/stat fallback normalized across visible cores.',
    },
    io,
    memory: { source: sampledMemorySource, peakBytes: measuredPeakBytes || null, meanUsedBytes: memorySamples.length ? memorySamples.reduce((sum, value) => sum + value, 0) / memorySamples.length : null, samples: memorySamples.length, peakResetAtMeasurementStart, peakScope: peakResetAtMeasurementStart ? cgroupRoot : 'cgroup lifetime; may include setup steps' },
    memoryEvents,
    postgresBackendCount: pgSamples.length ? { mean: pgSamples.reduce((sum, value) => sum + value, 0) / pgSamples.length, peak: Math.max(...pgSamples), samples: pgSamples.length } : null,
    postgresProcesses: postgresPeakRssKb || postgresCpuTicks ? { cpuSeconds: postgresCpuTicks / clockTicks, peakRssBytes: postgresPeakRssKb * 1024, source: '/proc postgres process stat/status; CPU can omit processes that exit between samples' } : null,
    loadAverage: os.loadavg(),
  };
}

function parseIo(text) {
  if (!text) return null;
  const totals = { rbytes: 0, wbytes: 0, rios: 0, wios: 0 };
  for (const line of text.trim().split('\n')) {
    const values = parseKeyValues(line);
    for (const key of Object.keys(totals)) totals[key] += values[key] ?? 0;
  }
  return totals;
}

function parseEvents(text) {
  if (!text) return null;
  return Object.fromEntries(text.trim().split('\n').map((line) => {
    const [name, value] = line.split(/\s+/);
    return [name, Number(value)];
  }).filter(([, value]) => Number.isFinite(value)));
}

function subtractCounters(end, start) {
  if (!end || !start) return null;
  return Object.fromEntries(Object.keys(end).map((key) => [key, Math.max(0, end[key] - start[key])]));
}

async function report(summary) {
  const jsonLine = `PDPP_TEST_RESOURCE ${JSON.stringify(summary)}`;
  process.stdout.write(`${jsonLine}\n`);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const cpu = summary.cpu.utilizationPercent;
    const memory = summary.memory;
    const row = `\n### Test resource sample\n\n- CPU aggregate utilization: mean ${cpu.mean === null ? 'n/a' : `${cpu.mean.toFixed(1)}%`}, p95 ${cpu.p95 === null ? 'n/a' : `${cpu.p95.toFixed(1)}%`} (${cpu.samples} samples)\n- Unconsumed allocated CPU: ${summary.cpu.unconsumedAllocatedCpuPercent === null ? 'n/a' : `${summary.cpu.unconsumedAllocatedCpuPercent.toFixed(1)}%`} (includes idle time and I/O waits)\n- Peak memory: ${memory.peakBytes === null ? 'n/a' : `${(memory.peakBytes / 1024 ** 2).toFixed(0)} MiB`} (${memory.peakScope})\n- PostgreSQL backends: ${summary.postgresBackendCount?.peak ?? 'n/a'} peak\n`;
    try { await appendFile(summaryPath, row); } catch { /* best effort */ }
  }
  const outputPath = process.env.RUNNER_TEMP ? path.join(process.env.RUNNER_TEMP, 'pdpp-test-resource.json') : null;
  if (outputPath) {
    try { await writeFile(outputPath, `${JSON.stringify(summary, null, 2)}\n`); } catch { /* best effort */ }
  }
}

async function main() {
  const separator = process.argv.indexOf('--');
  if (separator < 0 || !process.argv[separator + 1]) throw new Error('Usage: node scripts/ci-test-resource-sampler.mjs -- <test command> [args...]');
  const command = process.argv[separator + 1];
  const args = process.argv.slice(separator + 2);
  if (!isEnabled(process.env.PDPP_TEST_TIMING)) {
    const child = spawn(command, args, { stdio: 'inherit', env: process.env });
    child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
    child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
    return;
  }

  const stop = new AbortController();
  const sampling = sampleResources(stop.signal);
  const child = spawn(command, args, { stdio: 'inherit', env: process.env });
  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  }).catch((error) => ({ code: 1, signal: null, error }));
  stop.abort();
  const summary = await sampling.catch((error) => { console.error(`resource sampling unavailable: ${error.message}`); return null; });
  if (summary) await report(summary).catch(() => {});
  if (exit.error) console.error(exit.error.message);
  process.exitCode = exit.code ?? 1;
}

// Node runs a symlinked entry point from its real path, so compare real paths:
// a plain path comparison skips main() and exits 0 without running the command.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
