// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { attachPullRequests, buildReport, renderMarkdown, runnerInfo } from './ci-usage-report.mjs';

const fixtureUrl = new URL('./fixtures/ci-usage-report.json', import.meta.url);
const fixture = JSON.parse(await readFile(fixtureUrl, 'utf8'));
const rawRuns = fixture.runs.map((run) => ({ run, jobsByAttempt: fixture.jobsByRun[String(run.id)] }));

test('runner labels select OS, size rate, and relative billed weight', () => {
  assert.deepEqual(runnerInfo(['ubuntu-24.04']), { os: 'Linux', label: 'ubuntu-24.04', runnerClass: 'Linux standard 2-core x64', rate: 0.006, weight: 1 });
  assert.equal(runnerInfo(['windows-latest']).weight, 0.01 / 0.006);
  assert.equal(runnerInfo(['macos-latest']).weight, 0.062 / 0.006);
  assert.equal(runnerInfo(['ubuntu-24.04'], 'public').runnerClass, 'Linux standard 4-core x64 (public)');
  assert.equal(runnerInfo(['ubuntu-24.04'], 'public').rate, 0.012);
  assert.equal(runnerInfo(['self-hosted']).runnerClass, 'unknown');
  assert.equal(runnerInfo(['self-hosted']).rate, null);
});

test('attachPullRequests associates Actions runs whose API omits pull_requests', () => {
  const runs = [
    { event: 'pull_request', head_sha: 'abc123', head_branch: 'feature/ci-cost' },
    { event: 'push', head_sha: 'merge456', head_branch: 'integration' },
  ];
  const lookup = new Map([['abc123', [{ number: 1127, head: { ref: 'feature/ci-cost' } }]]]);
  const enriched = attachPullRequests(runs, lookup);
  assert.deepEqual(enriched[0].pull_requests, [{ number: 1127, head: { sha: 'abc123' } }]);
  assert.equal(enriched[1].pull_requests, undefined);
  assert.deepEqual(attachPullRequests(runs, new Map(), 1127)[0].pull_requests, [{ number: 1127, head: { sha: 'abc123' } }]);
});

test('buildReport totals jobs, classifies setup/test time, and isolates added rerun cost', () => {
  const runsWithMergePrAssociation = rawRuns.map(({ run, jobsByAttempt }) => ({
    run: run.event === 'push' ? { ...run, pull_requests: [{ number: 1127, head: { sha: 'abc123' } }] } : run,
    jobsByAttempt,
  }));
  const report = buildReport(runsWithMergePrAssociation);
  assert.equal(report.runs.length, 3);
  assert.equal(report.totals.runnerSeconds, 482);
  assert.equal(report.totals.rerunCost.runnerSeconds, 61);
  assert.equal(report.totals.rerunCost.billedWeightMinutes, 2);
  assert.equal(report.totals.setupVsTest.setupSeconds, 91);
  assert.equal(report.totals.setupVsTest.testSeconds, 391);
  assert.equal(report.totals.perPullRequestHead.length, 2);
  assert.equal(report.totals.perPullRequestTotals.length, 1);
  assert.equal(report.totals.perPullRequestTotals[0].runnerSeconds, 392);
  assert.equal(report.totals.perIntegrationMerge.length, 1);
  assert.equal(report.totals.perIntegrationMerge[0].identity, 'merge456');
  assert.equal(report.totals.perIntegrationMergeTotals[0].runnerSeconds, 90);
  assert.equal(report.totals.topJobs[0].rawRunnerSeconds, 210);
  assert.match(renderMarkdown(report), /Attempts after attempt 1 added 1\.02 runner-min/);
});
