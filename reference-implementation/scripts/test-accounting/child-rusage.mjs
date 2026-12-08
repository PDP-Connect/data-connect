// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { writeSync } from "node:fs";

// Best-effort per-test-file CPU and peak RSS receipt for CI resource reports.
if (process.env.PDPP_TEST_TIMING === "1" && process.env.PDPP_TEST_FILE) {
  process.once("exit", () => {
    try {
      const usage = process.resourceUsage();
      writeSync(1, `PDPP_TEST_CHILD_RUSAGE ${JSON.stringify({
        file: process.env.PDPP_TEST_FILE,
        userMs: usage.userCPUTime / 1000,
        systemMs: usage.systemCPUTime / 1000,
        maxRssKb: usage.maxRSS,
      })}\n`);
    } catch {
      // Resource reporting must never change a test result.
    }
  });
}
