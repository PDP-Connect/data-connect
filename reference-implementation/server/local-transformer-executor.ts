// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { stringifyForJsonl } from "@pdpp/connector-protocol";
import { resolveEmbeddingConcurrency } from "./embedding-concurrency.ts";

const LINE_SEPARATOR_PATTERN = /[\u2028\u2029\r\n]/;

export class LocalTransformerExecutorError extends Error {
  code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
    this.name = "LocalTransformerExecutorError";
  }
}

interface PendingJob {
  readonly attempt: number;
  readonly backendIdentity: string;
  readonly generation: number;
  /** True when the text holds U+2028, U+2029, \r or \n: the characters a line reader may split on. */
  readonly hasLineSeparator: boolean;
  readonly reject: (error: Error) => void;
  readonly resolve: (vector: Float32Array) => void;
  readonly submittedAt: number;
  /** Set when the child reports it began the job; the deadline restarts there. */
  startedAt: number | null;
  /** Short fingerprint of the text for correlating log lines; never the text. */
  readonly textHash: string;
  readonly textChars: number;
  timer: ReturnType<typeof setTimeout>;
  /** Set once the job line is handed to the child's stdin. */
  writtenAt: number | null;
}

interface ChildTelemetry {
  readonly active?: unknown;
  readonly highWater?: unknown;
  readonly queueDepth?: unknown;
  readonly rssBytes?: unknown;
}

interface ChildReply {
  readonly attempt?: number;
  readonly backendIdentity?: string;
  readonly error?: string;
  readonly generation: number;
  readonly jobId: string;
  readonly started?: boolean;
  readonly telemetry?: ChildTelemetry;
  readonly vector?: unknown;
}

function isChildReply(value: unknown): value is ChildReply {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }
  const reply = value as Record<string, unknown>;
  return typeof reply.jobId === "string" && Number.isInteger(reply.generation);
}

interface ChildStdin {
  end: () => void;
  on?: (event: "error", listener: (error: Error) => void) => ChildStdin;
  write: (value: string) => boolean;
}

export interface TransformerChild {
  readonly exitCode?: number | null;
  kill: (signal: NodeJS.Signals) => boolean;
  // biome-ignore lint/style/useConsistentMethodSignatures: The interface preserves its callable compatibility surface.
  once(event: "error", listener: (error: Error) => void): TransformerChild;
  // biome-ignore lint/style/useConsistentMethodSignatures: The interface preserves its callable compatibility surface.
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): TransformerChild;
  readonly pid?: number;
  readonly signalCode?: NodeJS.Signals | null;
  readonly stdin: ChildStdin | null;
  readonly stdout: NodeJS.ReadableStream | null;
  // Optional so existing injected test doubles stay structurally compatible.
  readonly stderr?: NodeJS.ReadableStream | null;
}

export interface LocalTransformerSpawnOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly stdio: ["pipe", "pipe", "pipe"];
}

export interface LocalTransformerExecutorOptions {
  readonly command?: string;
  readonly deadlineMs?: number;
  readonly failStop?: (reason: string) => void;
  readonly killGraceMs?: number;
  readonly queueLimit?: number;
  readonly readChildRssBytes?: (pid: number | undefined) => number | null;
  readonly spawnChild?: (
    command: string,
    args: readonly string[],
    options: LocalTransformerSpawnOptions
  ) => TransformerChild;
  readonly termGraceMs?: number;
  readonly workerPath?: string;
  readonly workLimit?: number;
}

export interface LocalTransformerExecutionTelemetry {
  readonly childHighWater: number;
  readonly childPid: number | null;
  readonly childQueueDepth: number;
  readonly childRssBytes: number | null;
  readonly generation: number;
  readonly peakChildRssBytes: number;
  readonly pendingJobs: number;
  readonly stopped: boolean;
  readonly terminating: boolean;
}

interface ChildSession {
  readonly child: TransformerChild;
  /** The job whose deadline began this session's teardown; the only job that timed out. */
  deadlineJobId: string | null;
  exitConfirmed: boolean;
  readonly exited: Promise<void>;
  fenced: boolean;
  finalized: boolean;
  readonly generation: number;
  // Last matched reply only; these are observations, not a live child probe.
  lastActive: number | null;
  lastQueueDepth: number | null;
  lastReplyAt: number | null;
  readonly reader: Interface;
  readonly resolveExited: () => void;
  termination: Promise<void> | null;
}

