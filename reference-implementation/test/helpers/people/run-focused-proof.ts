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

import { spawn, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { dedicatedPostgresTestUrl } from "../dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "../postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "../postgres-test-urls.ts";

/** The wrapper's own deadline for one proof: provisioning and the file's run. `focused-proofs.ts` bounds the wrapper a little above it. */
export const PROOF_TIMEOUT_MS = 600_000;
const GROUP_EXIT_WAIT_MS = 5_000;

interface ProofChild {
	readonly pid?: number | undefined;
	once(event: "error", listener: (error: Error) => void): void;
	once(event: "close", listener: (code: number | null) => void): void;
	unref(): void;
}
interface ProofDeps {
	readonly spawn: (command: string, args: readonly string[], options: SpawnOptions) => ProofChild;
	readonly signal: (pid: number, signal: NodeJS.Signals) => void;
	readonly schedule: (delayMs: number, fire: () => void) => () => void;
	readonly getDatabaseUrl: typeof dedicatedPostgresTestUrl;
	readonly withDatabase: typeof withTemporaryPostgresDatabase;
	readonly now: () => number;
	readonly platform: NodeJS.Platform;
	readonly report: (message: string) => void;
}

const defaults: ProofDeps = {
	spawn: (command, args, options) => spawn(command, args, options),
	signal: (pid, signal) => { process.kill(pid, signal); },
	schedule: (delayMs, fire) => {
		const timer = setTimeout(fire, delayMs);
		return () => clearTimeout(timer);
	},
	getDatabaseUrl: dedicatedPostgresTestUrl,
	withDatabase: withTemporaryPostgresDatabase,
	now: () => performance.now(),
	platform: process.platform,
	report: (message) => console.error(message),
};

function runFile(file: string, databaseUrl: string | null, deadline: number, deps: ProofDeps): Promise<number> {
	const remaining = Math.ceil(deadline - deps.now());
	const timeoutMessage = "Focused proof reached its 600-second deadline.";
	if (remaining <= 0) {
		deps.report(timeoutMessage);
		return Promise.resolve(1);
	}
	const env = { ...process.env };
	if (databaseUrl) env.PDPP_TEST_POSTGRES_URL = databaseUrl;
	return new Promise((resolve) => {
		let child: ProofChild;
		try {
			// On POSIX a detached child leads a group containing only it and its descendants.
			child = deps.spawn(process.execPath, ["--import", "tsx", "--test", "--test-reporter=tap", file], {
				detached: true, env, stdio: "inherit",
			});
		} catch {
			deps.report("Could not spawn the focused proof.");
			resolve(1);
			return;
		}

		let cancelTimer = () => {};
		let settled = false;
		let stopping = false;
		const finish = (status: number) => {
			if (settled) return;
			settled = true;
			cancelTimer();
			resolve(status);
		};
		const stopChild = (message: string) => {
			if (settled || stopping) return;
			stopping = true;
			cancelTimer();
			deps.report(message);
			const pid = child.pid;
			// A failed spawn has no process group. Never signal PID 0, our own group, or an arbitrary fallback PID.
			if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) {
				finish(1);
				return;
			}
			try {
				deps.signal(-pid, "SIGKILL");
			} catch (error) {
				if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "ESRCH") {
					deps.report("Could not terminate the focused proof process group.");
				}
				child.unref();
				finish(1);
				return;
			}
			if (!settled) {
				cancelTimer = deps.schedule(GROUP_EXIT_WAIT_MS, () => {
					deps.report("Focused proof child exit was not confirmed after the group signal.");
					child.unref();
					finish(1);
				});
			}
		};
		child.once("error", () => stopChild("Could not spawn the focused proof."));
		child.once("close", (code) => finish(stopping ? 1 : (code ?? 1)));
		cancelTimer = deps.schedule(Math.max(0, Math.ceil(deadline - deps.now())), () => stopChild(timeoutMessage));
	});
}

export async function runFocusedProof(file: string, overrides: Partial<ProofDeps> = {}): Promise<number> {
	const deps = { ...defaults, ...overrides };
	const deadline = deps.now() + PROOF_TIMEOUT_MS;
	// Windows detached processes do not provide POSIX process-group signalling.
	if (deps.platform === "win32") {
		deps.report("Focused proofs require POSIX process-group support.");
		return 1;
	}
	const base = deps.getDatabaseUrl(configuredPostgresTestUrl);
	if (!base) return runFile(file, null, deadline, deps);
	const status = await deps.withDatabase(
		{ connectionString: base, databaseName: `pdpp_test_focused_${randomBytes(4).toString("hex")}_1` },
		(databaseUrl) => runFile(file, databaseUrl, deadline, deps),
	);
	return typeof status === "number" ? status : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const file = process.argv[2];
	try {
		if (!file) throw new Error("usage: run-focused-proof.ts <test file>");
		process.exitCode = await runFocusedProof(file);
	} catch {
		// Driver errors can contain connection material; keep the failing phase without printing raw errors.
		console.error(file ? "Focused proof setup or temporary database cleanup failed." : "usage: run-focused-proof.ts <test file>");
		process.exitCode = 1;
	}
}
