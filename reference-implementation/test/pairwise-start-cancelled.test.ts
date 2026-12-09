// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureNativeManifest } from "../server/auth.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { createPairwiseShutdownHandle, type PairwiseShutdownHandle } from "../server/pairwise-as-bindings.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { getDefaultSchedulerStore } from "../server/stores/scheduler-store.ts";
import { PAIRWISE_START_CLEANUP_STILL_RUNNING_MESSAGE, startCleanupOf } from "../server/start-cancellation.ts";
import { buildLogger } from "../server/transport.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";

const CANCELLED = "pairwise identity: start cancelled by shutdown";
const FAILED = "pairwise identity: start failed; what it had opened is closed";

interface Receipt {
	record: Record<string, unknown>;
	message: string;
}

/**
 * A logger the test can read. Both listeners bind to port 0, so the ports are known only from the server's own
 * "listening" lines and from the receipt the cancelled start writes after it has closed what it opened. No port is
 * reserved and released by the test, so nothing else can take one between the start and the checks.
 */
function recordingLogger(onMessage: (message: string) => void = () => undefined) {
	const receipts: Receipt[] = [];
	const base = buildLogger({ quiet: true });
	const record = (...args: unknown[]) => {
		const [first, second] = args;
		const message = typeof first === "string" ? first : typeof second === "string" ? second : "";
		receipts.push({ message, record: typeof first === "object" && first ? (first as Record<string, unknown>) : {} });
		onMessage(message);
	};
	const logger = Object.assign(Object.create(base), { info: record, warn: record });
	return {
		cancelled: () => receipts.find((receipt) => receipt.message === CANCELLED),
		failed: () => receipts.find((receipt) => receipt.message === FAILED),
		logger,
		messages: () => receipts.map((receipt) => receipt.message),
		receipts: () => receipts,
	};
}

/**
 * Every listener the start opens, seen as it starts listening, so the test can read each one's own state afterwards.
 * Probing a port over TCP would race other processes on the machine, which can take a port the moment it is freed.
 */
function trackListeners(onListening: (count: number) => void = () => undefined) {
	const servers = new Set<net.Server>();
	const original = net.Server.prototype.listen;
	net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
		servers.add(this);
		this.once("listening", () => onListening(servers.size));
		return (original as (...a: unknown[]) => net.Server).apply(this, args);
	} as typeof net.Server.prototype.listen;
	return {
		restore: () => {
			net.Server.prototype.listen = original;
		},
		servers,
	};
}

async function startCancelled(options: {
	/** What the host does with a failed start's error before it closes storage; by default it waits for the clean-up. */
	beforeStorageClose?: (error: unknown) => Promise<void>;
	logger: unknown;
	onListening?: (count: number) => void;
	pairwiseShutdown: PairwiseShutdownHandle;
	serverOpts?: Record<string, unknown>;
}): Promise<{ error: unknown; listeners: Set<net.Server> }> {
	const dir = mkdtempSync(join(tmpdir(), "pairwise-start-cancelled-"));
	const tracked = trackListeners(options.onListening);
	try {
		const outcome = await startServer({
			asPort: 0,
			dbPath: join(dir, "pdpp.sqlite"),
			logger: options.logger,
			pairwiseShutdown: options.pairwiseShutdown,
			preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
			quiet: true,
			reconcilePolyfillManifests: false,
			rsPort: 0,
			startClientEventDeliveryWorker: false,
			...TEST_INTROSPECTION_SERVER_OPTS,
		...options.serverOpts,
		} as Parameters<typeof startServer>[0]).then(
			async (server) => {
				// A start that was not cancelled is shut down here so the test process can end; it fails the assertions.
				await closeTestServer(server);
				return { error: undefined, listeners: tracked.servers };
			},
			async (error: unknown) => {
				// The host's rule for a failed start: wait for its clean-up before storage is closed under it.
				await (options.beforeStorageClose ?? (async (failure) => void (await startCleanupOf(failure))))(error);
				return { error, listeners: tracked.servers };
			}
		);
		return outcome;
	} finally {
		tracked.restore();
		configureNativeManifest(null);
		await closePostgresStorage();
		closeDb();
		rmSync(dir, { force: true, recursive: true });
	}
}

function assertNoneListening(listeners: Set<net.Server>, expected: number) {
	assert.equal(listeners.size, expected, `the start opened ${expected} listener(s)`);
	for (const listener of listeners) assert.equal(listener.listening, false, "a listener the start opened is closed");
}

