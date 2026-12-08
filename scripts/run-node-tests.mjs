// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const DEFAULT_TEST_CONCURRENCY = 2;
const MAX_TEST_CONCURRENCY = 64;

/**
 * Bounds `node --test` to two files at a time, so a developer machine running
 * several suites stays responsive. PDPP_NODE_TEST_CONCURRENCY raises the bound
 * where the machine is dedicated to one suite, such as a CI job.
 */
function testConcurrency(env) {
  const configured = env.PDPP_NODE_TEST_CONCURRENCY;
  if (configured === undefined || configured === "") {
    return DEFAULT_TEST_CONCURRENCY;
  }
  const value = Number(configured);
  if (!/^[1-9][0-9]*$/.test(configured) || value > MAX_TEST_CONCURRENCY) {
    throw new Error(
      `PDPP_NODE_TEST_CONCURRENCY must be a positive integer up to ${MAX_TEST_CONCURRENCY}, got ${JSON.stringify(configured)}`
    );
  }
  return value;
}

/**
 * PDPP_NODE_TEST_SHARD="index/total" runs one slice of the selected files
 * (node's --test-shard), so a CI job can split one suite across runners.
 */
function testShard(env) {
  const configured = env.PDPP_NODE_TEST_SHARD;
  if (configured === undefined || configured === "") {
    return null;
  }
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(configured);
  if (!match || Number(match[1]) > Number(match[2]) || Number(match[2]) > MAX_TEST_CONCURRENCY) {
    throw new Error(`PDPP_NODE_TEST_SHARD must be "index/total" with 1 <= index <= total, got ${JSON.stringify(configured)}`);
  }
  return configured;
}

function hasOption(args, name) {
  return args.some((argument) => argument === name || argument.startsWith(`${name}=`));
}

export function localNodeTestArgs(args, env = process.env) {
  if (!args.includes("--test")) {
    return [...args];
  }
  const added = [];
  if (!hasOption(args, "--test-concurrency")) {
    added.push(`--test-concurrency=${testConcurrency(env)}`);
  }
  const shard = hasOption(args, "--test-shard") ? null : testShard(env);
  if (shard !== null) {
    added.push(`--test-shard=${shard}`);
  }
  const bounded = [...args];
  bounded.splice(bounded.indexOf("--test") + 1, 0, ...added);
  return bounded;
}

function main() {
  const result = spawnSync(process.execPath, localNodeTestArgs(process.argv.slice(2)), { stdio: "inherit" });
  if (result.error) {
    throw result.error;
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return;
  }
  process.exitCode = result.status ?? 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
