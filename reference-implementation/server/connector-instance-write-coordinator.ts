// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

const DEFAULT_ACTIVE_LIMIT = 4;
const DEFAULT_QUEUE_LIMIT = 16;
const DEFAULT_LOCK_WAIT_MS = 2000;
const DEFAULT_SLOW_HOLD_LOG_MS = 1000;
// Saving records goes before index upkeep (see `WriteOptions.background`). A record being saved waits this
// long for an upkeep step that already holds the gate; an upkeep step needs this much quiet after the last
// record save, but never waits more than the max.
const DEFAULT_BACKGROUND_WAIT_MS = 30_000;
const DEFAULT_BACKGROUND_QUIET_MS = 1500;
const DEFAULT_BACKGROUND_MAX_DEFER_MS = 20_000;
// The longest a write may hold the gate, counted from its admission (waiting for a slot has its own bound). Past it the write is stalled: it is cancelled where it can be, every
// waiter is refused with a code of its own (not busy), and the gate stays with the writer until the writer
// settles. See `ConnectorInstanceStalledError`.
const DEFAULT_HOLD_LIMIT_MS = 1_200_000;

/** Why a writer was refused. Only a gate that a live writer holds answers busy. */
export type AdmissionRefusalReason = "gate_held" | "queue_full";

/**
 * A write was refused because the per-source gate (or the global writer slots) is held by a writer that is
 * still within its hold limit: saving is queued behind other saving, and waiting always ends. A client may
 * wait for this without an attempt bound. Anything that is not a held gate must not use this class.
 */
export class ConnectorInstanceAdmissionError extends Error {
  readonly code = "connector_instance_busy";
  readonly reason: AdmissionRefusalReason;

  constructor(reason: AdmissionRefusalReason = "gate_held") {
    super("connector-instance writer admission is saturated");
    this.name = "ConnectorInstanceAdmissionError";
    this.reason = reason;
  }
}

/**
 * A write was refused because the writer that holds the gate has held it past the hold limit
 * (`PDPP_INGEST_WRITE_HOLD_LIMIT_MS`) and has not settled. Waiting does not end on its own, so this is a
 * different code from busy and a client must keep an attempt bound for it.
 */
export class ConnectorInstanceStalledError extends Error {
  readonly code = "connector_instance_storage_stalled";
  /**
   * What is known about the write's own transaction. `rolled_back`: it was cancelled before its COMMIT was sent,
   * so nothing it did is saved. `unknown`: the cancel arrived with COMMIT already sent; the database may have
   * committed it, and a closed connection cannot say. The code never claims "not saved": a client that gets it
   * replays the same write, which must converge (see `withPostgresTransaction`).
   */
  readonly outcome: CommitOutcome;

  constructor(options?: ErrorOptions & { outcome?: CommitOutcome }) {
    super(
      options?.outcome === "unknown"
        ? "connector-instance write was cancelled with its commit in flight; whether it committed is not known"
        : "connector-instance write has held the gate past its limit and has not finished",
      options
    );
    this.name = "ConnectorInstanceStalledError";
    this.outcome = options?.outcome ?? "rolled_back";
  }
}

export type CommitOutcome = "rolled_back" | "unknown";

/** A timer setting that cannot be used as given. Refused: it is never clamped, shortened or replaced by a default. */
export class ConnectorInstanceWriteSettingsError extends Error {
  readonly code = "connector_instance_write_settings_invalid";

  constructor(message: string) {
    super(message);
    this.name = "ConnectorInstanceWriteSettingsError";
  }
}

/**
 * A storage lock that is not the writer gate (for example a row lock on a shared blob) stayed taken past its
 * wait. The wait may or may not end, so it is a retryable storage failure with its own code, never busy.
 */
export class StorageLockTimeoutError extends Error {
  readonly code = "storage_lock_timeout";

  constructor(options?: ErrorOptions) {
    super("a storage lock stayed taken past its wait", options);
    this.name = "StorageLockTimeoutError";
  }
}

/**
 * This shape is exported for type propagation only. Construction is private:
 * re-entry is accepted only when the capability token is still live in the
 * module-private registry below.
 */
export interface ConnectorInstanceWriteOwnership {
  readonly connectorInstanceId: string;
  readonly token: symbol;
}

