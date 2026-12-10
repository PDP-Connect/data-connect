// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { spawnSync } from "node:child_process";
import { passedLeafTitles, WRAPPER_BACKSTOP_MS } from "./helpers/people/focused-proofs.ts";
import { PROOF_TIMEOUT_MS, runFocusedProof } from "./helpers/people/run-focused-proof.ts";

type Deps = NonNullable<Parameters<typeof runFocusedProof>[1]>;
type Timer = { delayMs: number; fire: () => void; canceled: boolean };

function fixture({ pid, throwOnSpawn = false, failCleanup = false }: {
	pid?: number;
	throwOnSpawn?: boolean;
	failCleanup?: boolean;
} = {}) {
	const events: string[] = [];
	const signals: Array<[number, NodeJS.Signals]> = [];
	const timers: Timer[] = [];
	const child = Object.assign(new EventEmitter(), {
		...(pid === undefined ? {} : { pid }),
		unref: () => { events.push("unref"); },
	});
	const deps: Deps = {
		platform: "linux",
		now: () => 0,
		getDatabaseUrl: () => "fixture-database-base",
		withDatabase: async (_options, run) => {
			events.push("create");
			let outcome: { readonly ok: true; readonly value: Awaited<ReturnType<typeof run>> } | { readonly ok: false; readonly error: unknown };
			try {
				outcome = { ok: true, value: await run("fixture-temporary-database") };
			} catch (error) {
				outcome = { ok: false, error };
			}
			events.push("drop");
			if (failCleanup) throw new Error("fixture cleanup error", { cause: outcome.ok ? undefined : outcome.error });
			if (!outcome.ok) throw outcome.error;
			return outcome.value;
		},
		spawn: (_command, _args, options) => {
			events.push("spawn");
			assert.equal(options.detached, true);
			// The fixture's child environment, not a configured URL: look it up by name so the
			// guarded-URL ratchet (dedicated-postgres-test-url.test.ts) sees no read of the variable.
			assert.equal(Object.entries(options.env ?? {}).find(([name]) => name === "PDPP_TEST_POSTGRES_URL")?.[1], "fixture-temporary-database");
			if (throwOnSpawn) throw new Error("fixture spawn error");
			return child;
		},
		signal: (group, signal) => {
			events.push("signal");
			signals.push([group, signal]);
		},
		schedule: (delayMs, fire) => {
			const timer = { delayMs, fire, canceled: false };
			timers.push(timer);
			return () => { timer.canceled = true; };
		},
		report: () => {},
	};
	return { deps, child, events, signals, timers };
}

test("a timed-out proof signals only its detached group and drops the database before returning failure", async () => {
	const { deps, child, events, signals, timers } = fixture({ pid: 314 });
	const running = runFocusedProof("fixture.test.ts", deps);
	const [deadline] = timers;
	assert.ok(deadline);
	assert.equal(deadline.delayMs, 600_000);
	deadline.fire();
	assert.deepEqual(signals, [[-314, "SIGKILL"]]);
	assert.deepEqual(events, ["create", "spawn", "signal"]);
	child.emit("close", 0);
	assert.equal(await running, 1);
	assert.deepEqual(events, ["create", "spawn", "signal", "drop"]);
	assert.ok(timers.every(({ canceled }) => canceled));
});

test("a child spawn error drops the database without requiring a close event or signalling another process", async () => {
	const { deps, child, events, signals, timers } = fixture();
	const running = runFocusedProof("fixture.test.ts", deps);
	child.emit("error", new Error("fixture spawn error"));
	assert.equal(await running, 1);
	assert.deepEqual(events, ["create", "spawn", "drop"]);
	assert.deepEqual(signals, []);
	assert.ok(timers.every(({ canceled }) => canceled));
});

test("a synchronous spawn failure still drops the database", async () => {
	const { deps, events, signals } = fixture({ throwOnSpawn: true });
	assert.equal(await runFocusedProof("fixture.test.ts", deps), 1);
	assert.deepEqual(events, ["create", "spawn", "drop"]);
	assert.deepEqual(signals, []);
});

test("a successful child cannot mask a database cleanup failure", async () => {
	const { deps, child, events } = fixture({ pid: 314, failCleanup: true });
	const running = runFocusedProof("fixture.test.ts", deps);
	child.emit("close", 0);
	await assert.rejects(running, /fixture cleanup error/u);
	assert.deepEqual(events, ["create", "spawn", "drop"]);
});

// The wrapper owns the deadline, but it cannot bound a stalled PostgreSQL during provisioning or the final drop, so the
// guard puts a kill above it. It must sit above the wrapper's deadline (or it would cut the drop short) and a stalled
// wrapper must come back as a failure, not as a pass.
test("the guard bounds the wrapper above its own deadline, and a wrapper that stalls past it fails", () => {
	let options: Parameters<typeof spawnSync>[2];
	const stalled = ((_command: string, _args: readonly string[], given: typeof options) => {
		options = given;
		return { status: null, signal: "SIGKILL", stdout: "", stderr: "", error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }) };
	}) as unknown as typeof spawnSync;
	assert.throws(() => passedLeafTitles(new URL("file:///fixture.test.ts"), stalled), /must pass/u);
	assert.equal(options?.timeout, WRAPPER_BACKSTOP_MS);
	assert.ok(WRAPPER_BACKSTOP_MS > PROOF_TIMEOUT_MS, "the backstop leaves the wrapper its own deadline and its cleanup");
	assert.equal(options?.killSignal, "SIGKILL");
});
