// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { resolve } from "node:path";

export interface TestTimingContext {
  file: string;
  runId: string;
}

/** Return timing identity only in the test-file process, never in its children. */
export function testTimingContext(
  file: string | undefined,
  runId: string | undefined,
  processFile: string | undefined,
  cwd = process.cwd()
): TestTimingContext | undefined {
  if (!file || !runId || !processFile || resolve(cwd, file) !== resolve(cwd, processFile)) {
    return undefined;
  }
  return { file, runId };
}

export function currentTestTimingContext(): TestTimingContext | undefined {
  if (process.env.PDPP_TEST_TIMING !== "1") return undefined;
  return testTimingContext(
    process.env.PDPP_TEST_FILE,
    process.env.PDPP_TEST_TIMING_RUN_ID,
    process.argv[1]
  );
}

/** Timing logs are diagnostic only; a broken stdout must not change test behavior. */
export function writeTestTimingLine(line: string): void {
  try {
    process.stdout.write(line);
  } catch {
    // Best-effort observability must not fail a test or server startup.
  }
}