interface Waiter {
  /** Index upkeep, which hands the gate to any waiting record save first. */
  readonly background: boolean;
  /** When the writer first asked for the gate. Upkeep ages from here, not from when it joined the queue. */
  readonly requestedAt: number;
  readonly reject: (error: Error) => void;
  readonly resolve: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** The writer that currently holds a per-source gate, and whether it has outlived the hold limit. */
interface Hold {
  readonly background: boolean;
  readonly controller: AbortController;
  readonly phase: string;
  readonly startedAt: number;
  stalled: boolean;
  /** Answers the caller with the stalled result at the limit, while the gate stays with the writer's own work. */
  readonly answer: Promise<never>;
  readonly rejectAnswer: (error: Error) => void;
  /** Set by the writer: gives back what a stuck writer must not keep from other sources (its admission slot). */
  onStall: (() => void) | null;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface KeyedGate {
  /** The holder is index upkeep, whose steps are bounded. A record save waits for it longer than for another save. */
  backgroundHeld: boolean;
  held: boolean;
  hold: Hold | null;
  readonly waiters: Waiter[];
}

/**
 * Why a foreground write takes the gate. The caller must say, so no path can leave it out and change how index
 * upkeep is scheduled by accident.
 *
 * - `record_save`: it saves records or the blobs of records. Index upkeep waits for a quiet moment after it.
 * - `other`: anything else that writes under the gate (upkeep's own progress rows, repair, deletes, settings).
 *   It never counts as a save: counting it made each upkeep step wait out the quiet window behind the step
 *   before it.
 */
export type WritePurpose = "record_save" | "other";

interface WriteDetail {
  /** A label for logs and the slow-hold warning. It has no effect on scheduling. */
  readonly phase?: string;
}

/** Index upkeep (search and meaning indexes built from saved records), not saving. */
export interface UpkeepWriteOptions extends WriteDetail {
  /**
   * Saving has priority: upkeep works in bounded steps and yields between them. A step starts only after a quiet
   * moment with no record save on the same source, goes behind any waiting save when the gate is handed over
   * (never behind constant saving for longer than `PDPP_INGEST_BACKGROUND_MAX_DEFER_MS`), and a save that finds a
   * step holding the gate waits for that one step (`PDPP_INGEST_BACKGROUND_WAIT_MS`) instead of failing busy.
   */
  readonly background: true;
  readonly purpose?: never;
}

export interface ForegroundWriteOptions extends WriteDetail {
  readonly background?: false;
  readonly purpose: WritePurpose;
}

export type WriteOptions = ForegroundWriteOptions | UpkeepWriteOptions;

type WriteKind = WritePurpose | "upkeep";

/** A clock that wall-clock changes and test clocks do not move: waits and quiet windows are measured on it. */
const monotonicMs = () => performance.now();

let activeWriters = 0;
let activeBackgroundWriters = 0;
/** When a record save on each source last held or released the gate. Only sources with a save inside the quiet window are kept. */
const lastSaveAt = new Map<string, number>();
const admissionWaiters: Waiter[] = [];
const keyedGates = new Map<string, KeyedGate>();
/** Live ownership tokens: the source each belongs to and the kind of write that holds it. */
const activeOwnerships = new Map<symbol, { readonly connectorInstanceId: string; readonly kind: WriteKind }>();
/** Carries the live write's abort signal to the storage layer, so a stalled write is cancelled where it runs. */
const writeScope = new AsyncLocalStorage<{ readonly connectorInstanceId: string; readonly signal: AbortSignal }>();
let writePhaseHookForTest:
  | ((stage: "before_key_acquire" | "after_acquire", context: { connectorInstanceId: string }) => Promise<void> | void)
  | null = null;

/** Narrow deterministic ordering seam; production never installs a hook. */
export function __setConnectorInstanceWritePhaseHookForTest(
  hook:
    | ((
        stage: "before_key_acquire" | "after_acquire",
        context: { connectorInstanceId: string }
      ) => Promise<void> | void)
    | null
): void {
  writePhaseHookForTest = hook;
}

/**
 * The abort signal of the write scope the caller is running in, or undefined outside one. It aborts when the
 * write outlives the hold limit. A storage transaction that sees it aborted ends its connection, which rolls
 * the transaction back and releases its database locks.
 */
export function currentConnectorInstanceWriteSignal(): AbortSignal | undefined {
  return writeScope.getStore()?.signal;
}

/** Test seam: run `fn` as if inside a write whose abort signal the test owns. */
export function __runInWriteScopeForTest<T>(connectorInstanceId: string, signal: AbortSignal, fn: () => T): T {
  return writeScope.run({ connectorInstanceId, signal }, fn);
}

function configuredPositiveInteger(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] || "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The largest delay a platform timer keeps: Node (like browsers) runs `setTimeout` with a larger delay after
 * 1 ms, which would turn a long wait into an immediate one and break the deferral and admission order.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * A delay setting: unset gives the default; anything else must be a whole number of milliseconds from 1 to
 * `MAX_TIMER_MS`, or the setting is refused with its name. Nothing is clamped or silently replaced.
 */
function configuredTimerMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  if (!/^[0-9]+$/.test(raw.trim())) {
    throw new ConnectorInstanceWriteSettingsError(`${name} must be a whole number of milliseconds, got "${raw}"`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_MS) {
    throw new ConnectorInstanceWriteSettingsError(
      `${name} must be from 1 to ${MAX_TIMER_MS} milliseconds (the longest a timer can run), got ${raw}`
    );
  }
  return value;
}

function activeLimit(): number {
  return configuredPositiveInteger("PDPP_INGEST_ACTIVE_BATCH_LIMIT", DEFAULT_ACTIVE_LIMIT);
}

function queueLimit(): number {
  return configuredPositiveInteger("PDPP_INGEST_ADMISSION_QUEUE_LIMIT", DEFAULT_QUEUE_LIMIT);
}

/**
 * Bounded-wait budget for the connector-instance write coordinator's
 * in-process gates AND (see postgres-storage.ts's `withPostgresTransaction`
 * `lockConnectorInstanceId` option) the transaction-scoped Postgres advisory
 * lock every durable mutation now acquires directly on its own connection.
 * One shared knob, because both are the same conceptual "how long may a
 * writer queue behind this connector instance" budget — see
 * harden-connector-instance-write-fence-transaction-native.
 */
export function connectorInstanceLockWaitMs(): number {
  return configuredTimerMs("PDPP_INGEST_LOCK_WAIT_MS", DEFAULT_LOCK_WAIT_MS);
}

/** The longest one write may hold the gate before it counts as stalled (`PDPP_INGEST_WRITE_HOLD_LIMIT_MS`). */
export function connectorInstanceWriteHoldLimitMs(): number {
  return configuredTimerMs("PDPP_INGEST_WRITE_HOLD_LIMIT_MS", DEFAULT_HOLD_LIMIT_MS);
}

/**
 * Every wait and age the gate uses, read together so their order always holds whatever the settings are:
 * the quiet window never exceeds the deferral cap, a save waits for an upkeep step at least as long as for
 * another save, and an upkeep waiter may wait in the queue for the deferral cap plus a wait at least as long as
 * the cap, so it is promoted and then reaches the gate before its own wait runs out. Without that last rule a
 * small wait setting would drop every upkeep waiter just before its promotion.
 */
function gateTimings() {
  const lockWaitMs = connectorInstanceLockWaitMs();
  const maxDeferMs = configuredTimerMs("PDPP_INGEST_BACKGROUND_MAX_DEFER_MS", DEFAULT_BACKGROUND_MAX_DEFER_MS);
  const quietMs = Math.min(maxDeferMs, configuredTimerMs("PDPP_INGEST_BACKGROUND_QUIET_MS", DEFAULT_BACKGROUND_QUIET_MS));
  const saveWaitsForUpkeepMs = Math.max(
    lockWaitMs,
    configuredTimerMs("PDPP_INGEST_BACKGROUND_WAIT_MS", DEFAULT_BACKGROUND_WAIT_MS)
  );
  // A derived wait is a timer delay too. It is refused when it passes the limit, never cut short to fit.
  const upkeepTotalWaitMs = maxDeferMs + Math.max(saveWaitsForUpkeepMs, maxDeferMs);
  if (upkeepTotalWaitMs > MAX_TIMER_MS) {
    throw new ConnectorInstanceWriteSettingsError(
      `PDPP_INGEST_BACKGROUND_MAX_DEFER_MS (${maxDeferMs}) plus the longer of it and PDPP_INGEST_BACKGROUND_WAIT_MS (${saveWaitsForUpkeepMs}) is ${upkeepTotalWaitMs} milliseconds, more than the longest a timer can run (${MAX_TIMER_MS})`
    );
  }
  return {
    lockWaitMs,
    maxDeferMs,
    quietMs,
    saveWaitsForUpkeepMs,
    /**
     * Total time since the request that an upkeep waiter may wait: to be aged, then to wait out the holder of the
     * moment. The second part is never shorter than the deferral cap, so no wait setting can drop an aged upkeep
     * waiter before the gate reaches it.
     */
    upkeepTotalWaitMs,
  };
}

/**
 * Read every delay setting once and refuse any that cannot be used, including the delays derived from them.
 * The server calls this at start, so a bad setting stops the start with its name instead of surfacing as a
 * failed save later.
 */
export function assertConnectorInstanceWriteSettings(): void {
  gateTimings();
  connectorInstanceWriteHoldLimitMs();
}

/**
 * A holder that keeps the slot longer than the lock wait makes the next caller
 * fail with the admission error. Logging long holds (connection id, phase and
 * hold time; never record contents) says who held it.
 */
function logSlowHold(connectorInstanceId: string, phase: string, heldSince: number): void {
  const holdMs = Date.now() - heldSince;
  if (holdMs >= configuredPositiveInteger("PDPP_INGEST_SLOW_HOLD_LOG_MS", DEFAULT_SLOW_HOLD_LOG_MS)) {
    console.warn(
      `[connector-instance-write] slow hold ${JSON.stringify({ connector_instance_id: connectorInstanceId, hold_ms: holdMs, phase })}`
    );
  }
}

function removeWaiter(waiters: Waiter[], waiter: Waiter): void {
  const index = waiters.indexOf(waiter);
  if (index >= 0) {
    waiters.splice(index, 1);
  }
}

/** Refuse every waiter at once: the gate's holder is stalled and waiting behind it does not end. */
function rejectAllWaiters(waiters: Waiter[], error: () => Error): void {
  for (const waiter of waiters.splice(0)) {
    clearTimeout(waiter.timer);
    waiter.reject(error());
  }
}

/**
 * Join a queue and wait up to `timeoutMs`. `refusal` says what a timeout means at that moment: busy while the
 * holder is within its hold limit, stalled once it is not.
 */
function boundedWait(
  waiters: Waiter[],
  background: boolean,
  timeoutMs: number,
  refusal: () => Error,
  requestedAt: number = monotonicMs()
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      background,
      requestedAt,
      reject,
      resolve,
      timer: setTimeout(() => {
        removeWaiter(waiters, waiter);
        reject(refusal());
      }, Math.max(1, timeoutMs)),
    };
    waiters.push(waiter);
  });
}