function closedPorts(receipt: Receipt | undefined): { as?: number; rs?: number } {
	return (receipt?.record.closed ?? {}) as { as?: number; rs?: number };
}

// A shutdown that arrives after the AS has bound must stop the start wherever it lands: leaving the AS listening with
// no identity context, going on to build the RS, or reporting the server ready after an abort would serve token checks
// that cannot carry the app handles.
test("a shutdown before the identity step stops the start and leaves neither listener serving", async () => {
	const handle = createPairwiseShutdownHandle();
	handle.abort("shutdown");
	const log = recordingLogger();
	const { error, listeners } = await startCancelled({ logger: log.logger, pairwiseShutdown: handle });
	assert.match(String((error as Error | undefined)?.message), /pairwise/iu, "the start fails as a cancelled start");
	const { as, rs } = closedPorts(log.cancelled());
	assert.equal(typeof as, "number", "the receipt names the AS listener it closed");
	assert.equal(rs, undefined, "the RS was never bound");
	assertNoneListening(listeners, 1);
	assert.equal(log.messages().includes("resource server listening"), false, "the RS never reported listening");
});

test("a shutdown while the identity state is being prepared stops the start and closes the AS listener", async () => {
	const real = createPairwiseShutdownHandle();
	// The abort lands while the tracked preparation is awaited: the first piece of work handed to track starts it.
	const handle: PairwiseShutdownHandle = {
		abort: (reason) => real.abort(reason),
		drain: (ms) => real.drain(ms),
		settled: () => real.settled(),
		signal: real.signal,
		track: (work) => {
			real.abort("shutdown");
			return real.track(work);
		},
	};
	const log = recordingLogger();
	const { error, listeners } = await startCancelled({ logger: log.logger, pairwiseShutdown: handle });
	assert.match(String((error as Error | undefined)?.message), /pairwise/iu);
	const { as, rs } = closedPorts(log.cancelled());
	assert.equal(typeof as, "number");
	assert.equal(rs, undefined, "the RS was never bound");
	assertNoneListening(listeners, 1);
	assert.equal(log.messages().includes("resource server listening"), false, "the RS never reported listening");
});

test("a shutdown between the two listeners stops the start before the RS is bound", async () => {
	const handle = createPairwiseShutdownHandle();
	const log = recordingLogger((message) => {
		if (message === "authorization server listening") handle.abort("shutdown");
	});
	const { error, listeners } = await startCancelled({ logger: log.logger, pairwiseShutdown: handle });
	assert.match(String((error as Error | undefined)?.message), /pairwise/iu);
	const { as, rs } = closedPorts(log.cancelled());
	assert.equal(typeof as, "number");
	assert.equal(rs, undefined, "the RS was never bound");
	assertNoneListening(listeners, 1);
	assert.equal(log.messages().includes("resource server listening"), false, "the RS never reported listening");
});

test("a shutdown after the RS has bound closes both listeners and never reports the server ready", async () => {
	const handle = createPairwiseShutdownHandle();
	const log = recordingLogger((message) => {
		if (message === "resource server listening") handle.abort("shutdown");
	});
	const { error, listeners } = await startCancelled({ logger: log.logger, pairwiseShutdown: handle });
	assert.match(String((error as Error | undefined)?.message), /pairwise/iu, "startServer did not return a server");
	const { as, rs } = closedPorts(log.cancelled());
	assert.equal(typeof as, "number");
	assert.equal(typeof rs, "number", "the receipt names the RS listener it closed too");
	assertNoneListening(listeners, 2);
});

// The resource server's own listener is tracked the moment it is bound, and a shutdown that arrived during the bind
// stops the start there, before the lease promotion (an unrelated await) runs on a listener that is already closing.
test("a shutdown during the resource server bind stops the start before the next step runs", async () => {
	const handle = createPairwiseShutdownHandle();
	const log = recordingLogger();
	const { error, listeners } = await startCancelled({
		logger: log.logger,
		onListening: (count) => {
			if (count === 2) handle.abort("shutdown");
		},
		pairwiseShutdown: handle,
	});
	assert.match(String((error as Error | undefined)?.message), /pairwise/iu);
	const { as, rs } = closedPorts(log.cancelled());
	assert.equal(typeof as, "number");
	assert.equal(typeof rs, "number");
	assert.match(String(log.cancelled()?.record.phase), /resource server bind/u, "cancelled where the bind ended, not later");
	assertNoneListening(listeners, 2);
	assert.equal(log.messages().includes("resource server listening"), false, "no work ran after the cancelled bind");
});

