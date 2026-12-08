#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// GitHub Actions runner rates (accessed 2026-12-04):
// https://docs.github.com/en/billing/reference/actions-runner-pricing
// GitHub publishes per-runner per-minute rates, not one OS-wide multiplier.
// Billed-weight minutes below are estimated relative to the standard Linux
// 2-core rate ($0.006/min); GitHub rounds each job up to a whole minute.

import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'PDP-Connect/data-connect';
const BASE_RATE = 0.006;
const RUNNER_CLASSES = [
  [/ubuntu-slim/, 'Linux 1-core x64', 0.002],
  [/ubuntu-.*-arm|ubuntu-.*arm64|linux-2-core-arm/, 'Linux 2-core arm64', 0.005],
  [/linux-4-core-arm/, 'Linux 4-core arm64', 0.008],
  [/linux-8-core-arm/, 'Linux 8-core arm64', 0.014],
  [/linux-16-core-arm/, 'Linux 16-core arm64', 0.026],
  [/linux-32-core-arm/, 'Linux 32-core arm64', 0.05],
  [/linux-64-core-arm/, 'Linux 64-core arm64', 0.098],
  [/linux-4-core/, 'Linux 4-core x64', 0.012],
  [/linux-8-core/, 'Linux 8-core x64', 0.022],
  [/linux-16-core/, 'Linux 16-core x64', 0.042],
  [/linux-32-core/, 'Linux 32-core x64', 0.082],
  [/linux-64-core/, 'Linux 64-core x64', 0.162],
  [/linux-96-core/, 'Linux 96-core x64', 0.252],
  [/ubuntu-24\.04|ubuntu-22\.04|ubuntu-latest|ubuntu-26\.04/, 'Linux standard 2-core x64', 0.006],
  [/windows-.*-arm|windows-.*arm64|windows-2-core-arm/, 'Windows 2-core arm64', 0.01],
  [/windows-4-core-arm/, 'Windows 4-core arm64', 0.014],
  [/windows-8-core-arm/, 'Windows 8-core arm64', 0.026],
  [/windows-16-core-arm/, 'Windows 16-core arm64', 0.05],
  [/windows-32-core-arm/, 'Windows 32-core arm64', 0.098],
  [/windows-64-core-arm/, 'Windows 64-core arm64', 0.194],
  [/windows-4-core/, 'Windows 4-core x64', 0.022],
  [/windows-8-core/, 'Windows 8-core x64', 0.042],
  [/windows-16-core/, 'Windows 16-core x64', 0.082],
  [/windows-32-core/, 'Windows 32-core x64', 0.162],
  [/windows-64-core/, 'Windows 64-core x64', 0.322],
  [/windows-96-core/, 'Windows 96-core x64', 0.552],
  [/macos-12|macos_l/, 'macOS 12-core', 0.077],
  [/macos-xl|macos-5-core/, 'macOS 5-core arm64', 0.102],
  [/macos-/, 'macOS standard', 0.062],
  [/linux|ubuntu/, 'Linux standard 2-core x64', 0.006],
  [/windows/, 'Windows standard 2-core x64', 0.01],
];

export function runnerInfo(labels = [], visibility = 'unknown') {
  const label = labels.find((item) => /ubuntu|windows|macos|linux|self-hosted/i.test(item)) ?? labels[0] ?? 'unknown';
  const os = /windows/i.test(label) ? 'Windows' : /macos/i.test(label) ? 'macOS' : /ubuntu|linux/i.test(label) ? 'Linux' : 'unknown';
  const match = RUNNER_CLASSES.find(([pattern]) => pattern.test(label));
  let rate = match?.[2] ?? null;
  let runnerClass = match?.[1] ?? 'unknown';
  if (visibility === 'public') {
    runnerClass = runnerClass.replace('standard 2-core x64', 'standard 4-core x64 (public)');
    runnerClass = runnerClass.replace('2-core arm64', '4-core arm64 (public)');
    if (/standard 4-core x64 \(public\)/.test(runnerClass)) rate = os === 'Windows' ? 0.022 : 0.012;
    if (/standard 4-core arm64 \(public\)/.test(runnerClass)) rate = os === 'Windows' ? 0.014 : 0.008;
  }
  return { os, label, runnerClass, rate, weight: rate === null ? null : rate / BASE_RATE };
}