/**
 * Who gets the gate next: an upkeep step that has waited `PDPP_INGEST_BACKGROUND_MAX_DEFER_MS` since it asked
 * (oldest first), else the oldest record save, else the oldest upkeep step. Constant saving cannot starve upkeep.
 */
function takeNextWaiter(waiters: Waiter[]): Waiter | undefined {
  const now = monotonicMs();
  const { maxDeferMs } = gateTimings();
  const aged = waiters
    .filter((waiter) => waiter.background && now - waiter.requestedAt >= maxDeferMs)
    .sort((left, right) => left.requestedAt - right.requestedAt)[0];
  const next = aged ?? waiters.find((waiter) => !waiter.background) ?? waiters[0];
  if (next) {
    removeWaiter(waiters, next);
  }
  return next;
}

/**
 * Join the queue of a held gate. Record saves and upkeep steps are admitted separately: a queue full of saves
 * must not keep an upkeep step out (it could never then be promoted), and upkeep steps must not fill the
 * saves' queue. Promotion (`takeNextWaiter`) then decides order.
 */
function queueIsFull(waiters: readonly Waiter[], background: boolean): boolean {
  return waiters.filter((waiter) => waiter.background === background).length >= queueLimit();
}

/** How long a waiter may wait: a save for another save, a save for an upkeep step, or upkeep for its whole deferral and step. */
function waitBudgetMs(background: boolean, heldByBackground: boolean, requestedAt: number): number {
  const timings = gateTimings();
  if (background) {
    return Math.max(timings.lockWaitMs, timings.upkeepTotalWaitMs - (monotonicMs() - requestedAt));
  }
  return heldByBackground ? timings.saveWaitsForUpkeepMs : timings.lockWaitMs;
}