// The guarantee is the start's, not each await's. The reconciliation seam below is the start's last await
// (`awaitStartupBackfill`): shutdown begins there, after every earlier check has passed, and the start must still
// reject with nothing left listening. The receipt names the final check, so a shutdown that landed at an earlier
// check would fail this test rather than pass it for another reason.
test("a shutdown during the last start-up await rejects the start and leaves nothing listening", async () => {
	const handle = createPairwiseShutdownHandle();
	// The scheduler's schedule read is the only I/O between the last early check and the wait on the reconciliation.
	// The test gives it an empty list, so once it returns the start has only promise continuations left: they all run
	// before the next turn of the event loop. The abort is queued for that turn (setImmediate, not a timer), so it
	// lands after the last early check has passed and while the start waits on the reconciliation, which is held
	// until the abort has happened. No wait depends on how fast the machine is.
	let aborted: () => void = () => undefined;
	const abortHappened = new Promise<void>((resolve) => {
		aborted = resolve;
	});
	const store = getDefaultSchedulerStore();
	const originalListSchedules = store.listSchedules;
	store.listSchedules = (() => {
		setImmediate(() => {
			handle.abort("shutdown");
			aborted();
		});
		return [];
	}) as typeof store.listSchedules;
	const log = recordingLogger();
	let outcome: Awaited<ReturnType<typeof startCancelled>>;
	try {
		outcome = await startCancelled({
			logger: log.logger,
			pairwiseShutdown: handle,
			serverOpts: {
				awaitStartupBackfill: true,
				reconcilePolyfillManifestsImpl: async () => {
					await abortHappened;
					return { scanned: 0 };
				},
			},
		});
	} finally {
		store.listSchedules = originalListSchedules;
	}
	const { error, listeners } = outcome;
	assert.match(String((error as Error | undefined)?.message), /pairwise identity: start cancelled by shutdown \(start complete\)/u);
	const { as, rs } = closedPorts(log.cancelled());
	assert.equal(typeof as, "number");
	assert.equal(typeof rs, "number");
	assert.equal(log.cancelled()?.record.phase, "start complete");
	assertNoneListening(listeners, 2);
});

// A bind that fails is a failed start like any other: the listener already open is closed and the bind's own error is
// rethrown. The port is held by the test, so the failure is deterministic.
test("a resource server bind that is refused closes the authorization server listener and rethrows the bind's error", async () => {
	const blocker = net.createServer();
	await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
	const heldPort = (blocker.address() as net.AddressInfo).port;
	try {
		const handle = createPairwiseShutdownHandle();
		const log = recordingLogger();
		const { error, listeners } = await startCancelled({
			logger: log.logger,
			pairwiseShutdown: handle,
			serverOpts: { bindHost: "127.0.0.1", rsPort: heldPort },
		});
		assert.equal((error as NodeJS.ErrnoException | undefined)?.code, "EADDRINUSE");
		assert.ok(log.failed(), "the failed start is logged");
		assert.equal(typeof closedPorts(log.failed()).as, "number");
		assert.equal(closedPorts(log.failed()).rs, undefined, "the refused bind owned nothing");
		assert.equal(log.messages().includes("resource server listening"), false, "no readiness after a refused bind");
		for (const listener of listeners) {
			if (listener !== blocker) assert.equal(listener.listening, false, "the AS listener is closed");
		}
	} finally {
		await new Promise<void>((resolve) => blocker.close(() => resolve()));
	}
});

// A reachability service the caller passed in is the caller's to close. The start registers nothing for it, so the
// receipt never says it released a service it did not touch.
test("a shutdown after the RS has bound leaves a caller-owned reachability service alone and does not report releasing it", async () => {
	const handle = createPairwiseShutdownHandle();
	const log = recordingLogger((message) => {
		if (message === "resource server listening") handle.abort("shutdown");
	});
	let shutdowns = 0;
	const service = {
		capabilities: () => ({}),
		publishedOrigins: () => [],
		mayCarryOutsideRequests: () => false,
		reconcileAfterRestart: async () => ({ confirmed: [], unconfirmed: [] }),
		shutdown: async () => {
			shutdowns += 1;
		},
	};
	const { error, listeners } = await startCancelled({
		logger: log.logger,
		pairwiseShutdown: handle,
		serverOpts: { reachability: { service, usage: () => ({ kind: "attached" }) } },
	});
	assert.match(String((error as Error | undefined)?.message), /pairwise/iu);
	assertNoneListening(listeners, 2);
	assert.equal(shutdowns, 0, "the caller's service was not shut down");
	assert.equal((log.cancelled()?.record.released as string[] | undefined)?.includes("reachability"), false);
});

