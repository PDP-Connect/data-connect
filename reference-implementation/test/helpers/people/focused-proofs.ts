// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The guard for routes the generic sweep cannot drive. Such a route is proven by a focused test file that registers
 * itself in `server-focused-proofs.json` (route key -> file). The file holds a top-level test titled with the route key
 * (a people-world test; the runner supplies the store) or runs the key through `eachBackend` (one leaf per store).
 *
 * The guard checks what a program can check: the key is a real route, it left every unproven list, the file uses the
 * shared two-person helpers, and a real run of the file passed the leaf for each store the runner configured, not skipped.
 * That the test would fail if the route stopped checking the person is a review question.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PRIVATE_NETWORK_TEST_FILES } from "../../../scripts/run-tests-discovery.ts";
import { PROOF_TIMEOUT_MS } from "./run-focused-proof.ts";

export interface FocusedProofInput {
	registry: Record<string, string>;
	routeKeys: readonly string[];
	/** The unproven lists that name a route unproven on every store, so a proven route cannot stay in one. */
	unproven: readonly Record<string, string>[];
	/**
	 * The list of routes unproven on PostgreSQL only. A proof that runs in the private network has no PostgreSQL leaf (the
	 * loopback-only namespace cannot reach the PostgreSQL listener), so each such route must be named here; any other proof must not be.
	 */
	postgresUnproven?: Record<string, string>;
	/**
	 * `shared` (default): the guard runs the registered files that run on the shards. `private`: it runs only the files that
	 * need the private network, and must itself run inside it (the runner's private-network step does this).
	 */
	scope?: "shared" | "private";
	/** Folder the registry's file names are relative to (the `test/` folder). */
	testDir: URL;
	/** True when the runner supplied a dedicated PostgreSQL listener, so the PostgreSQL leaf must run too. */
	postgresConfigured: boolean;
	/** Files that run only inside a private network namespace (the runner's own step runs them); the guard cannot start them here. */
	privateNetworkFiles?: readonly string[];
	/**
	 * Called after each registered file has run. Each run blocks this process until the file ends, and the runner kills a test
	 * file that writes nothing for 120 seconds; a line per file keeps the wait to one file's run, however many files are registered.
	 */
	progress?: (message: string) => void;
}

/**
 * How long past its own deadline the wrapper may run before the guard gives up on it. The wrapper (`run-focused-proof.ts`)
 * owns the deadline: at `PROOF_TIMEOUT_MS` it kills the file's process group, then drops the database, so the drop is
 * not cut short. This bound is only a backstop for what the wrapper's deadline does not cover (a stalled PostgreSQL
 * during provisioning or the final drop), so the shard fails instead of hanging. It sits above the deadline plus
 * the room the drop needs, so it never pre-empts the wrapper's own cleanup.
 */
export const WRAPPER_BACKSTOP_MS = PROOF_TIMEOUT_MS + 60_000;

const RUN_FOCUSED_PROOF = fileURLToPath(new URL("./run-focused-proof.ts", import.meta.url));

/**
 * Runs one test file in its own process and returns the titles of its top-level leaves that passed, none skipped.
 * With PostgreSQL configured, the file gets its own empty database (the runner does the same for every file), because
 * a people world leaves rows behind and the next file on the same database would be refused at admission.
 */