async function acquireAdmission(background: boolean, requestedAt: number): Promise<void> {
  if (activeWriters < activeLimit()) {
    activeWriters += 1;
    return;
  }
  if (queueIsFull(admissionWaiters, background)) {
    throw new ConnectorInstanceAdmissionError("queue_full");
  }
  // A save waits longer when a slot is held by upkeep, which is bounded and frees it soon.
  await boundedWait(
    admissionWaiters,
    background,
    waitBudgetMs(background, activeBackgroundWriters > 0, requestedAt),
    () => new ConnectorInstanceAdmissionError("gate_held"),
    requestedAt
  );
}

function releaseAdmission(): void {
  const next = takeNextWaiter(admissionWaiters);
  if (next) {
    clearTimeout(next.timer);
    next.resolve();
    return;
  }
  activeWriters = Math.max(0, activeWriters - 1);
}

function gateRefusal(gate: KeyedGate): Error {
  return gate.hold?.stalled ? new ConnectorInstanceStalledError() : new ConnectorInstanceAdmissionError("gate_held");
}

async function acquireKey(
  connectorInstanceId: string,
  background: boolean,
  requestedAt: number = monotonicMs()
): Promise<{ gate: KeyedGate; release: () => void }> {
  const gate = keyedGates.get(connectorInstanceId) ?? { backgroundHeld: false, held: false, hold: null, waiters: [] };
  keyedGates.set(connectorInstanceId, gate);
  const release = () => releaseKey(connectorInstanceId, gate);
  if (!gate.held) {
    gate.held = true;
    gate.backgroundHeld = background;
    return { gate, release };
  }
  // A writer that outlived the hold limit is not going to free the gate by waiting: say so at once.
  if (gate.hold?.stalled) {
    throw new ConnectorInstanceStalledError();
  }
  if (queueIsFull(gate.waiters, background)) {
    throw new ConnectorInstanceAdmissionError("queue_full");
  }
  await boundedWait(
    gate.waiters,
    background,
    waitBudgetMs(background, gate.backgroundHeld, requestedAt),
    () => gateRefusal(gate),
    requestedAt
  );
  return { gate, release };
}