const DEFAULT_DEADLINE_MS = 30_000;
const DEFAULT_TERM_GRACE_MS = 5000;
const DEFAULT_KILL_GRACE_MS = 2000;
const DEFAULT_QUEUE_LIMIT = 32;
const MAX_WORK_LIMIT = 8;
const MAX_QUEUE_LIMIT = 256;
const PROC_RSS_PATTERN = /^VmRSS:\s+(\d+)\s+kB$/m;

/**
 * Default work limit, capped at MAX_WORK_LIMIT. Derived from the SAME
 * `resolveEmbeddingConcurrency()` call (embedding-concurrency.ts) that
 * `search-semantic.ts`'s `defaultSemanticWorkLimit()` uses — this
 * executor's own workLimit is the layer that actually bounds concurrent
 * child-process embed calls; sizing only the semantic-work semaphore above
 * it while leaving this default independently derived (or hardcoded) risks
 * the two disagreeing. See embedding-concurrency.ts for why this is a
 * joint CPU+memory+ONNX-thread derivation, not CPU count alone.
 */
function defaultWorkLimit(): number {
  return Math.min(resolveEmbeddingConcurrency().workLimit, MAX_WORK_LIMIT);
}

function positiveEnv(name: string, fallback: number, maximum: number) {
  const parsed = Number.parseInt(process.env[name] || "", 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(parsed, maximum);
}

function boundedPositive(value: number | undefined, envName: string, fallback: number, maximum: number) {
  if (value === undefined) {
    return positiveEnv(envName, fallback, maximum);
  }
  if (!Number.isInteger(value) || value <= 0) {
    return fallback;
  }
  return Math.min(value, maximum);
}

function safeChildRssBytes(pid: number | undefined) {
  if (!pid || pid <= 0 || process.platform !== "linux") {
    return null;
  }
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = PROC_RSS_PATTERN.exec(status);
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

function asPositiveInteger(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function defaultFailStop(_reason: string) {
  // An unconfirmed SIGKILL leaves process-wide semantic/index permits unsafe to
  // release. A supervised production process must terminate instead of serving
  // alongside unaccounted-for transformer work.
  process.exit(1);
}

function defaultSpawnChild(command: string, args: readonly string[], options: LocalTransformerSpawnOptions) {
  return spawn(command, [...args], options) as unknown as TransformerChild;
}

export class LocalTransformerExecutor {
  #session: ChildSession | null = null;
  #generation = 0;
  #jobNumber = 0;
  readonly #pending = new Map<string, PendingJob>();
  #closed = false;
  #stopped = false;
  #peakChildRssBytes = 0;
  #childHighWater = 0;
  #childQueueDepth = 0;
  readonly #command: string;
  readonly #deadlineMs: number;
  readonly #failStop: (reason: string) => void;
  readonly #killGraceMs: number;
  readonly #queueLimit: number;
  readonly #readChildRssBytes: (pid: number | undefined) => number | null;
  readonly #spawnChild: (
    command: string,
    args: readonly string[],
    options: LocalTransformerSpawnOptions
  ) => TransformerChild;
  readonly #termGraceMs: number;
  readonly #workLimit: number;
  readonly #workerPath: string;

  constructor(options: LocalTransformerExecutorOptions = {}) {
    this.#command = options.command ?? process.execPath;
    this.#deadlineMs = boundedPositive(
      options.deadlineMs,
      "PDPP_LOCAL_TRANSFORMER_DEADLINE_MS",
      DEFAULT_DEADLINE_MS,
      10 * 60_000
    );
    this.#termGraceMs = boundedPositive(
      options.termGraceMs,
      "PDPP_LOCAL_TRANSFORMER_TERM_GRACE_MS",
      DEFAULT_TERM_GRACE_MS,
      60_000
    );
    this.#killGraceMs = boundedPositive(
      options.killGraceMs,
      "PDPP_LOCAL_TRANSFORMER_KILL_GRACE_MS",
      DEFAULT_KILL_GRACE_MS,
      60_000
    );
    this.#workLimit = boundedPositive(
      options.workLimit,
      "PDPP_LOCAL_TRANSFORMER_WORK_LIMIT",
      defaultWorkLimit(),
      MAX_WORK_LIMIT
    );
    this.#queueLimit = boundedPositive(
      options.queueLimit,
      "PDPP_LOCAL_TRANSFORMER_QUEUE_LIMIT",
      DEFAULT_QUEUE_LIMIT,
      MAX_QUEUE_LIMIT
    );
    this.#readChildRssBytes = options.readChildRssBytes ?? safeChildRssBytes;
    this.#failStop = options.failStop ?? defaultFailStop;
    this.#spawnChild = options.spawnChild ?? defaultSpawnChild;
    this.#workerPath = options.workerPath ?? fileURLToPath(new URL("./local-transformer-child.ts", import.meta.url));
  }

  embed(text: string, backendIdentity: string, config: Record<string, unknown>): Promise<Float32Array> {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    if (this.#closed) {
      return Promise.reject(new LocalTransformerExecutorError("transformer_closed"));
    }
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    if (this.#stopped) {
      return Promise.reject(new LocalTransformerExecutorError("transformer_fail_stop"));
    }
    if (this.#session?.termination) {
      return Promise.reject(new LocalTransformerExecutorError("transformer_terminating"));
    }
    if (this.#pending.size >= this.#workLimit + this.#queueLimit) {
      return Promise.reject(new LocalTransformerExecutorError("transformer_work_busy"));
    }

    let session: ChildSession;
    try {
      session = this.#ensureSession();
    } catch {
      return Promise.reject(new LocalTransformerExecutorError("transformer_spawn_failed"));
    }
    if (session.termination || session.fenced) {
      return Promise.reject(new LocalTransformerExecutorError("transformer_terminating"));
    }

    // biome-ignore lint/style/noIncrementDecrement: The explicit counter update preserves this loop’s evaluation order.
    const jobId = `job_${++this.#jobNumber}`;
    // Each submitted job receives the current monotonic ordinal. This is the
    // attempt identity carried through the child-generation fence; a
    // replacement generation cannot accidentally reuse an old job ordinal.
    const attempt = this.#jobNumber;
    const job = new Promise<Float32Array>((resolve, reject) => {
      this.#pending.set(jobId, {
        attempt,
        backendIdentity,
        generation: session.generation,
        hasLineSeparator: LINE_SEPARATOR_PATTERN.test(text),
        reject,
        resolve,
        startedAt: null,
        submittedAt: Date.now(),
        textChars: text.length,
        textHash: createHash("sha256").update(text).digest("hex").slice(0, 12),
        timer: this.#deadlineTimer(session, jobId),
        writtenAt: null,
      });
    });

    try {
      // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
      const stdin = session.child.stdin;
      if (!stdin) {
        throw new Error("transformer child stdin is unavailable");
      }
      stdin.write(
        stringifyForJsonl({
          attempt,
          backendIdentity,
          config,
          generation: session.generation,
          jobId,
          text,
        })
      );
      const written = this.#pending.get(jobId);
      if (written) {
        written.writtenAt = Date.now();
      }
      this.#sampleChildRss(session);
    } catch {
      this.#beginTermination(session, "transformer_child_io_failed").catch(() => undefined);
    }
    return job;
  }

  /**
   * The deadline bounds a job from submit until the child starts it (queue
   * wait) and again from start until its reply (run time). Queue wait behind
   * healthy work must not eat the run budget.
   */
  #deadlineTimer(session: ChildSession, jobId: string): ReturnType<typeof setTimeout> {
    const dueAt = Date.now() + this.#deadlineMs;
    return setTimeout(() => {
      const pending = this.#pending.get(jobId);
      if (pending && pending.startedAt === null && this.#childIsRunningAJob(session)) {
        // Still queued behind a job the child is working on. That job's own
        // run deadline bounds the wait, so this is not a silent child.
        pending.timer = this.#deadlineTimer(session, jobId);
        return;
      }
      if (pending) {
        const now = Date.now();
        const startedAt = pending.startedAt;
        console.warn(
          `[local-transformer] deadline ${JSON.stringify({
            child_state: {
              active: session.lastActive,
              exit_confirmed: session.exitConfirmed,
              fenced: session.fenced,
              generation: session.generation,
              last_reply_age_ms: session.lastReplyAt === null ? null : now - session.lastReplyAt,
              pid: session.child.pid ?? null,
              queue_depth: session.lastQueueDepth,
              terminating: Boolean(session.termination),
            },
            pending_jobs: this.#pending.size,
            queue_wait_ms: (startedAt ?? now) - pending.submittedAt,
            run_ms: startedAt === null ? 0 : now - startedAt,
            started_jobs: [...this.#pending.values()].filter(
              (job) => job.generation === session.generation && job.startedAt !== null
            ).length,
            text_chars: pending.textChars,
            timer_lag_ms: Math.max(0, now - dueAt),
          })}`
        );
      }
      session.deadlineJobId ??= jobId;
      this.#beginTermination(session, "transformer_deadline").catch(() => undefined);
    }, this.#deadlineMs);
  }

  #childIsRunningAJob(session: ChildSession): boolean {
    for (const job of this.#pending.values()) {
      if (job.generation === session.generation && job.startedAt !== null) {
        return true;
      }
    }
    return false;
  }

  /** Discard a failed model load (including the child's cached rejected promise).
   * The same executor retains its generation fence and cannot replace an
   * unconfirmed worker. No replacement is spawned until the next job. */
  async restart(): Promise<void> {
    if (this.#closed) throw new LocalTransformerExecutorError("transformer_closed");
    if (this.#stopped) throw new LocalTransformerExecutorError("transformer_fail_stop");
    if (this.#session) {
      await this.#beginTermination(this.#session, "transformer_session_restarted", true);
    }
    if (this.#closed) throw new LocalTransformerExecutorError("transformer_closed");
    if (this.#stopped) throw new LocalTransformerExecutorError("transformer_fail_stop");
  }

  async close(): Promise<void> {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    const session = this.#session;
    if (!session) {
      this.#stopped = true;
      return;
    }
    await this.#beginTermination(session, "transformer_closed", true);
  }

  telemetry(): LocalTransformerExecutionTelemetry {
    const session = this.#session;
    if (session) {
      this.#sampleChildRss(session);
    }
    return {
      childHighWater: this.#childHighWater,
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      childPid: session?.child.pid ?? null,
      childQueueDepth: this.#childQueueDepth,
      childRssBytes: session ? this.#readChildRssBytes(session.child.pid) : null,
      generation: this.#generation,
      peakChildRssBytes: this.#peakChildRssBytes,
      pendingJobs: this.#pending.size,
      stopped: this.#stopped,
      terminating: Boolean(session?.termination),
    };
  }

  resetTelemetry() {
    this.#peakChildRssBytes = 0;
    this.#childHighWater = 0;
    this.#childQueueDepth = 0;
    if (this.#session) {
      this.#sampleChildRss(this.#session);
    }
  }

  #ensureSession(): ChildSession {
    if (this.#session) {
      return this.#session;
    }
    const child = this.#spawnChild(this.#command, [this.#workerPath], {
      // The child receives only execution limits. Model/cache settings travel in
      // a job payload; no parent credentials or service configuration are inherited.
      env: {
        NODE_ENV: "production",
        PDPP_LOCAL_TRANSFORMER_QUEUE_LIMIT: String(this.#queueLimit),
        PDPP_LOCAL_TRANSFORMER_WORK_LIMIT: String(this.#workLimit),
      },
      // stderr is piped, not ignored: a native onnxruntime abort or V8 fatal
      // error prints there and nowhere else. Discarding it made a wedged child
      // (spinning, unresponsive to SIGTERM) completely undiagnosable.
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        console.error(`[local-transformer-child] ${text}`);
      }
    });
    if (!(child.stdin && child.stdout)) {
      try {
        child.kill("SIGKILL");
      } catch {
        // The child could have exited while spawn was being inspected.
      }
      throw new Error("transformer child streams unavailable");
    }

    let resolveExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });
    const session: ChildSession = {
      child,
      deadlineJobId: null,
      exitConfirmed: false,
      exited,
      fenced: false,
      finalized: false,
      generation: this.#generation,
      lastActive: null,
      lastQueueDepth: null,
      lastReplyAt: null,
      reader: createInterface({ crlfDelay: Number.POSITIVE_INFINITY, input: child.stdout }),
      resolveExited,
      termination: null,
    };
    this.#session = session;
    session.reader.on("line", (line) => this.#handleReply(session, line));
    child.once("exit", () => this.#handleExit(session));
    child.once("error", () => this.#handleChildFault(session));
    child.stdin.on?.("error", () => this.#handleChildFault(session));
    (child.stdout as NodeJS.ReadableStream & { on?: (event: "error", listener: () => void) => unknown }).on?.(
      "error",
      () => this.#handleChildFault(session)
    );
    if (child.exitCode !== null && child.exitCode !== undefined) {
      this.#handleExit(session);
    }
    this.#sampleChildRss(session);
    return session;
  }

  #handleReply(session: ChildSession, line: string) {
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      this.#endOnUnmatchedReply(session, "unparseable_line");
      return;
    }
    if (!isChildReply(value)) {
      this.#endOnUnmatchedReply(session, "invalid_shape");
      return;
    }
    const reply = value;
    if (this.#session !== session || session.fenced) {
      return;
    }
    if (reply.jobId === "") {
      this.#endOnUnmatchedReply(session, "no_job_id");
      return;
    }
    if (reply.generation !== session.generation) {
      return;
    }
    this.#recordChildTelemetry(session, reply.telemetry);
    const pending = this.#pending.get(reply.jobId);
    if (
      !pending ||
      pending.generation !== reply.generation ||
      pending.attempt !== reply.attempt ||
      pending.backendIdentity !== reply.backendIdentity
    ) {
      return;
    }
    session.lastReplyAt = Date.now();
    session.lastActive = asPositiveInteger(reply.telemetry?.active);
    session.lastQueueDepth = asPositiveInteger(reply.telemetry?.queueDepth);
    if (reply.started) {
      clearTimeout(pending.timer);
      pending.startedAt = Date.now();
      pending.timer = this.#deadlineTimer(session, reply.jobId);
      return;
    }
    this.#pending.delete(reply.jobId);
    clearTimeout(pending.timer);
    if (reply.error || !Array.isArray(reply.vector) || !reply.vector.every(Number.isFinite)) {
      this.#logJob(reply.jobId, pending, "failed");
      pending.reject(new LocalTransformerExecutorError(reply.error ? "transformer_compute_failed" : "transformer_output_shape"));
      return;
    }
    this.#logJob(reply.jobId, pending, "done");
    pending.resolve(Float32Array.from(reply.vector));
  }

  /**
   * A reply that names no job cannot be matched to anything waiting, so the
   * job it answers is never answered: it would sit until its deadline. End the
   * generation now so every job on it fails at once with the true reason.
   */
  #endOnUnmatchedReply(session: ChildSession, replyClass: string) {
    if (this.#session !== session || session.fenced || session.termination) {
      return;
    }
    console.warn(
      `[local-transformer] unmatched_reply ${JSON.stringify({
        class: replyClass,
        generation: session.generation,
        pending_jobs: this.#pending.size,
      })}`
    );
    this.#beginTermination(session, "transformer_unmatched_reply").catch(() => undefined);
  }

  /** One structured line per job when it settles. Carries a text fingerprint, never the text. */
  #logJob(jobId: string, pending: PendingJob, outcome: string) {
    console.info(
      `[local-transformer] job ${JSON.stringify({
        finished_at: Date.now(),
        generation: pending.generation,
        has_line_separator: pending.hasLineSeparator,
        job_id: jobId,
        outcome,
        started_at: pending.startedAt,
        submitted_at: pending.submittedAt,
        text_hash: pending.textHash,
        written_at: pending.writtenAt,
      })}`
    );
  }

  #handleChildFault(session: ChildSession) {
    if (this.#session !== session || session.exitConfirmed || session.termination) {
      return;
    }
    this.#beginTermination(session, "transformer_child_io_failed").catch(() => undefined);
  }

  #handleExit(session: ChildSession) {
    if (session.exitConfirmed) {
      return;
    }
    session.exitConfirmed = true;
    session.resolveExited();
    session.reader.close();
    if (this.#session !== session || session.termination) {
      return;
    }
    this.#fence(session);
    this.#finalizeGeneration(session, "transformer_child_exited");
  }

  #fence(session: ChildSession) {
    if (session.fenced) {
      return;
    }
    session.fenced = true;
    this.#generation += 1;
    for (const pending of this.#pending.values()) {
      if (pending.generation === session.generation) {
        clearTimeout(pending.timer);
      }
    }
  }

  #beginTermination(session: ChildSession, reason: string, gracefulClose = false): Promise<void> {
    if (session.termination) {
      return session.termination;
    }
    this.#fence(session);
    session.termination = this.#terminate(session, reason, gracefulClose);
    return session.termination;
  }

  async #terminate(session: ChildSession, reason: string, gracefulClose: boolean) {
    // Assign session.termination before an exit/error handler can classify this
    // as an unexpected exit. This also forbids replacement during shutdown.
    await Promise.resolve();

    if (gracefulClose) {
      try {
        session.child.stdin?.end();
      } catch {
        // The TERM/KILL path below owns disposal after an I/O failure.
      }
      if (await this.#waitForExit(session, this.#termGraceMs)) {
        this.#finalizeGeneration(session, reason);
        return;
      }
    }

    try {
      session.child.kill("SIGTERM");
    } catch {
      // A raced exit is confirmed only by #waitForExit.
    }
    if (await this.#waitForExit(session, this.#termGraceMs)) {
      this.#finalizeGeneration(session, reason);
      return;
    }

    try {
      session.child.kill("SIGKILL");
    } catch {
      // A raced exit is confirmed only by #waitForExit.
    }
    if (await this.#waitForExit(session, this.#killGraceMs)) {
      this.#finalizeGeneration(session, reason);
      return;
    }

    // Intentionally retain the unresolved jobs and their upstream permits. The
    // old process may still be computing, so releasing them would violate the
    // execution fence. Production's default hook terminates nonzero.
    this.#stopped = true;
    this.#failStop("transformer_exit_unconfirmed");
  }

  async #waitForExit(session: ChildSession, timeoutMs: number): Promise<boolean> {
    if (session.exitConfirmed) {
      return true;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const confirmed = session.exited.then(() => true);
    const result = await Promise.race([confirmed, timedOut]);
    if (timer) {
      clearTimeout(timer);
    }
    return result;
  }

  #finalizeGeneration(session: ChildSession, reason: string) {
    if (session.finalized) {
      return;
    }
    session.finalized = true;
    session.reader.close();
    if (this.#session === session) {
      this.#session = null;
    }
    for (const [jobId, pending] of this.#pending) {
      if (pending.generation !== session.generation) {
        continue;
      }
      this.#pending.delete(jobId);
      clearTimeout(pending.timer);
      this.#logJob(jobId, pending, reason);
      // A deadline tears the whole child down, but only the job whose timer
      // fired ran past it. The others were waiting on the same child.
      const collateral = reason === "transformer_deadline" && jobId !== session.deadlineJobId;
      pending.reject(new LocalTransformerExecutorError(collateral ? "transformer_session_restarted" : reason));
    }
  }

  #recordChildTelemetry(session: ChildSession, telemetry: ChildTelemetry | undefined) {
    this.#sampleChildRss(session);
    if (!telemetry) {
      return;
    }
    const rssBytes = asPositiveInteger(telemetry.rssBytes);
    if (rssBytes !== null) {
      this.#peakChildRssBytes = Math.max(this.#peakChildRssBytes, rssBytes);
    }
    const highWater = asPositiveInteger(telemetry.highWater);
    if (highWater !== null) {
      this.#childHighWater = Math.max(this.#childHighWater, highWater);
    }
    const queueDepth = asPositiveInteger(telemetry.queueDepth);
    if (queueDepth !== null) {
      this.#childQueueDepth = queueDepth;
    }
  }

  #sampleChildRss(session: ChildSession) {
    const rssBytes = this.#readChildRssBytes(session.child.pid);
    if (rssBytes !== null) {
      this.#peakChildRssBytes = Math.max(this.#peakChildRssBytes, rssBytes);
    }
  }
}
