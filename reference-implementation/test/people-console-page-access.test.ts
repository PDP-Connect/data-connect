// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const run = promisify(execFile);
const consoleDir = new URL("../../apps/console/", import.meta.url);
const hermetic = new URL("../scripts/hermetic/preload.ts", import.meta.url).href;

// Use the console's own page tests with the reference runner's isolated
// database. Each process loads the console once with the server it started.
// On PostgreSQL each file gets its own database, as each gets its own file on
// SQLite: a page test starts from a new install, not from the people and names
// the file before it left behind.
const postgresUrl = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
for (const file of ["admin-page-access.open.test.ts", "member-page-access.test.ts"]) {
  test(`console page access: ${file}`, async (t) => {
    const runFile = async (databaseUrl?: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.json" };
      if (databaseUrl) env.PDPP_TEST_POSTGRES_URL = databaseUrl;
      // Node otherwise treats this as a recursive run and exits without tests.
      delete env.NODE_TEST_CONTEXT;
      try {
        const { stdout } = await run(process.execPath, [
          "--experimental-test-module-mocks", "--import", "tsx", "--import", hermetic,
          "--import", "../../reference-implementation/vendor/operator-ui/css-stub-register.ts",
          "--test", "--test-reporter=tap", `src/app/(console)/settings/${file}`,
        ], { cwd: consoleDir, env });
        t.diagnostic(stdout.trim());
        assert.match(stdout, /^# pass [1-9]\d*$/m);
        assert.match(stdout, /^# skipped 0$/m);
      } catch (error) {
        const { stdout, stderr } = error as { stdout?: string; stderr?: string };
        t.diagnostic([stdout, stderr].filter(Boolean).join("\n"));
        throw error;
      }
    };
    if (!postgresUrl) {
      await runFile();
      return;
    }
    await withTemporaryPostgresDatabase(
      { connectionString: postgresUrl, databaseName: `pdpp_console_page_${file.replace(/\..*$/u, "").replaceAll("-", "_")}_${process.pid}` },
      runFile,
    );
  });
}