const dateSeconds = (start, end) => {
  if (!start || !end) return 0;
  const result = (Date.parse(end) - Date.parse(start)) / 1000;
  return Number.isFinite(result) && result > 0 ? result : 0;
};

const setupPattern = /checkout|setup|install|build|compile|restore|download|configure|bootstrap|dependencies|toolchain/i;
const testPattern = /test|vitest|jest|playwright|pytest|specs|shard/i;

export function normalizeRun(run, jobsByAttempt, visibility) {
  const attempts = jobsByAttempt.map(({ attempt, jobs }) => ({
    attempt,
    jobs: jobs.map((job) => {
      const durationSeconds = dateSeconds(job.started_at, job.completed_at);
      const runner = runnerInfo(job.labels ?? [], visibility);
      const steps = (job.steps ?? []).map((step) => ({
        name: step.name,
        number: step.number,
        durationSeconds: dateSeconds(step.started_at, step.completed_at),
        category: setupPattern.test(step.name) ? 'setup' : testPattern.test(step.name) ? 'test' : 'other',
        status: step.conclusion ?? step.status,
      }));
      const billableMinutes = Math.ceil(durationSeconds / 60);
      return {
        id: job.id,
        name: job.name,
        runner,
        elapsedSeconds: durationSeconds,
        durationSeconds,
        billableMinutes,
        billedWeightMinutes: runner.weight === null ? null : billableMinutes * runner.weight,
        steps,
      };
    }),
  }));
  return {
    id: run.id,
    name: run.name ?? `workflow ${run.workflow_id}`,
    workflowId: run.workflow_id,
    event: run.event,
    status: run.status,
    conclusion: run.conclusion,
    headSha: run.head_sha,
    headBranch: run.head_branch,
    runNumber: run.run_number,
    runAttempt: run.run_attempt,
    artifactBytes: run.artifactBytes ?? null,
    cacheEvidence: run.cacheEvidence ?? [],
    pullRequests: (run.pull_requests ?? []).map((pr) => ({ number: pr.number, headSha: pr.head?.sha })),
    attempts,
  };
}

function allJobs(reportRuns) {
  return reportRuns.flatMap((run) => run.attempts.flatMap((attempt) => attempt.jobs.map((job) => ({ run, attempt: attempt.attempt, job }))));
}

function groupTotals(entries) {
  const totals = new Map();
  for (const { run, job } of entries) {
    const key = `${run.name}`;
    const current = totals.get(key) ?? { workflow: key, runnerSeconds: 0, billedWeightMinutes: 0, jobs: 0, unknownRateJobs: 0, runnerClasses: new Set() };
    current.runnerSeconds += job.durationSeconds;
    current.jobs += 1;
    if (job.billedWeightMinutes === null) current.unknownRateJobs += 1;
    else current.billedWeightMinutes += job.billedWeightMinutes;
    current.runnerClasses.add(`${job.runner.runnerClass} (${job.runner.label})`);
    totals.set(key, current);
  }
  return [...totals.values()].map((item) => ({ ...item, runnerMinutes: item.runnerSeconds / 60, runnerClasses: [...item.runnerClasses] }));
}

function allocatedVcpus(runner) {
  if (/standard 4-core.*public/.test(runner.runnerClass)) return 4;
  if (/macOS/.test(runner.runnerClass)) return /12-core/.test(runner.runnerClass) ? 12 : /5-core/.test(runner.runnerClass) ? 5 : 3;
  if (/Windows/.test(runner.runnerClass)) return 4;
  if (/Linux/.test(runner.runnerClass)) return /1-core/.test(runner.runnerClass) ? 1 : 2;
  return null;
}

