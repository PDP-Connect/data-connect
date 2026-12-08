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

export function localNodeTestArgs(args, env = process.env) {
  if (
    !args.includes("--test") ||
    args.some((argument) => argument === "--test-concurrency" || argument.startsWith("--test-concurrency="))
  ) {
    return [...args];
  }
  const bounded = [...args];
  bounded.splice(bounded.indexOf("--test") + 1, 0, `--test-concurrency=${testConcurrency(env)}`);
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
