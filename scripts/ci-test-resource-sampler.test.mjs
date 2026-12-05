// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { sampleResources } from './ci-test-resource-sampler.mjs';

const sampler = new URL('./ci-test-resource-sampler.mjs', import.meta.url).pathname;

// Settles with the promise, or rejects after `ms` so a lost stop fails the test
// instead of hanging it.
function within(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

test('a stop during the first procfs scan still ends sampling', async () => {
  let releaseFirstScan;
  const firstScanHeld = new Promise((resolve) => { releaseFirstScan = resolve; });
  let scans = 0;
  const postgresStats = async () => {
    scans += 1;
    if (scans === 1) await firstScanHeld;
    return new Map();
  };
  const stop = new AbortController();
  const sampling = sampleResources(stop.signal, { postgresStats });
  // The command finished while the first scan was still running.
  stop.abort();
  releaseFirstScan();
  // One sample interval is 3 s; a stop that is honoured settles well before it.
  const summary = await within(sampling, 2000, 'sampling');
  assert.equal(summary.samples, 0);
});

function runWrapper(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [sampler, '--', ...args], {
      env: { ...process.env, PDPP_TEST_TIMING: '1', GITHUB_STEP_SUMMARY: '', RUNNER_TEMP: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, output }));
  });
}

test('the wrapper keeps a fast command exit code and settles', async () => {
  const { code, output } = await within(runWrapper([process.execPath, '-e', 'process.exit(3)']), 10_000, 'wrapper');
  assert.equal(code, 3, output);
  assert.match(output, /PDPP_TEST_RESOURCE /);
});

test('the wrapper fails and settles when the command cannot start', async () => {
  const { code, output } = await within(runWrapper(['pdpp-command-that-does-not-exist']), 10_000, 'wrapper');
  assert.equal(code, 1, output);
  assert.match(output, /ENOENT/);
});