function computeCategory(workflow, job) {
  const name = `${workflow} ${job}`;
  if (/release manual-install|installer/i.test(name)) return 'installer builds';
  if (/console/i.test(name) && /build/i.test(name)) return 'console builds';
  if (/type.?check|typecheck/i.test(name)) return 'typecheck';
  if (/docker/i.test(name)) return 'docker';
  if (/client.?tests/i.test(name)) return 'client tests';
  if (/rust/i.test(name)) return 'rust';
  return null;
}

export function buildReport(rawRuns, visibility = 'unknown') {
  const runs = rawRuns.map((run) => normalizeRun(run.run, run.jobsByAttempt, visibility));
  const entries = allJobs(runs);
  const stepTotals = { setup: 0, test: 0, other: 0 };
  const steps = [];
  for (const { run, attempt, job } of entries) {
    for (const step of job.steps) {
      stepTotals[step.category] += step.durationSeconds;
      steps.push({ runId: run.id, headSha: run.headSha, jobId: job.id, workflow: run.name, job: job.name, step: step.name, attempt, runnerSeconds: step.durationSeconds });
    }
  }
  const measuredStepSeconds = Object.values(stepTotals).reduce((sum, value) => sum + value, 0);
  const byWorkflow = groupTotals(entries);
  const workflowByRun = new Map();
  for (const run of runs) {
    for (const attempt of run.attempts) {
      for (const job of attempt.jobs) {
        const key = `${run.id}:${attempt.attempt}`;
        const current = workflowByRun.get(key) ?? { run, attempt: attempt.attempt, jobs: [] };
        current.jobs.push(job);
        workflowByRun.set(key, current);
      }
    }
  }

  const perHeadTotals = new Map();
  const perMergeTotals = new Map();
  for (const { run, attempt, jobs } of workflowByRun.values()) {
    // Integration push runs are merge accounting, even when GitHub can map
    // their merge commit back to the PR that introduced it.
    const isIntegrationMerge = run.event === 'push' && run.headBranch === 'integration';
    const target = isIntegrationMerge ? perMergeTotals : run.pullRequests.length ? perHeadTotals : null;
    if (!target) continue;
    const identities = !isIntegrationMerge && run.pullRequests.length
      ? run.pullRequests.map((pr) => `${pr.number}@${pr.headSha ?? run.headSha}`)
      : [run.headSha];
    for (const identity of identities) {
      const key = `${identity}|${run.name}`;
      const current = target.get(key) ?? {
        identity,
        workflow: run.name,
        runnerSeconds: 0,
        billedWeightMinutes: 0,
        jobs: 0,
        attempts: new Set(),
      };
      current.runnerSeconds += jobs.reduce((sum, job) => sum + job.durationSeconds, 0);
      current.billedWeightMinutes += jobs.reduce((sum, job) => sum + (job.billedWeightMinutes ?? 0), 0);
      current.jobs += jobs.length;
      current.attempts.add(attempt);
      target.set(key, current);
    }
  }
  const finishGrouped = (map) => [...map.values()].map((item) => ({
    ...item,
    runnerMinutes: item.runnerSeconds / 60,
    attempts: [...item.attempts].sort((a, b) => a - b),
  }));
  const finishIdentityTotals = (map) => {
    const totals = new Map();
    for (const item of map.values()) {
      const current = totals.get(item.identity) ?? { identity: item.identity, runnerSeconds: 0, billedWeightMinutes: 0, jobs: 0, attempts: new Set() };
      current.runnerSeconds += item.runnerSeconds;
      current.billedWeightMinutes += item.billedWeightMinutes;
      current.jobs += item.jobs;
      for (const attempt of item.attempts) current.attempts.add(attempt);
      totals.set(item.identity, current);
    }
    return [...totals.values()].map((item) => ({ ...item, runnerMinutes: item.runnerSeconds / 60, attempts: [...item.attempts].sort((a, b) => a - b) }));
  };

  const rerunCost = entries.filter(({ attempt }) => attempt > 1).reduce((sum, { job }) => ({
    runnerSeconds: sum.runnerSeconds + job.durationSeconds,
    billedWeightMinutes: sum.billedWeightMinutes + (job.billedWeightMinutes ?? 0),
  }), { runnerSeconds: 0, billedWeightMinutes: 0 });
  const computeCategories = new Map();
  for (const { run, job } of entries) {
    const category = computeCategory(run.name, job.name);
    const vcpus = allocatedVcpus(job.runner);
    if (!category) continue;
    const current = computeCategories.get(category) ?? { category, jobs: 0, knownVcpuJobs: 0, unknownVcpuJobs: 0, elapsedSeconds: 0, cpuUpperBoundCoreSeconds: 0, peakRam: 'not sampled' };
    current.jobs += 1;
    current.elapsedSeconds += job.elapsedSeconds;
    if (vcpus) {
      current.knownVcpuJobs += 1;
      current.cpuUpperBoundCoreSeconds += job.elapsedSeconds * vcpus;
    } else {
      current.unknownVcpuJobs += 1;
    }
    computeCategories.set(category, current);
  }

      return {
    generatedAt: new Date().toISOString(),
    source: 'GitHub Actions runs, jobs, and job steps REST API',
    repositoryVisibility: visibility,
    runs,
    totals: {
      runnerSeconds: entries.reduce((sum, { job }) => sum + job.durationSeconds, 0),
      billedWeightMinutes: entries.reduce((sum, { job }) => sum + (job.billedWeightMinutes ?? 0), 0),
      byWorkflow,
      setupVsTest: {
        setupSeconds: stepTotals.setup,
        testSeconds: stepTotals.test,
        otherSeconds: stepTotals.other,
        measuredStepSeconds,
        setupShare: measuredStepSeconds ? stepTotals.setup / measuredStepSeconds : 0,
        testShare: measuredStepSeconds ? stepTotals.test / measuredStepSeconds : 0,
      },
      rerunCost: { ...rerunCost, runnerMinutes: rerunCost.runnerSeconds / 60 },
      computeCategories: [...computeCategories.values()],
      perPullRequestHead: finishGrouped(perHeadTotals),
      perPullRequestTotals: finishIdentityTotals(perHeadTotals),
      perIntegrationMerge: finishGrouped(perMergeTotals),
      perIntegrationMergeTotals: finishIdentityTotals(perMergeTotals),
      topJobs: entries.map(({ run, attempt, job }) => ({ runId: run.id, jobId: job.id, pullRequests: run.pullRequests, headSha: run.headSha, workflow: run.name, job: job.name, runnerClass: job.runner.runnerClass, runnerLabel: job.runner.label, attempt, elapsedSeconds: job.elapsedSeconds, rawRunnerSeconds: job.durationSeconds, billedMinutes: job.billableMinutes, billedWeightMinutes: job.billedWeightMinutes }))
        .sort((a, b) => b.rawRunnerSeconds - a.rawRunnerSeconds).slice(0, 15),
      topSteps: steps.sort((a, b) => b.runnerSeconds - a.runnerSeconds).slice(0, 15),
    },
  };
}

