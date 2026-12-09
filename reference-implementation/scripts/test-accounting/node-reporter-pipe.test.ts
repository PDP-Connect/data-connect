// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ACCOUNTING_REPORTER_FD } from "../child-process-output.ts";
import { fileResultFromClose, superviseFileChild } from "../file-outcome.ts";
import { structuredNodeSummary, StructuredSummaryError } from "./receipt.ts";

test("the canonical reporter uses a separate pipe from ordinary child diagnostics", async () => {
  const reporter = fileURLToPath(new URL("./node-reporter-pipe.ts", import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [
    "--test-isolation=none",
    `--test-reporter=${reporter}`,
    "--input-type=module",
    "-e",
    `
      import test from "node:test";
      test("ordinary fixture passed", () => {
        process.stdout.write("opaque stdout diagnostic\\n");
        process.stderr.write("opaque stderr diagnostic\\n");
      });
    `,
  ], { detached: true, env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
  const reporterPipe = child.stdio[ACCOUNTING_REPORTER_FD];
  assert.ok(reporterPipe instanceof Readable);
  let stdout = "";
  let stderr = "";
  let reporterText = "";
  child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  reporterPipe.on("data", (chunk) => { reporterText += String(chunk); });

  const outcome = await superviseFileChild({
    child,
    filePath: "in-memory reporter test",
    hardDeadlineMs: 15_000,
    idleBudgetMs: 5_000,
    reporterPipe,
  });
  assert.equal(outcome.exitCode, 0);
  assert.match(stdout, /opaque stdout diagnostic/);
  assert.match(stderr, /opaque stderr diagnostic/);
  assert.match(reporterText, /ordinary fixture passed/);
  assert.doesNotMatch(outcome.output, /opaque .* diagnostic/);
  assert.ok(outcome.accountingOutput, "the reported tests came from the parent-owned pipe");
  assert.doesNotMatch(outcome.accountingOutput, /opaque .* diagnostic/);
  const summary = structuredNodeSummary(outcome.accountingOutput);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 0);
});

test("ordinary output cannot stand in for a missing reporter", async () => {
  const outcome = await fileResultFromClose({
    accountingOutput: "",
    code: 0,
    durationMs: 1,
    filePath: "in-memory quiet reporter",
    hardDeadlineMs: 15_000,
    idleBudgetMs: 5_000,
    output: "opaque diagnostic only\n",
    signal: null,
    timeoutReason: undefined,
  });
  assert.equal(outcome.accountingOutput, "");
  assert.doesNotMatch(outcome.output, /opaque diagnostic only/);
  assert.throws(() => structuredNodeSummary(outcome.accountingOutput ?? ""), (error) =>
    error instanceof StructuredSummaryError && error.kind === "malformed-events"
  );
});
