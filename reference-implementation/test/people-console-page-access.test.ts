// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const consoleDir = new URL("../../apps/console/", import.meta.url);
const hermetic = new URL("../scripts/hermetic/preload.ts", import.meta.url).pathname;

// Use the console's own page tests with the reference runner's isolated
// database. Each process loads the console once with the server it started.
for (const file of ["admin-page-access.open.test.ts", "member-page-access.test.ts"]) {
  test(`console page access: ${file}`, async (t) => {
    try {
      const { stdout } = await run(process.execPath, [
        "--experimental-test-module-mocks", "--import", "tsx", "--import", hermetic,
        "--import", "../../reference-implementation/vendor/operator-ui/css-stub-register.ts",
        "--test", `src/app/(console)/settings/${file}`,
      ], { cwd: consoleDir, env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.json" } });
      t.diagnostic(stdout.trim());
    } catch (error) {
      const { stdout, stderr } = error as { stdout?: string; stderr?: string };
      t.diagnostic([stdout, stderr].filter(Boolean).join("\n"));
      throw error;
    }
  });
}