// The host's own pairwise handle is drained when the start fails, so the start does not reject while a backfill retry
// is still writing. The refused RS bind is a real failed start after the AS listener has bound.
test("a failed start drains the pairwise work before it rejects", async () => {
	const blocker = net.createServer();
	await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
	const heldPort = (blocker.address() as net.AddressInfo).port;
	try {
		const real = createPairwiseShutdownHandle();
		let drains = 0;
		const handle: PairwiseShutdownHandle = {
			abort: (reason) => real.abort(reason),
			drain: (ms) => {
				drains += 1;
				return real.drain(ms);
			},
			settled: () => real.settled(),
			signal: real.signal,
			track: (work) => real.track(work),
		};
		const log = recordingLogger();
		const { error } = await startCancelled({
			logger: log.logger,
			pairwiseShutdown: handle,
			serverOpts: { bindHost: "127.0.0.1", rsPort: heldPort },
		});
		assert.equal((error as NodeJS.ErrnoException | undefined)?.code, "EADDRINUSE");
		assert.equal(drains, 1, "the failed start drained the pairwise work once");
	} finally {
		await new Promise<void>((resolve) => blocker.close(() => resolve()));
	}
});

// A tracked write that ignores the abort outlasts every deadline. The start still rejects with its own error, the
// receipt says the clean-up is still running (it does not claim the write stopped), and the error carries a promise
// that settles only when the write has. A host that closes storage waits for it first.
test("a write that ignores the abort past the deadlines is reported as still running, and the host waits for it before closing storage", async () => {
	const blocker = net.createServer();
	await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
	const heldPort = (blocker.address() as net.AddressInfo).port;
	try {
		const handle = createPairwiseShutdownHandle();
		let finishWrite: () => void = () => undefined;
		let writeFinished = false;
		void handle.track(
			new Promise<void>((resolve) => {
				finishWrite = () => {
					writeFinished = true;
					resolve();
				};
			})
		);
		const log = recordingLogger();
		let waitedForWrite = false;
		const { error } = await startCancelled({
			beforeStorageClose: async (failure) => {
				const cleanup = startCleanupOf(failure);
				assert.ok(cleanup, "the failed start's error carries the clean-up promise");
				let settled = false;
				void cleanup.then(() => {
					settled = true;
				});
				for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
				assert.equal(settled, false, "the clean-up is still running while the write ignores the abort");
				assert.equal(writeFinished, false);
				finishWrite();
				await cleanup;
				waitedForWrite = writeFinished;
			},
			logger: log.logger,
			pairwiseShutdown: handle,
			serverOpts: { bindHost: "127.0.0.1", rsPort: heldPort, startCleanupDeadlineMs: 20 },
		});
		assert.equal((error as NodeJS.ErrnoException | undefined)?.code, "EADDRINUSE", "the original error is the rejection");
		assert.equal(waitedForWrite, true, "the host saw the write finish before storage was closed");
		const receipt = log.receipts().find((entry) => entry.message === PAIRWISE_START_CLEANUP_STILL_RUNNING_MESSAGE);
		assert.ok(receipt, "the summary says the clean-up is still running");
		assert.deepEqual(receipt?.record.stillRunning, ["pairwise work"]);
		assert.deepEqual(receipt?.record.failed, [{ code: "timeout", what: "pairwise work" }]);
	} finally {
		await new Promise<void>((resolve) => blocker.close(() => resolve()));
	}
});

/**
 * A relationship-key index maintainer whose first pass holds a resource (a pooled connection, in the real one) until it
 * is stopped, and that counts what it was asked to do. The same fake stands in for either backend's maintainer.
 */
function fakeRelationKeyIndexMaintainer() {
	const state = { firstPassCalls: 0, held: false, stopCalls: 0 };
	let markStarted: () => void = () => undefined;
	const passStarted = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	let release: () => void = () => undefined;
	let running: Promise<void> | null = null;
	const maintainer = {
		async checkManifests() {},
		runAfterStart() {
			state.firstPassCalls += 1;
			state.held = true;
			running = new Promise<void>((resolve) => {
				release = resolve;
			}).then(() => {
				state.held = false;
			});
			markStarted();
			return running;
		},
		async stop() {
			state.stopCalls += 1;
			release();
			await running;
		},
	};
	const factory = (() => maintainer) as unknown as NonNullable<
		NonNullable<Parameters<typeof startServer>[0]>["relationKeyIndexMaintainers"]
	>["sqlite"];
	return { factory, maintainer, passStarted, state };
}

