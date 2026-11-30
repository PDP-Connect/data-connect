// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { localNodeTestArgs } from "../../scripts/run-node-tests.mjs";

const skipList = JSON.parse(readFileSync(new URL("./test-skip-list.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const filePatterns = args.filter((argument) => argument.includes(".test."));
const nodeArgs = args.filter((argument) => !argument.includes(".test."));
const files = [...new Set(filePatterns.flatMap((pattern) => {
  const literal = resolve(process.cwd(), pattern);
  return existsSync(literal) ? [pattern] : globSync(pattern, { cwd: process.cwd() });
}))].sort();
if (files.length === 0) throw new Error(`No console test files matched: ${filePatterns.join(", ")}`);
const selected = files.flatMap((file) => {
  const reason = skipList[file];
  if (!reason) return [file.replace(/\[([^\]]+)\]/g, (_, name) => `[[]${name}[]]`)];
  console.error(`Skipped ${file}: ${reason}`);
  return [];
});

if (selected.length === 0) {
  console.log("All matched console test files were skipped.");
  process.exitCode = 0;
} else {
  const result = spawnSync(process.execPath, localNodeTestArgs([...nodeArgs, ...selected]), { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.signal) {
    process.kill(process.pid, result.signal);
  } else {
    process.exitCode = result.status ?? 1;
  }
}