export function passedLeafTitles(file: URL, spawn: typeof spawnSync = spawnSync): Set<string> {
	// The guard itself runs inside `node --test`, which marks its environment as a test child. A child that inherits the
	// mark runs as a nested file and reports in the parent's binary format, so no TAP line comes back.
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	const run = spawn(process.execPath, ["--import", "tsx", RUN_FOCUSED_PROOF, fileURLToPath(file)], {
		encoding: "utf8",
		env,
		// The wrapper owns the deadline (see `WRAPPER_BACKSTOP_MS`); this is only the backstop above it.
		timeout: WRAPPER_BACKSTOP_MS,
		killSignal: "SIGKILL",
	});
	const stdout = run.stdout ?? "";
	const stderr = run.stderr ?? "";
	if (run.error || run.status !== 0) {
		throw new Error(`${fileURLToPath(file)} must pass:\n${stdout.slice(-2000)}${stderr.slice(-500)}`);
	}
	const titles = new Set<string>();
	for (const line of stdout.split("\n")) {
		// Top-level leaves only: nested subtests are indented and may share a title with another file's leaf.
		const ok = /^ok \d+ - (.*?)(?: # (SKIP|TODO).*)?$/.exec(line);
		if (ok?.[1] && !ok[2]) titles.add(ok[1].trim());
	}
	return titles;
}

/** Returns one message per fault. Empty means every registered proof holds. */
export function focusedProofFaults(
	input: FocusedProofInput,
	passedLeaves: (file: URL) => Set<string> = passedLeafTitles,
): string[] {
	const faults: string[] = [];
	const keysByFile = new Map<string, string[]>();
	const startsWorld = new Set<string>();
	const privateNetwork = new Set<string>();
	const privateFiles = input.privateNetworkFiles ?? PRIVATE_NETWORK_TEST_FILES;
	const scope = input.scope ?? "shared";
	for (const [key, file] of Object.entries(input.registry)) {
		if (!input.routeKeys.includes(key)) {
			faults.push(`${key}: a focused proof names a route the access manifest no longer lists`);
			continue;
		}
		if (input.unproven.some((list) => Object.hasOwn(list, key))) {
			faults.push(`${key}: proven by ${file}, so it leaves every unproven list`);
		}
		// The file-level checks run once per file, not once per route it proves.
		if (!keysByFile.has(file)) {
			const source = readFileSync(new URL(file.replace(/^test\//, ""), input.testDir), "utf8");
			if (/startPeopleWorld/.test(source)) startsWorld.add(file);
			// A file in the runner's private-network list runs only there; a file that starts the loopback sign-in service must be in it.
			// A comment that mentions the service cannot take a file out of the shard run, so the list decides, not the source.
			const inPrivateList = privateFiles.includes(`test/${file.replace(/^test\//, "")}`);
			if (inPrivateList) privateNetwork.add(file);
			else if (/provider-world/.test(source)) {
				faults.push(`${file}: it needs the loopback sign-in service, so list it in PRIVATE_NETWORK_TEST_FILES (scripts/run-tests-discovery.ts)`);
			}
			if (!/startPeopleWorld|eachBackend|personActor|mintReadAuthority/.test(source)) {
				faults.push(`${file}: set up two people with the shared people helpers`);
			}
			if (!/sameRefusal|hashPersonRows|mintReadAuthority|redDrift/.test(source)) {
				faults.push(`${file}: assert with sameRefusal, hashPersonRows or mintReadAuthority`);
			}
			if (/backend\s*[:=]+\s*"(sqlite|postgres)"/.test(source)) {
				faults.push(`${file}: do not pin one backend; the runner supplies both`);
			}
		}
		keysByFile.set(file, [...(keysByFile.get(file) ?? []), key]);
	}
	for (const [file, keys] of keysByFile) {
		for (const key of keys) {
			const namedPostgresGap = Object.hasOwn(input.postgresUnproven ?? {}, key);
			if (privateNetwork.has(file) && !namedPostgresGap) {
				faults.push(`${key}: ${file} runs in the private network, where no PostgreSQL leaf runs, so list the route in unproven.postgres with the reason`);
			}
			if (!privateNetwork.has(file) && namedPostgresGap) {
				faults.push(`${key}: proven by ${file}, so it leaves every unproven list`);
			}
		}
		// The shards cannot start a private-network file, so the private-network step's own guard runs it and checks its leaves.
		if (privateNetwork.has(file) !== (scope === "private")) continue;
		let passed: Set<string>;
		try {
			passed = passedLeaves(new URL(file.replace(/^test\//, ""), input.testDir));
		} catch (error) {
			faults.push(error instanceof Error ? error.message : String(error));
			continue;
		} finally {
			input.progress?.(`focused proof ran: ${file}\n`);
		}
		for (const key of keys) {
			// A test that starts a people world takes its store from the runner, and the file ran here under the same
			// settings, so a passed leaf titled with the route is a pass on the configured store; the other store runs
			// when the runner's PostgreSQL lane runs the file. A test built on eachBackend names each store in its leaf title.
			const stores = input.postgresConfigured && scope === "shared" ? ["SQLite", "PostgreSQL"] : ["SQLite"];
			const perStore = stores.every((store) => passed.has(`${key} (${store})`));
			// A bare title is a per-store proof only when the file starts a people world, which takes its store from the runner.
			if (!(passed.has(key) && startsWorld.has(file)) && !perStore) {
				faults.push(`${file}: no passed, unskipped test titled "${key}" in a file that starts a people world (or "${key} (SQLite)" and "${key} (PostgreSQL)" through eachBackend)`);
			}
		}
	}
	return faults;
}