function releaseKey(connectorInstanceId: string, gate: KeyedGate): void {
  gate.hold = null;
  const next = takeNextWaiter(gate.waiters);
  if (next) {
    // The gate is handed over, never freed: whoever holds it next is known before the holder resumes.
    gate.backgroundHeld = next.background;
    clearTimeout(next.timer);
    next.resolve();
    return;
  }
  gate.held = false;
  gate.backgroundHeld = false;
  if (keyedGates.get(connectorInstanceId) === gate) {
    keyedGates.delete(connectorInstanceId);
  }
}

/**
 * Start the liveness clock for the writer that now holds `gate`. At the hold limit the writer is stalled:
 * its abort signal fires (storage cancels the work where it can), every writer waiting behind it is refused
 * with the stalled code, and later arrivals are refused at once. The gate is never taken from a writer that
 * has not settled: it goes on only when the writer's own call returns or throws.
 */
function beginHold(connectorInstanceId: string, gate: KeyedGate, background: boolean, phase: string): Hold {
  const controller = new AbortController();
  let rejectAnswer: (error: Error) => void = () => undefined;
  const answer = new Promise<never>((_resolve, reject) => {
    rejectAnswer = reject;
  });
  // Never an unhandled rejection when the writer settles before the limit.
  answer.catch(() => undefined);
  const hold: Hold = {
    answer,
    background,
    controller,
    onStall: null,
    phase,
    rejectAnswer,
    startedAt: monotonicMs(),
    stalled: false,
    timer: setTimeout(() => markStalled(connectorInstanceId, gate, hold), connectorInstanceWriteHoldLimitMs()),
  };
  hold.timer.unref?.();
  gate.hold = hold;
  return hold;
}

function markStalled(connectorInstanceId: string, gate: KeyedGate, hold: Hold): void {
  hold.stalled = true;
  console.error(
    `[connector-instance-write] stalled hold ${JSON.stringify({
      connector_instance_id: connectorInstanceId,
      hold_ms: Math.round(monotonicMs() - hold.startedAt),
      phase: hold.phase,
    })}`
  );
  rejectAllWaiters(gate.waiters, () => new ConnectorInstanceStalledError());
  // A stuck writer keeps its source's gate, never a slot other sources need.
  hold.onStall?.();
  hold.controller.abort(new ConnectorInstanceStalledError());
  // At the limit the caller cannot know whether a commit already in flight was accepted.
  hold.rejectAnswer(new ConnectorInstanceStalledError({ outcome: "unknown" }));
}

function endHold(hold: Hold): void {
  clearTimeout(hold.timer);
}