export function attachPullRequests(runs, pullRequestsBySha, overrideNumber) {
  return runs.map((run) => {
    if (run.event !== 'pull_request') return run;
    const associated = overrideNumber
      ? [{ number: Number(overrideNumber), head: { sha: run.head_sha } }]
      : (pullRequestsBySha.get(run.head_sha) ?? [])
        .filter((pr) => pr.head?.ref === run.head_branch)
        .map((pr) => ({ number: pr.number, head: { sha: run.head_sha } }));
    return { ...run, pull_requests: associated.length ? associated : (run.pull_requests ?? []) };
  });
}

function runGh(endpoint) {
  const output = execFileSync('gh', ['api', '--paginate', '--slurp', endpoint], { encoding: 'utf8', maxBuffer: 25 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(output);
}

function optionalGh(args) {
  try { return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return ''; }
}

function cacheEvidenceFromLogs(text) {
  return text.split('\n').flatMap((line) => {
    const cacheMessage = line.match(/(?:Cache restored from|Cache hit for|Cache not found for input keys|cache hit|cache miss)[^\r\n]*/i)?.[0];
    if (!cacheMessage) return [];
    const columns = line.split('\t');
    return [{ job: columns[0] ?? 'unknown', step: columns[1] ?? 'unknown', evidence: cacheMessage }];
  });
}

function pagesToRuns(pages) {
  return pages.flatMap((page) => page.workflow_runs ?? []);
}

function runById(id) {
  return JSON.parse(execFileSync('gh', ['api', `repos/${REPO}/actions/runs/${id}`], { encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 }));
}

function pullRequestsForSha(sha) {
  const output = execFileSync('gh', ['api', `repos/${REPO}/commits/${sha}/pulls?per_page=100`], { encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 });
  return JSON.parse(output);
}

async function selectRuns(args) {
  if (args.runId) {
    const run = JSON.parse(execFileSync('gh', ['api', `repos/${REPO}/actions/runs/${args.runId}`], { encoding: 'utf8' }));
    return [run];
  }
  if (args.pr) {
    const pr = JSON.parse(execFileSync('gh', ['api', `repos/${REPO}/pulls/${args.pr}`], { encoding: 'utf8' }));
    const branch = `${pr.head.repo?.full_name?.split('/')[0] ?? REPO.split('/')[0]}:${pr.head.ref}`;
    return pagesToRuns(runGh(`repos/${REPO}/actions/runs?head=${encodeURIComponent(branch)}&per_page=100`))
      .filter((run) => run.event === 'pull_request' && run.head_branch === pr.head.ref);
  }
  if (args.head) {
    // The Actions REST `head` filter treats a SHA like a branch and can return
    // unfiltered pages. `gh run list --commit` applies the exact SHA filter.
    const ids = JSON.parse(execFileSync('gh', ['run', 'list', '--repo', REPO, '--commit', args.head, '--limit', '1000', '--json', 'databaseId'], { encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 }));
    return ids.map(({ databaseId }) => runById(databaseId));
  }
  if (args.integrationPushes) return pagesToRuns(runGh(`repos/${REPO}/actions/runs?branch=integration&event=push&per_page=100`))
    .filter((run) => run.status === 'completed').slice(0, Number(args.integrationPushes));
  if (args.prRuns) return pagesToRuns(runGh(`repos/${REPO}/actions/runs?event=pull_request&per_page=100`))
    .filter((run) => run.status === 'completed').slice(0, Number(args.prRuns));
  throw new Error('Choose exactly one of --run-id, --head, --pr, --integration-pushes, or --pr-runs.');
}

async function fetchRawRuns(selected) {
  const raw = [];
  for (const run of selected) {
    const attempts = [];
    for (let attempt = 1; attempt <= Math.max(1, run.run_attempt ?? 1); attempt += 1) {
      const pages = runGh(`repos/${REPO}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`);
      attempts.push({ attempt, jobs: pages.flatMap((page) => page.jobs ?? []) });
    }
    const logs = optionalGh(['run', 'view', String(run.id), '--log']);
    let artifacts = [];
    try {
      const pages = runGh(`repos/${REPO}/actions/runs/${run.id}/artifacts?per_page=100`);
      artifacts = pages.flatMap((page) => page.artifacts ?? []);
    } catch { /* artifact metadata is supplementary */ }
    raw.push({
      run: {
        ...run,
        artifactBytes: artifacts.reduce((sum, artifact) => sum + (artifact.size_in_bytes ?? 0), 0),
        cacheEvidence: cacheEvidenceFromLogs(logs),
      },
      jobsByAttempt: attempts,
    });
  }
  return raw;
}

function fmtMinutes(seconds) { return (seconds / 60).toFixed(2); }
function fmtWeight(minutes) { return minutes.toFixed(2); }

export function renderMarkdown(report) {
  const lines = [
    '# GitHub Actions CI usage',
    '',
    `Generated: ${report.generatedAt}`, '',
    `Repository visibility: ${report.repositoryVisibility}. Billed-weight minutes are nominal estimates from each runner label and GitHub's published per-minute rate, relative to standard Linux 2-core at $0.006/min. GitHub rounds each job up to a whole minute; public standard runner minutes are free, so these weights are a comparable compute-cost estimate, not an invoice total. Unknown runner labels are excluded from billed-weight totals.`, '',
    '## Workflows', '',
    '| Workflow | Runner classes | Runner minutes | Billed-weight minutes | Jobs | Unknown rate jobs |',
    '|---|---|---:|---:|---:|---:|',
    ...report.totals.byWorkflow.map((row) => `| ${row.workflow} | ${row.runnerClasses.join(', ')} | ${fmtMinutes(row.runnerSeconds)} | ${fmtWeight(row.billedWeightMinutes)} | ${row.jobs} | ${row.unknownRateJobs} |`),
    '', '## Per PR head', '',
    '| PR @ head SHA | Runner minutes across workflows | Billed-weight minutes | Jobs | Attempts |',
    '|---|---:|---:|---:|---|',
    ...report.totals.perPullRequestTotals.map((row) => `| ${row.identity} | ${fmtMinutes(row.runnerSeconds)} | ${fmtWeight(row.billedWeightMinutes)} | ${row.jobs} | ${row.attempts.join(', ')} |`),
    '', '### Per PR workflow', '',
    '| PR @ head SHA | Workflow | Runner minutes | Billed-weight minutes | Jobs | Attempts |',
    '|---|---|---:|---:|---:|---|',
    ...report.totals.perPullRequestHead.map((row) => `| ${row.identity} | ${row.workflow} | ${fmtMinutes(row.runnerSeconds)} | ${fmtWeight(row.billedWeightMinutes)} | ${row.jobs} | ${row.attempts.join(', ')} |`),
    '', '## Per integration merge', '',
    '| Head SHA | Runner minutes across workflows | Billed-weight minutes | Jobs | Attempts |',
    '|---|---:|---:|---:|---|',
    ...report.totals.perIntegrationMergeTotals.map((row) => `| ${row.identity} | ${fmtMinutes(row.runnerSeconds)} | ${fmtWeight(row.billedWeightMinutes)} | ${row.jobs} | ${row.attempts.join(', ')} |`),
    '', '### Per merge workflow', '',
    '| Head SHA | Workflow | Runner minutes | Billed-weight minutes | Jobs | Attempts |',
    '|---|---|---:|---:|---:|---|',
    ...report.totals.perIntegrationMerge.map((row) => `| ${row.identity} | ${row.workflow} | ${fmtMinutes(row.runnerSeconds)} | ${fmtWeight(row.billedWeightMinutes)} | ${row.jobs} | ${row.attempts.join(', ')} |`),
    '', '## Setup and test steps', '',
    `Setup: ${fmtMinutes(report.totals.setupVsTest.setupSeconds)} runner-min (${(report.totals.setupVsTest.setupShare * 100).toFixed(1)}%); test: ${fmtMinutes(report.totals.setupVsTest.testSeconds)} runner-min (${(report.totals.setupVsTest.testShare * 100).toFixed(1)}%); other: ${fmtMinutes(report.totals.setupVsTest.otherSeconds)} runner-min. Shares use measured step durations; unmatched steps remain in other.`,
    '', '## Reruns', '',
    `Attempts after attempt 1 added ${fmtMinutes(report.totals.rerunCost.runnerSeconds)} runner-min and ${fmtWeight(report.totals.rerunCost.billedWeightMinutes)} billed-weight minutes.`,
    '', '## CPU and RAM by build category', '',
    '| Category | Jobs (known / unknown vCPU) | Elapsed seconds | CPU upper bound (core-seconds) | Peak RAM |',
    '|---|---:|---:|---:|---|',
    ...report.totals.computeCategories.map((row) => `| ${row.category} | ${row.knownVcpuJobs} / ${row.unknownVcpuJobs} | ${row.elapsedSeconds.toFixed(1)} | ${row.cpuUpperBoundCoreSeconds.toFixed(1)} | ${row.peakRam} |`),
    'CPU upper bound is elapsed job time multiplied by known runner vCPU count; jobs with unknown runner labels are excluded. Peak RAM is not available from the Actions job API.',
    '', '## Top jobs by runner-seconds', '',
    '| Run | Job | Workflow | Runner class | Attempt | Raw runner-seconds | Billed min | Weight min |', '|---:|---:|---|---|---:|---:|---:|---:|',
    ...report.totals.topJobs.map((row) => `| ${row.runId}/${row.jobId} | ${row.job} | ${row.workflow} | ${row.runnerClass} (${row.runnerLabel}) | ${row.attempt} | ${row.rawRunnerSeconds.toFixed(1)} | ${row.billedMinutes} | ${row.billedWeightMinutes?.toFixed(2) ?? 'unknown'} |`),
    '', '## Top steps by runner-seconds', '',
    '| Run | Job | Workflow | Step | Attempt | Runner-seconds |', '|---:|---:|---|---|---:|---:|',
    ...report.totals.topSteps.map((row) => `| ${row.runId}/${row.jobId} | ${row.job} | ${row.workflow} | ${row.step} | ${row.attempt} | ${row.runnerSeconds.toFixed(1)} |`),
    '', '## Cache evidence and artifacts', '',
    ...report.runs.map((run) => `- Run ${run.id} (${run.name}, ${run.headSha}): ${run.cacheEvidence.length ? run.cacheEvidence.map((entry) => `${entry.step}: ${entry.evidence}`).join('; ') : 'no cache hit/miss line found in available logs'}; artifact bytes: ${run.artifactBytes ?? 'unavailable'}`),
  ];
  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index].replace(/^--/, '').replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    if (!['runId', 'head', 'pr', 'integrationPushes', 'prRuns', 'outPrefix', 'outputDir'].includes(key)) throw new Error(`Unknown option: --${key}`);
    result[key] = argv[index + 1];
    index += 1;
  }
  const selectors = ['runId', 'head', 'pr', 'integrationPushes', 'prRuns'].filter((key) => result[key] !== undefined);
  if (selectors.length !== 1) throw new Error('Choose exactly one run selector.');
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const visibility = execFileSync('gh', ['api', `repos/${REPO}`, '--jq', '.visibility'], { encoding: 'utf8' }).trim();
  const selected = await selectRuns(args);
  const pullRequestsBySha = new Map();
  if (!args.pr) {
    for (const run of selected) {
      if (run.event !== 'pull_request' || pullRequestsBySha.has(run.head_sha)) continue;
      try { pullRequestsBySha.set(run.head_sha, pullRequestsForSha(run.head_sha)); }
      catch { pullRequestsBySha.set(run.head_sha, []); }
    }
  }
  const enriched = attachPullRequests(selected, pullRequestsBySha, args.pr);
  const report = buildReport(await fetchRawRuns(enriched), visibility);
  const outputDir = args.outputDir ?? process.env.HOME + '/.tmp/ci-resources';
  const prefix = args.outPrefix ?? 'ci-usage-report';
  const jsonPath = path.resolve(outputDir, `${prefix}.json`);
  const markdownPath = path.resolve(outputDir, `${prefix}.md`);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(outputDir, { recursive: true });
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(markdownPath, renderMarkdown(report));
  process.stdout.write(`Wrote ${markdownPath}\nWrote ${jsonPath}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
