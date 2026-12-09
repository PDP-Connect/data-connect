// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs one focused-proof test file the way the runner does: in its own process, on its own empty PostgreSQL database.
 * The guard in `focused-proofs.ts` runs every registered file inside the guard test's own process tree. Those files all
 * start people worlds on the database the runner handed them, and a world leaves rows behind, so the second file to
 * start on one shared database is refused at admission. Here each file gets a new database, then the database is dropped.
 *
 * Usage: node --import tsx run-focused-proof.ts <test file>. Prints the file's TAP report and exits with its status.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dedicatedPostgresTestUrl } from "../dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "../postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "../postgres-test-urls.ts";

const file = process.argv[2];
if (!file) throw new Error("usage: run-focused-proof.ts <test file>");

function runFile(databaseUrl: string | null): Promise<number> {
	const env = { ...process.env };
	if (databaseUrl) env.PDPP_TEST_POSTGRES_URL = databaseUrl;
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-reporter=tap", file as string], {
			env,
			stdio: "inherit",
		});
		child.on("exit", (code) => resolve(code ?? 1));
	});
}

const base = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
let status: number;
if (base) {
	status = (await withTemporaryPostgresDatabase(
		{ connectionString: base, databaseName: `pdpp_test_focused_${randomBytes(4).toString("hex")}_1` },
		(databaseUrl) => runFile(databaseUrl),
	)) as number;
} else {
	status = await runFile(null);
}
process.exit(status);