/**
 * Stable Postgres advisory-lock key for a connector instance. Shared by
 * `postgres-storage.ts`'s `withPostgresTransaction` `lockConnectorInstanceId`
 * option — the SAME key space this module used when it held the lock itself,
 * so a lock acquired under the old session-held design and one acquired
 * under the new transaction-scoped design always contend on the same
 * Postgres advisory-lock id for a given connector instance.
 */
export function connectorInstanceAdvisoryLockKey(connectorInstanceId: string): string {
  const bytes = createHash("sha256")
    .update("pdpp:connector-instance-write:v1:\u0000")
    .update(connectorInstanceId)
    .digest();
  return bytes.readBigInt64BE(0).toString();
}

function validOwnership(
  connectorInstanceId: string,
  ownership: ConnectorInstanceWriteOwnership | undefined
): ownership is ConnectorInstanceWriteOwnership {
  return Boolean(ownership && activeOwnerships.get(ownership.token)?.connectorInstanceId === connectorInstanceId);
}

function createOwnership(connectorInstanceId: string, kind: WriteKind): ConnectorInstanceWriteOwnership {
  const ownership = Object.freeze({ connectorInstanceId, token: Symbol(connectorInstanceId) });
  activeOwnerships.set(ownership.token, { connectorInstanceId, kind });
  return ownership;
}