/**
 * The schedule list is read early in the start (admitted-work invalidation) and again when the scheduler starts; only
 * the read that starts the scheduler comes after the first relationship-key index pass can have begun.
 */
function readsSchedulesToStartTheScheduler(): boolean {
	return new Error().stack?.includes("buildConnectors") === true;
}

// The first relationship-key index pass starts as soon as manifest reconciliation settles, which is before the
// scheduler starts. A start that fails at the scheduler therefore has a pass in flight holding a pooled connection, and
// it must stop it and wait for it before it rejects, or storage is closed under it.
test("a start that fails at the scheduler stops the relationship-key index first pass and waits for it", async () => {
	const fake = fakeRelationKeyIndexMaintainer();
	const store = getDefaultSchedulerStore();
	const originalListSchedules = store.listSchedules;
	store.listSchedules = (async () => {
		if (!readsSchedulesToStartTheScheduler()) {
			return [];
		}
		await fake.passStarted;
		throw new Error("the scheduler could not start");
	}) as unknown as typeof store.listSchedules;
	const log = recordingLogger();
	let heldWhenTheStartRejected: boolean | undefined;
	try {
		const { error } = await startCancelled({
			beforeStorageClose: async (failure) => {
				heldWhenTheStartRejected = fake.state.held;
				await startCleanupOf(failure);
			},
			logger: log.logger,
			pairwiseShutdown: createPairwiseShutdownHandle(),
			serverOpts: { relationKeyIndexMaintainers: { postgres: fake.factory, sqlite: fake.factory } },
		});
		assert.match(String((error as Error | undefined)?.message), /the scheduler could not start/u);
		assert.equal(fake.state.firstPassCalls, 1, "the first pass was in flight when the start failed");
		assert.equal(heldWhenTheStartRejected, false, "the start rejected while the first pass still held its resource");
		assert.ok(fake.state.stopCalls >= 1, "the failed start stopped the maintainer");
	} finally {
		store.listSchedules = originalListSchedules;
		await fake.maintainer.stop();
	}
});

// A shutdown that arrives while the first pass is waiting for manifest reconciliation must mean the pass never runs,
// even though the reconciliation settles later.
test("a shutdown while the first relationship-key index pass waits for manifest reconciliation means it never runs", async () => {
	const fake = fakeRelationKeyIndexMaintainer();
	const handle = createPairwiseShutdownHandle();
	let releaseReconciliation: () => void = () => undefined;
	const reconciliationHeld = new Promise<void>((resolve) => {
		releaseReconciliation = resolve;
	});
	let reconciliationStarted = false;
	let markReconciliationStarted: () => void = () => undefined;
	const reconciliationUnderWay = new Promise<void>((resolve) => {
		markReconciliationStarted = resolve;
	});
	const store = getDefaultSchedulerStore();
	const originalListSchedules = store.listSchedules;
	store.listSchedules = (async () => {
		if (readsSchedulesToStartTheScheduler()) {
			// The shutdown lands while the reconciliation, which the first pass waits for, is held.
			await reconciliationUnderWay;
			handle.abort("shutdown");
		}
		return [];
	}) as unknown as typeof store.listSchedules;
	const log = recordingLogger();
	try {
		const { error } = await startCancelled({
			logger: log.logger,
			pairwiseShutdown: handle,
			serverOpts: {
				reconcilePolyfillManifestsImpl: async () => {
					reconciliationStarted = true;
					markReconciliationStarted();
					await reconciliationHeld;
					return { scanned: 0 };
				},
				relationKeyIndexMaintainers: { postgres: fake.factory, sqlite: fake.factory },
			},
		});
		assert.match(String((error as Error | undefined)?.message), /start cancelled by shutdown \(scheduler start\)/u);
		assert.equal(reconciliationStarted, true, "the reconciliation was under way when the start was cancelled");
		releaseReconciliation();
		for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(fake.state.firstPassCalls, 0, "the first pass ran after the start was cancelled");
	} finally {
		store.listSchedules = originalListSchedules;
		releaseReconciliation();
		await fake.maintainer.stop();
	}
});