/** The kind of write the options declare. A caller that gave neither upkeep nor a purpose is refused. */
function writeKindOf(options: WriteOptions | undefined): WriteKind {
  // The type makes the options required; this check is for callers the type cannot see (a cast, plain JavaScript).
  if (options?.background === true) {
    return "upkeep";
  }
  if (options?.purpose === "record_save" || options?.purpose === "other") {
    return options.purpose;
  }
  throw new Error("a connector-instance write must say its purpose: record_save or other");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** When `lastSaveAt` was last swept. */
let lastSaveSweptAt = Number.NEGATIVE_INFINITY;

/**
 * Record that a save holds or has released the gate on this source. Sources whose last save is past the quiet
 * window are forgotten, in one sweep per quiet window, not on every save: the cost does not grow with saving.
 */
function noteSave(connectorInstanceId: string): void {
  const now = monotonicMs();
  const { quietMs } = gateTimings();
  if (now - lastSaveSweptAt >= quietMs) {
    lastSaveSweptAt = now;
    for (const [source, at] of lastSaveAt) {
      if (now - at >= quietMs) {
        lastSaveAt.delete(source);
      }
    }
  }
  lastSaveAt.set(connectorInstanceId, now);
}

/** Test-only: how many sources the quiet-window record keeps. */
export function __lastSaveSourceCountForTest(): number {
  return lastSaveAt.size;
}

/**
 * Index upkeep waits here before it asks for the gate: until no record save on this source has held it for
 * `PDPP_INGEST_BACKGROUND_QUIET_MS`, or `PDPP_INGEST_BACKGROUND_MAX_DEFER_MS` has passed since it asked, so
 * upkeep is never starved. The same asking time ages it in the queue afterwards, so the whole deferral is one
 * bound, not one per stage.
 */
async function yieldToRecordSaves(connectorInstanceId: string, requestedAt: number): Promise<void> {
  const { maxDeferMs, quietMs } = gateTimings();
  const deadline = requestedAt + maxDeferMs;
  while (monotonicMs() < deadline) {
    const gate = keyedGates.get(connectorInstanceId);
    // Any foreground write that holds the key keeps upkeep out while it holds: the key is exclusive, so upkeep would
    // only queue behind it, and a save that arrives meanwhile must not find upkeep ahead of it. This is the wait
    // during a hold. The quiet window after it, below, is for record saves only.
    const saveHolds = gate?.held === true && !gate.backgroundHeld;
    const lastSave = lastSaveAt.get(connectorInstanceId) ?? Number.NEGATIVE_INFINITY;
    if (!saveHolds && monotonicMs() - lastSave >= quietMs) {
      lastSaveAt.delete(connectorInstanceId);
      return;
    }
    // biome-ignore lint/performance/noAwaitInLoops: polling a short quiet window is the point.
    await sleep(Math.min(100, quietMs, Math.max(1, deadline - monotonicMs())));
  }
}

/**
 * Serializes one authoritative-plus-derived writer scope per connector
 * instance, IN-PROCESS ONLY. Re-entry requires the exact still-live
 * module-issued ownership capability.
 *
 * Cross-session/cross-process exclusion is no longer this module's job. It
 * used to hold a session-scoped `pg_try_advisory_lock` on a dedicated
 * connection for the operation's ENTIRE duration (a whole HTTP batch, every
 * `afterRecord` await included) — a scarce resource held for O(batch), not
 * O(one durable unit of work), observed in production as UAT :3012's GroupMe
 * blob-upload 503s (run_1786339135735_1) and, independently, as same-instance
 * batch/blob-write starvation under `PDPP_INGEST_LOCK_WAIT_MS`. Every
 * production caller now acquires a TRANSACTION-scoped `pg_advisory_xact_lock`
 * directly inside its own `withPostgresTransaction` call via the
 * `lockConnectorInstanceId` option (postgres-storage.ts) — held only for
 * that transaction's true durable critical section, on that transaction's
 * own connection (zero extra pool connections), and released automatically
 * at COMMIT/ROLLBACK. A caller that performs several transactions under one
 * held ownership (e.g. `ingestRecords`'s per-record loop) reacquires the
 * SAME advisory-lock key once per transaction, not once for the whole batch.
 * See harden-connector-instance-write-fence-transaction-native.
 *
 * Acquisition order is key-then-admission, not admission-then-key: the
 * per-instance keyed gate (`acquireKey`) is a free, in-process Map lookup,
 * while the global admission gate (`acquireAdmission`) bounds genuinely
 * concurrent ACTIVE work. Acquiring admission first meant a caller merely
 * queued behind a hot connector instance's key still consumed one of the
 * (default 4) global admission slots while doing zero useful work, so
 * `activeLimit()`-many same-key waiters could saturate admission for every
 * OTHER connector instance's writers too. Acquiring the key first means a
 * caller only takes an admission slot once it actually holds the resource it
 * needs, matching `withConnectorInstanceControlPlaneWrite`'s existing
 * key-only design (see its docstring: "allowing enrollment to proceed when
 * unrelated bulk ingest has saturated the bounded data-plane admission
 * gate").
 */
export async function withConnectorInstanceWrite<T>(
  connectorInstanceId: string,
  operation: (ownership: ConnectorInstanceWriteOwnership) => Promise<T>,
  ownership: ConnectorInstanceWriteOwnership | undefined,
  options: WriteOptions
): Promise<T> {
  const kind = writeKindOf(options);
  if (ownership) {
    if (!validOwnership(connectorInstanceId, ownership)) {
      throw new Error("connector-instance write ownership is forged, stale, or bound to another instance");
    }
    // A nested call joins the write that owns the gate: it takes no gate, no slot and no hold, and it is not
    // scheduled again, so the outer write's kind is the only one that counts. It may do less than the outer
    // write (a save may update other state), but it may not claim to be a record save under a write that is not
    // one: that save would never hold upkeep back.
    if (kind === "record_save" && activeOwnerships.get(ownership.token)?.kind !== "record_save") {
      throw new Error("a record save cannot run inside a connector-instance write that is not a record save");
    }
    return operation(ownership);
  }
  if (!connectorInstanceId) {
    throw new Error("connector_instance_id is required for write coordination");
  }

  // biome-ignore lint/suspicious/noShadow: The local name follows the external payload vocabulary at this boundary.
  let releaseKey: (() => void) | null = null;
  let hold: Hold | null = null;
  let admitted = false;
  let slotReleased = false;
  let nextOwnership: ConnectorInstanceWriteOwnership | null = null;
  let heldSince = 0;
  let running: Promise<T> | null = null;
  const background = kind === "upkeep";
  const recordSave = kind === "record_save";
  const requestedAt = monotonicMs();
  /** Gives back the admission slot, once: at the limit for a stuck writer (so other sources get in), else at the end. */
  const giveBackSlot = () => {
    if (!admitted || slotReleased) {
      return;
    }
    slotReleased = true;
    if (background) {
      activeBackgroundWriters = Math.max(0, activeBackgroundWriters - 1);
    } else if (recordSave) {
      noteSave(connectorInstanceId);
    }
    releaseAdmission();
  };
  /** Everything the writer holds, given back when its work has really ended (settled), never before. */
  const giveBackAll = () => {
    if (nextOwnership) {
      activeOwnerships.delete(nextOwnership.token);
    }
    if (hold) {
      endHold(hold);
    }
    giveBackSlot();
    if (releaseKey) {
      logSlowHold(connectorInstanceId, options.phase ?? "unlabelled", heldSince);
      releaseKey();
    }
  };
  try {
    if (writePhaseHookForTest) {
      await writePhaseHookForTest("before_key_acquire", { connectorInstanceId });
    }
    if (background) {
      await yieldToRecordSaves(connectorInstanceId, requestedAt);
    }
    const acquired = await acquireKey(connectorInstanceId, background, requestedAt);
    releaseKey = acquired.release;
    heldSince = Date.now();
    if (recordSave) {
      noteSave(connectorInstanceId);
    }
    // The wait for a slot has its own bound (`waitBudgetMs`); the hold limit counts only from admission, so a
    // writer that is merely queued is never answered as stalled, and work never starts after its caller was.
    await acquireAdmission(background, requestedAt);
    admitted = true;
    if (background) {
      activeBackgroundWriters += 1;
    }
    hold = beginHold(connectorInstanceId, acquired.gate, background, options.phase ?? "unlabelled");
    hold.onStall = giveBackSlot;
    nextOwnership = createOwnership(connectorInstanceId, kind);
    if (writePhaseHookForTest) {
      await writePhaseHookForTest("after_acquire", { connectorInstanceId });
    }
    if (hold.stalled) {
      // The limit passed before the work started: the work never starts.
      throw new ConnectorInstanceStalledError();
    }
    const granted = nextOwnership;
    const { signal } = hold.controller;
    running = writeScope.run({ connectorInstanceId, signal }, () => operation(granted));
    // The caller is answered at the limit; the gate goes on only when the work itself has settled.
    return await Promise.race([running, hold.answer]);
  } catch (error) {
    // A write that was cancelled for outliving the hold limit fails as stalled whatever the storage layer threw
    // when its connection was ended, so its caller is told the truth and does not wait on it as busy.
    if (hold?.stalled && !(error instanceof ConnectorInstanceStalledError)) {
      // The writer's own work ended some other way once it was cancelled; what it had committed is not known here.
      throw new ConnectorInstanceStalledError({ cause: error, outcome: "unknown" });
    }
    throw error;
  } finally {
    if (running && hold?.stalled) {
      // Stuck past the limit: the caller has its answer, and the gate stays with the work until it settles.
      running.then(giveBackAll, giveBackAll);
    } else {
      giveBackAll();
    }
  }
}

/**
 * Serialize a control-plane mutation with the same per-instance exclusion as
 * writers, without consuming an ingest writer-admission slot. This preserves
 * delete/upsert ordering while allowing enrollment to proceed when unrelated
 * bulk ingest has saturated the bounded data-plane admission gate.
 */
export async function withConnectorInstanceControlPlaneWrite<T>(
  connectorInstanceId: string,
  operation: () => Promise<T>
): Promise<T> {
  if (!connectorInstanceId) {
    throw new Error("connector_instance_id is required for control-plane write coordination");
  }

  // biome-ignore lint/suspicious/noShadow: The local name follows the external payload vocabulary at this boundary.
  let releaseKey: (() => void) | null = null;
  let hold: Hold | null = null;
  let running: Promise<T> | null = null;
  const giveBackAll = () => {
    if (hold) {
      endHold(hold);
    }
    releaseKey?.();
  };
  try {
    const acquired = await acquireKey(connectorInstanceId, false);
    releaseKey = acquired.release;
    hold = beginHold(connectorInstanceId, acquired.gate, false, "control-plane");
    const { signal } = hold.controller;
    running = writeScope.run({ connectorInstanceId, signal }, operation);
    // The caller is answered at the limit; the gate goes on only when the work itself has settled.
    return await Promise.race([running, hold.answer]);
  } catch (error) {
    if (hold?.stalled && !(error instanceof ConnectorInstanceStalledError)) {
      // The writer's own work ended some other way once it was cancelled; what it had committed is not known here.
      throw new ConnectorInstanceStalledError({ cause: error, outcome: "unknown" });
    }
    throw error;
  } finally {
    if (running && hold?.stalled) {
      running.then(giveBackAll, giveBackAll);
    } else {
      giveBackAll();
    }
  }
}

export function connectorInstanceWriteCoordinatorStatsForTests() {
  return {
    activeOwnerships: activeOwnerships.size,
    activeWriters,
    keyedEntries: keyedGates.size,
    queuedWriters: admissionWaiters.length,
  };
}
