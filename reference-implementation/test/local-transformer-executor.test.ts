// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  LocalTransformerExecutor,
  LocalTransformerExecutorError,
  type LocalTransformerExecutorOptions,
  type TransformerChild,
} from "../server/local-transformer-executor.ts";
import {
  configureSemanticBackend,
  makeLocalTransformerBackend,
  makeStubBackend,
  observeSemanticModelReadiness,
  resolveSemanticBackendFromEnv,
  scheduleSemanticEmbeddingWarmup,
} from "../server/search-semantic.ts";
import { systemScope } from "../server/person-scope.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
  listDirtySearchIndexScopes,
  markSearchIndexDirtySqlite,
  recordSearchIndexDirtyFailure,
  SEMANTIC_MODEL_UNAVAILABLE_ERROR,
} from "../server/stores/search-index-dirty-store.ts";

let nextPid = 40_000;
const SPAWN_PRIVACY_PATTERN = /secret input|do not expose this/;
const STDIN_PRIVACY_PATTERN = /secret input|stdin failure/;
const SUPERVISOR_CONTRACT_PATTERN = /PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT=1/;

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly pid: number;
  readonly signals: NodeJS.Signals[] = [];
  readonly writes: string[] = [];
  readonly stdin = new EventEmitter() as EventEmitter & {
    end: () => void;
    write: (value: string) => boolean;
  };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  onEnd: (() => void) | null = null;
  onKill: ((signal: NodeJS.Signals) => void) | null = null;
  onWrite: ((value: string) => void) | null = null;

  constructor(pid?: number) {
    super();
    // biome-ignore lint/style/noIncrementDecrement: localized test assertion preserves its explicit contract.
    this.pid = pid ?? nextPid++;
    this.stdin.end = () => this.onEnd?.();
    this.stdin.write = (value) => {
      this.writes.push(value);
      this.onWrite?.(value);
      return true;
    };
  }

  kill(signal: NodeJS.Signals) {
    this.signals.push(signal);
    this.onKill?.(signal);
    return true;
  }

  exit(code = 0, signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) {
      return;
    }
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
    this.stdout.end();
  }

  reply(value: Record<string, unknown>) {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  job() {
    assert.equal(this.writes.length, 1, "one job should have been written");
    return JSON.parse(this.writes[0] ?? "{}") as {
      attempt: number;
      backendIdentity: string;
      generation: number;
      jobId: string;
    };
  }
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function afterIo() {
  await new Promise((resolve) => setImmediate(resolve));
}

function executorFor(
  children: FakeChild[],
  options: Omit<LocalTransformerExecutorOptions, "spawnChild"> = {},
  onSpawnEnv?: (env: NodeJS.ProcessEnv) => void,
  fakePid?: number
) {
  return new LocalTransformerExecutor({
    deadlineMs: 100,
    killGraceMs: 10,
    termGraceMs: 10,
    ...options,
    readChildRssBytes: options.readChildRssBytes ?? (() => null),
    spawnChild: (_command, _args, spawnOptions) => {
      onSpawnEnv?.(spawnOptions.env);
      const child = new FakeChild(fakePid);
      children.push(child);
      return child as unknown as TransformerChild;
    },
  });
}

function assertCode(code: string) {
  return (error: unknown) => error instanceof LocalTransformerExecutorError && error.code === code;
}

function restoreEnv(name: string, previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = previous;
  }
}

function promiseState(promise: Promise<unknown>) {
  return Promise.race([
    promise.then(
      () => "settled",
      () => "settled"
    ),
    delay(5).then(() => "pending"),
  ]);
}

test("local transformer executor accepts only an exact current-generation reply", async () => {
  const children: FakeChild[] = [];
  const executor = executorFor(children);
  const work = executor.embed("private input", "backend-a", { modelId: "model" });
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const child = children[0];
  assert.ok(child);
  const job = child.job();

  child.reply({ ...job, generation: job.generation + 1, vector: [9] });
  child.reply({ ...job, attempt: job.attempt + 1, vector: [9] });
  child.reply({ ...job, backendIdentity: "forged", vector: [9] });
  await afterIo();
  assert.equal(await promiseState(work), "pending", "forged or stale replies cannot settle work");

  child.reply({ ...job, vector: [1, 2, 3] });
  assert.deepEqual(Array.from(await work), [1, 2, 3]);
  const second = executor.embed("second input", "backend-a", { modelId: "model" });
  const secondJob = JSON.parse(child.writes[1] ?? "{}") as {
    attempt: number;
    jobId: string;
    generation: number;
    backendIdentity: string;
  };
  assert.equal(secondJob.attempt, job.attempt + 1, "job attempt ordinals must advance across submissions");
  child.reply({ ...secondJob, vector: [4, 5, 6] });
  assert.deepEqual(Array.from(await second), [4, 5, 6]);
  child.onEnd = () => child.exit();
  await executor.close();
});

/**
 * Answers jobs the way the real child reads them (local-transformer-child.ts):
 * one readline over stdin, so a job line is split wherever readline splits it.
 * A line that does not parse is answered with an empty job id, as the child's
 * rejectJob(null) does. A parsed job is answered with a vector holding its
 * text length, so a test can tell the child saw the whole text.
 */
function readLikeChild(child: FakeChild) {
  const input = new PassThrough();
  const lines = createInterface({ crlfDelay: Number.POSITIVE_INFINITY, input });
  lines.on("line", (line) => {
    try {
      const job = JSON.parse(line) as { attempt: number; backendIdentity: string; generation: number; jobId: string; text: string };
      child.reply({ ...job, text: undefined, vector: [job.text.length] });
    } catch {
      child.reply({ attempt: -1, backendIdentity: "", error: "transformer_compute_failed", generation: -1, jobId: "" });
    }
  });
  child.onWrite = (value) => {
    input.write(value);
  };
  child.onKill = () => child.exit(0, "SIGTERM");
}

for (const [name, text] of [
  ["U+2028 LINE SEPARATOR", "before\u2028after"],
  ["U+2029 PARAGRAPH SEPARATOR", "before\u2029after"],
  ["both separators with CRLF", "a\u2028b\r\nc\u2029d\r\ne"],
] as const) {
  test(`a job whose text holds ${name} reaches the child whole and returns its vector`, async () => {
    const children: FakeChild[] = [];
    const executor = executorFor(children, { deadlineMs: 2000 });
    const work = executor.embed(text, "backend-a", {});
    // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
    const child = children[0];
    assert.ok(child);
    readLikeChild(child);
    // The job was written before the child reader existed; replay it through the reader.
    for (const written of child.writes) {
      child.onWrite?.(written);
    }
    assert.deepEqual(Array.from(await work), [text.length]);
    child.onEnd = () => child.exit();
    await executor.close();
  });
}

test("the real child reads a job whose text holds a line separator and answers it by id", async () => {
  // No model is available here, so the child answers with its compute failure.
  // That reply carries the job id: before the fix the line was split in two,
  // both halves were answered with an empty id, and the job waited out its deadline.
  const executor = new LocalTransformerExecutor({ deadlineMs: 30_000 });
  try {
    await assert.rejects(
      executor.embed("before\u2028after\u2029end", "backend-a", { modelId: "no-such-model", allowRemoteModels: false }),
      assertCode("transformer_compute_failed")
    );
  } finally {
    await executor.close();
  }
});

test("a child line the parent cannot read ends that child at once with a named reason, not a deadline", async () => {
  const children: FakeChild[] = [];
  const executor = executorFor(children, { deadlineMs: 400, termGraceMs: 10 });
  const first = executor.embed("first", "backend-a", {});
  const second = executor.embed("second", "backend-a", {});
  const outcomes = [first, second].map((job) =>
    job.then(
      () => "resolved",
      (error: unknown) => (error instanceof LocalTransformerExecutorError ? error.code : "other")
    )
  );
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const child = children[0];
  assert.ok(child);
  child.onKill = () => child.exit(0, "SIGTERM");
  child.stdout.write("{not json\n");
  await afterIo();
  assert.deepEqual(child.signals, ["SIGTERM"], "the child is ended on the first unreadable line, not after the deadline");
  child.exit(0, "SIGTERM");
  assert.deepEqual(await Promise.all(outcomes), ["transformer_unmatched_reply", "transformer_unmatched_reply"]);
});

test("a child reply with no job id ends that child at once with the same named reason", async () => {
  const children: FakeChild[] = [];
  const executor = executorFor(children, { deadlineMs: 400, termGraceMs: 10 });
  const work = executor.embed("input", "backend-a", {});
  const outcome = work.then(
    () => "resolved",
    (error: unknown) => (error instanceof LocalTransformerExecutorError ? error.code : "other")
  );
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const child = children[0];
  assert.ok(child);
  child.onKill = () => child.exit(0, "SIGTERM");
  child.reply({ attempt: -1, backendIdentity: "", error: "transformer_compute_failed", generation: -1, jobId: "" });
  await afterIo();
  child.exit(0, "SIGTERM");
  assert.equal(await outcome, "transformer_unmatched_reply");
});

for (const [name, line] of [
  ["null", "null"],
  ["a number", "7"],
  ["a string", '"reply"'],
  ["an array", "[]"],
  ["an object with a non-string job id", '{"jobId":7,"generation":0}'],
  ["an object with a non-integer generation", '{"jobId":"job","generation":0.5}'],
] as const) {
  test(`a child reply containing ${name} ends that child at once with the same named reason`, async () => {
    const children: FakeChild[] = [];
    const executor = executorFor(children, { deadlineMs: 400, termGraceMs: 10 });
    const work = executor.embed("input", "backend-a", {});
    const outcome = work.then(
      () => "resolved",
      (error: unknown) => (error instanceof LocalTransformerExecutorError ? error.code : "other")
    );
    const child = children[0];
    assert.ok(child);
    child.onKill = () => child.exit(0, "SIGTERM");
    child.stdout.write(`${line}\n`);
    await afterIo();
    assert.deepEqual(child.signals, ["SIGTERM"], "the child is ended on an invalid reply, not after the deadline");
    child.exit(0, "SIGTERM");
    assert.equal(await outcome, "transformer_unmatched_reply");
  });
}

test("local transformer executor bounds parent admission before writing and recovers after a reply", async () => {
  const children: FakeChild[] = [];
  const executor = executorFor(children, { queueLimit: 1, workLimit: 1 });
  const first = executor.embed("first", "backend-a", {});
  const second = executor.embed("second", "backend-a", {});
  await assert.rejects(executor.embed("third private input", "backend-a", {}), assertCode("transformer_work_busy"));
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const child = children[0];
  assert.ok(child);
  assert.equal(child.writes.length, 2, "saturated admission must not write a third job");
  assert.equal(children.length, 1, "saturated admission must not spawn another child");

  const firstJob = JSON.parse(child.writes[0] ?? "{}") as Record<string, unknown>;
  child.reply({ ...firstJob, vector: [1] });
  await assert.doesNotReject(first);
  const third = executor.embed("third", "backend-a", {});
  assert.equal(child.writes.length, 3, "a settled job restores exactly one admission slot");
  const secondJob = JSON.parse(child.writes[1] ?? "{}") as Record<string, unknown>;
  const thirdJob = JSON.parse(child.writes[2] ?? "{}") as Record<string, unknown>;
  child.reply({ ...secondJob, vector: [2] });
  child.reply({ ...thirdJob, vector: [3] });
  await assert.doesNotReject(Promise.all([second, third]));
  child.onEnd = () => child.exit();
  await executor.close();
});

test("PDPP_LOCAL_TRANSFORMER_WORK_LIMIT=2 forwards that value to the child env (proves the override path, not a specific default)", async () => {
  // Regression for the stale hardcoded DEFAULT_WORK_LIMIT=1: proves the
  // executor forwards a >1 workLimit to the child when configured to.
  // Deliberately does NOT assert on the *unconfigured* default reached via
  // embedding-concurrency.ts's resolveEmbeddingConcurrency() (which reads
  // the REAL host/cgroup state) — see the identical note in
  // test/semantic-work-admission.test.ts for why that default correctly
  // (by design) floors to 1 in this exact sandbox. Injectable-probe
  // coverage of the derivation itself lives in test/cpu-quota.test.ts and
  // test/embedding-concurrency.test.ts.
  const previous = process.env.PDPP_LOCAL_TRANSFORMER_WORK_LIMIT;
  process.env.PDPP_LOCAL_TRANSFORMER_WORK_LIMIT = "2";
  const children: FakeChild[] = [];
  let capturedEnv: NodeJS.ProcessEnv | undefined;
  try {
    const executor = executorFor(children, {}, (env) => {
      capturedEnv = env;
    });
    const first = executor.embed("first", "backend-a", {});
    assert.ok(capturedEnv, "spawnChild must have been called");
    assert.equal(capturedEnv?.PDPP_LOCAL_TRANSFORMER_WORK_LIMIT, "2");
    // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
    const child = children[0];
    assert.ok(child);
    const firstJob = JSON.parse(child.writes[0] ?? "{}") as Record<string, unknown>;
    child.reply({ ...firstJob, vector: [1] });
    await assert.doesNotReject(first);
    child.onEnd = () => child.exit();
    await executor.close();
  } finally {
    restoreEnv("PDPP_LOCAL_TRANSFORMER_WORK_LIMIT", previous);
  }
});

test("unexpected child exit fences and rejects the generation after confirmed exit", async () => {
  const children: FakeChild[] = [];
  const sampledPids: number[] = [];
  const executor = executorFor(
    children,
    {
      readChildRssBytes: (pid) => {
        if (pid !== undefined) {
          sampledPids.push(pid);
        }
        return null;
      },
    },
    undefined,
    process.pid
  );
  const work = executor.embed("input", "backend-a", {});
  children[0]?.exit();
  await assert.rejects(work, assertCode("transformer_child_exited"));
  assert.ok(sampledPids.includes(process.pid), "the fake PID collision must reach the injected reader");
  assert.deepEqual(executor.telemetry(), {
    childHighWater: 0,
    childPid: null,
    childQueueDepth: 0,
    childRssBytes: null,
    generation: 1,
    peakChildRssBytes: 0,
    pendingJobs: 0,
    stopped: false,
    terminating: false,
  });
  await executor.close();
});

test("deadline fences immediately, then rejects only after confirmed TERM exit", async () => {
  const children: FakeChild[] = [];
  // The grace period never elapses here: the test confirms the exit by hand, so
  // a slow host cannot push the executor from TERM to KILL. The KILL-after-grace
  // path is covered by the TERM-ignore test below.
  const executor = executorFor(children, { deadlineMs: 5, termGraceMs: 60_000 });
  const work = executor.embed("input", "backend-a", {});
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const child = children[0];
  assert.ok(child);
  await delay(7);
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.reply({ ...child.job(), vector: [99] });
  await afterIo();
  assert.equal(await promiseState(work), "pending", "a late reply cannot escape the deadline fence");
  child.exit(0, "SIGTERM");
  await assert.rejects(work, assertCode("transformer_deadline"));
  assert.deepEqual(child.signals, ["SIGTERM"]);
  assert.equal(executor.telemetry().pendingJobs, 0);
  assert.equal(executor.telemetry().childPid, null, "confirmed exit leaves no tracked child");
});

test("TERM-ignore uses KILL and still waits for confirmed exit before cleanup", async () => {
  const children: FakeChild[] = [];
  const termGraceMs = 50;
  const executor = executorFor(children, { deadlineMs: 5, killGraceMs: 15, termGraceMs });
  const work = executor.embed("input", "backend-a", {});
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const child = children[0];
  assert.ok(child);
  const sentAt = new Map<NodeJS.Signals, number>();
  child.onKill = (signal) => {
    sentAt.set(signal, performance.now());
    if (signal === "SIGKILL") {
      child.exit(0, signal);
    }
  };

  await assert.rejects(work, assertCode("transformer_deadline"));
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  // A lower bound only: a slow host can delay KILL, never bring it forward.
  // Timers may fire up to 1 ms early, hence the 1 ms allowance.
  const graceObservedMs = (sentAt.get("SIGKILL") ?? 0) - (sentAt.get("SIGTERM") ?? 0);
  assert.ok(
    graceObservedMs >= termGraceMs - 1,
    `KILL came ${graceObservedMs.toFixed(1)} ms after TERM, before the ${termGraceMs} ms grace ended`
  );
  assert.equal(executor.telemetry().childPid, null, "KILL exit is confirmed before child state is released");
});

test("termination rejects new admission and cannot replace before the old child exits", async () => {
  const children: FakeChild[] = [];
  const executor = executorFor(children, { deadlineMs: 5, killGraceMs: 40, termGraceMs: 40 });
  const first = executor.embed("input", "backend-a", {});
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const firstChild = children[0];
  assert.ok(firstChild);
  await delay(10);
  await assert.rejects(executor.embed("new input", "backend-a", {}), assertCode("transformer_terminating"));
  assert.equal(children.length, 1, "no replacement starts while termination is unresolved");

  firstChild.exit();
  await assert.rejects(first, assertCode("transformer_deadline"));
  const second = executor.embed("new input", "backend-a", {});
  assert.equal(children.length, 2, "replacement starts only after confirmed old exit");
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const secondChild = children[1];
  assert.ok(secondChild);
  secondChild.reply({ ...secondChild.job(), vector: [2] });
  await assert.doesNotReject(second);
  secondChild.onEnd = () => secondChild.exit();
  await executor.close();
});

test("local backend keeps semantic preflight available across a confirmed deadline and replacement generation", async () => {
  const children: FakeChild[] = [];
  const backend = makeLocalTransformerBackend(
    {
      cacheDir: "/tmp/pdpp-test-transformer-cache",
      dimensions: 3,
      distanceMetric: "cosine",
      downloadAllowed: true,
      dtype: "q4",
      languageBias: { note: "test", primary: "en" },
      modelId: "test-model",
      profileId: "test",
    },
    {
      executorOptions: {
        deadlineMs: 5,
        killGraceMs: 20,
        readChildRssBytes: () => null,
        spawnChild: () => {
          const child = new FakeChild();
          children.push(child);
          return child as unknown as TransformerChild;
        },
        termGraceMs: 20,
      },
    }
  );
  const first = backend.embedDocument("first");
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const firstChild = children[0];
  assert.ok(firstChild);
  firstChild.onKill = (signal) => {
    if (signal === "SIGTERM") {
      firstChild.exit(0, signal);
    }
  };
  await assert.rejects(first, assertCode("transformer_deadline"));
  assert.equal(backend.available(), true, "a confirmed lifecycle failure must not deadlock preflight");

  const second = backend.embedDocument("second");
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const secondChild = children[1];
  assert.ok(secondChild, "the confirmed old exit permits a replacement generation");
  secondChild.reply({ ...secondChild.job(), vector: [0.1, 0.2, 0.3] });
  assert.deepEqual(
    Array.from(await second).map((value) => Number(value.toFixed(6))),
    [0.1, 0.2, 0.3]
  );
  secondChild.onEnd = () => secondChild.exit();
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const close = backend.close;
  assert.ok(close, "local transformer backend exposes a close operation");
  await close();
});

test("boot warmup triggers the configured backend after yielding without blocking the caller", async () => {
  let resolvePreparation!: () => void;
  let preparationCalls = 0;
  const backend = {
    ...makeStubBackend(),
    prepare: () => {
      preparationCalls += 1;
      return new Promise<void>((resolve) => {
        resolvePreparation = resolve;
      });
    },
  };
  configureSemanticBackend(backend);
  try {
    const scheduled = scheduleSemanticEmbeddingWarmup();
    assert.equal(preparationCalls, 0, "boot scheduling must yield before invoking provider work");
    await afterIo();
    assert.equal(preparationCalls, 1, "boot scheduling must trigger the configured embedding authority");
    resolvePreparation();
    await scheduled;
  } finally {
    configureSemanticBackend(null);
  }
});

test("local backend coalesces concurrent warmers into one provider job", async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdpp-warm-single-flight-"));
  const children: FakeChild[] = [];
  const backend = makeLocalTransformerBackend(
    {
      cacheDir,
      dimensions: 3,
      distanceMetric: "cosine",
      downloadAllowed: true,
      dtype: "q4",
      languageBias: { note: "test", primary: "en" },
      modelId: "test-model",
      profileId: "test",
    },
    {
      executorOptions: {
        readChildRssBytes: () => null,
        spawnChild: () => {
          const child = new FakeChild();
          children.push(child);
          return child as unknown as TransformerChild;
        },
      },
    }
  );
  try {
    const first = backend.prepare?.();
    const second = backend.prepare?.();
    assert.ok(first);
    assert.equal(first, second, "concurrent warmers must share one in-flight promise");
    assert.equal(children.length, 1, "concurrent warmers must spawn one transformer child");
    const [child] = children;
    assert.ok(child);
    child.reply({ ...child.job(), vector: [0.1, 0.2, 0.3] });
    await Promise.all([first, second]);
    const status = backend.warmStatus?.();
    assert.ok(status);
    assert.equal(status.status, "ready");
    child.onEnd = () => child.exit();
  } finally {
    if (backend.close) {
      await backend.close();
    }
    fs.rmSync(cacheDir, { force: true, recursive: true });
  }
});

test("download-disabled local mode is ready lexical-only and does not spawn a warmer", async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdpp-warm-disabled-"));
  const children: FakeChild[] = [];
  const backend = makeLocalTransformerBackend(
    {
      cacheDir,
      dimensions: 3,
      distanceMetric: "cosine",
      downloadAllowed: false,
      dtype: "q4",
      languageBias: { note: "test", primary: "en" },
      modelId: "test-model",
      profileId: "test",
    },
    {
      executorOptions: {
        readChildRssBytes: () => null,
        spawnChild: () => {
          const child = new FakeChild();
          children.push(child);
          return child as unknown as TransformerChild;
        },
      },
    }
  );
  try {
    const status = backend.warmStatus?.();
    assert.ok(status);
    assert.equal(status.status, "ready");
    assert.equal(status.mode, "lexical_only");
    await backend.prepare?.();
    assert.equal(children.length, 0, "disabled downloads must not start provider work");
    assert.equal(backend.available(), false, "semantic availability remains off without a cached model");
  } finally {
    await backend.close?.();
    fs.rmSync(cacheDir, { force: true, recursive: true });
  }
});

test("warmup failure is recorded without turning preparation into a boot rejection", async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdpp-warm-failure-"));
  const children: FakeChild[] = [];
  const backend = makeLocalTransformerBackend(
    {
      cacheDir,
      dimensions: 3,
      distanceMetric: "cosine",
      downloadAllowed: true,
      dtype: "q4",
      languageBias: { note: "test", primary: "en" },
      modelId: "test-model",
      profileId: "test",
    },
    {
      executorOptions: {
        readChildRssBytes: () => null,
        spawnChild: () => {
          const child = new FakeChild();
          children.push(child);
          return child as unknown as TransformerChild;
        },
      },
    }
  );
  configureSemanticBackend(backend);
  try {
    const scheduled = scheduleSemanticEmbeddingWarmup();
    await afterIo();
    const [child] = children;
    assert.ok(child);
    child.reply({ ...child.job(), error: "provider unavailable" });
    await scheduled;
    const status = backend.warmStatus?.();
    assert.equal(status?.status, "failed");
    assert.equal(status?.error, "transformer_compute_failed");
    child.onEnd = () => child.exit();
  } finally {
    configureSemanticBackend(null);
    await backend.close?.();
    fs.rmSync(cacheDir, { force: true, recursive: true });
  }
});

test("a restart with a complete cache reports ready and reuses it without spawning", async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdpp-warm-restart-"));
  fs.mkdirSync(path.join(cacheDir, "test-model", "onnx"), { recursive: true });
  fs.writeFileSync(path.join(cacheDir, "test-model", "config.json"), "{}\n");
  fs.writeFileSync(path.join(cacheDir, "test-model", "onnx", "model_q4.onnx"), "cached-model\n");
  const children: FakeChild[] = [];
  const backend = makeLocalTransformerBackend(
    {
      cacheDir,
      dimensions: 3,
      distanceMetric: "cosine",
      downloadAllowed: false,
      dtype: "q4",
      languageBias: { note: "test", primary: "en" },
      modelId: "test-model",
      profileId: "test",
    },
    {
      executorOptions: {
        readChildRssBytes: () => null,
        spawnChild: () => {
          const child = new FakeChild();
          children.push(child);
          return child as unknown as TransformerChild;
        },
      },
    }
  );
  try {
    const status = backend.warmStatus?.();
    assert.ok(status);
    assert.equal(status.status, "ready");
    assert.equal(status.mode, "semantic");
    assert.equal(status.cache_files, 2);
    assert.ok(status.cache_bytes > 0);
    await backend.prepare?.();
    assert.equal(children.length, 0, "a complete persistent cache must be reused after restart");
  } finally {
    await backend.close?.();
    fs.rmSync(cacheDir, { force: true, recursive: true });
  }
});

test("spawn and stdin failure fence safely without exposing source input", async () => {
  const spawnFailure = new LocalTransformerExecutor({
    spawnChild: () => {
      throw new Error("do not expose this");
    },
  });
  await assert.rejects(spawnFailure.embed("secret input", "backend-a", {}), (error: unknown) => {
    assert.doesNotMatch(String(error), SPAWN_PRIVACY_PATTERN);
    return assertCode("transformer_spawn_failed")(error);
  });

  const children: FakeChild[] = [];
  const executor = executorFor(children);
  const child = new FakeChild();
  child.stdin.write = () => {
    throw new Error("stdin failure with secret input");
  };
  child.onKill = (signal) => {
    if (signal === "SIGTERM") {
      child.exit(0, signal);
    }
  };
  const writingExecutor = new LocalTransformerExecutor({
    deadlineMs: 100,
    killGraceMs: 10,
    readChildRssBytes: () => null,
    spawnChild: () => {
      children.push(child);
      return child as unknown as TransformerChild;
    },
    termGraceMs: 10,
  });
  const work = writingExecutor.embed("secret input", "backend-a", {});
  await assert.rejects(work, (error: unknown) => {
    assert.doesNotMatch(String(error), STDIN_PRIVACY_PATTERN);
    return assertCode("transformer_child_io_failed")(error);
  });
  assert.equal(writingExecutor.telemetry().pendingJobs, 0);

  const asyncErrorChildren: FakeChild[] = [];
  const asyncErrorExecutor = executorFor(asyncErrorChildren);
  const asyncErrorWork = asyncErrorExecutor.embed("secret input", "backend-a", {});
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const asyncErrorChild = asyncErrorChildren[0];
  assert.ok(asyncErrorChild);
  asyncErrorChild.onKill = (signal) => {
    if (signal === "SIGTERM") {
      asyncErrorChild.exit(0, signal);
    }
  };
  asyncErrorChild.emit("error", new Error("spawn diagnostic must not escape"));
  await assert.rejects(asyncErrorWork, assertCode("transformer_child_io_failed"));
  assert.equal(asyncErrorExecutor.telemetry().pendingJobs, 0);
  await executor.close();
});

test("KILL-unconfirmed invokes fail-stop and deliberately retains generation promises", async () => {
  const children: FakeChild[] = [];
  const failStops: string[] = [];
  let failStopped!: () => void;
  // Wait for the fail-stop itself rather than a fixed delay: under CPU
  // contention the deadline -> TERM -> KILL -> fail-stop timer chain can take
  // longer than any fixed sleep.
  const failStopReached = new Promise<void>((resolve) => {
    failStopped = resolve;
  });
  const executor = executorFor(children, {
    deadlineMs: 5,
    failStop: (reason) => {
      failStops.push(reason);
      failStopped();
    },
    killGraceMs: 5,
    termGraceMs: 5,
  });
  const work = executor.embed("input", "backend-a", {});
  await failStopReached;
  assert.deepEqual(children[0]?.signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(failStops, ["transformer_exit_unconfirmed"]);
  assert.equal(await promiseState(work), "pending", "unconfirmed compute must retain its permit-bearing promise");
  assert.equal(executor.telemetry().pendingJobs, 1);
  assert.equal(executor.telemetry().stopped, true);
  await assert.rejects(executor.embed("new input", "backend-a", {}), assertCode("transformer_fail_stop"));
});

test("close handles an already-exited child without waiting a full grace period", async () => {
  const children: FakeChild[] = [];
  // A grace far longer than the bound below: a close that waited for it would
  // lose the race no matter how loaded the host is.
  const executor = executorFor(children, { termGraceMs: 60_000 });
  const work = executor.embed("input", "backend-a", {});
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const child = children[0];
  assert.ok(child);
  child.onEnd = () => child.exit();
  let bound: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    executor.close().then(() => "closed"),
    new Promise<string>((resolve) => {
      bound = setTimeout(() => resolve("waited for the grace"), 10_000);
    }),
  ]);
  clearTimeout(bound);
  assert.equal(outcome, "closed", "already-exited child must not consume a full termination grace");
  await assert.rejects(work, assertCode("transformer_closed"));
  await assert.rejects(executor.embed("new input", "backend-a", {}), assertCode("transformer_closed"));
  assert.equal(executor.telemetry().childPid, null);
});

test("production local mode reads the supplied supervisor contract environment", () => {
  assert.throws(
    () =>
      resolveSemanticBackendFromEnv({
        NODE_ENV: "production",
        PDPP_SEMANTIC_EMBEDDING_BACKEND: "local",
      }),
    SUPERVISOR_CONTRACT_PATTERN
  );
  assert.doesNotThrow(() =>
    resolveSemanticBackendFromEnv({
      NODE_ENV: "production",
      PDPP_EMBEDDING_DOWNLOAD_ALLOWED: "0",
      PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT: "1",
      PDPP_SEMANTIC_EMBEDDING_BACKEND: "local",
    })
  );
});

test("a deadline tears the child down for everyone, but only the job that ran past it is told it timed out", async () => {
  const children: FakeChild[] = [];
  const executor = executorFor(children, { deadlineMs: 60, termGraceMs: 60_000 });
  const slow = executor.embed("slow input", "backend-a", {});
  const slowOutcome = slow.then(
    () => "resolved",
    (error: unknown) => (error instanceof LocalTransformerExecutorError ? error.code : "other")
  );
  await delay(30);
  const queuedA = executor.embed("queued a", "backend-a", {});
  const queuedB = executor.embed("queued b", "backend-a", {});
  const queuedOutcomes = [queuedA, queuedB].map((job) =>
    job.then(
      () => "resolved",
      (error: unknown) => (error instanceof LocalTransformerExecutorError ? error.code : "other")
    )
  );
  const child = children[0];
  assert.ok(child);
  await delay(45);
  assert.deepEqual(child.signals, ["SIGTERM"], "the slow job's deadline began the teardown");
  child.exit(0, "SIGTERM");

  assert.equal(await slowOutcome, "transformer_deadline", "the job that ran past the deadline is the one that timed out");
  assert.deepEqual(
    await Promise.all(queuedOutcomes),
    ["transformer_session_restarted", "transformer_session_restarted"],
    "jobs that were only waiting on the same child are told the session restarted, not that they timed out"
  );
});

test("a job's deadline runs from when the child starts it, not from when it was queued", async () => {
  const children: FakeChild[] = [];
  const executor = executorFor(children, { deadlineMs: 60, termGraceMs: 60_000 });
  const work = executor.embed("input", "backend-a", {});
  const child = children[0];
  assert.ok(child);
  await delay(40);
  child.reply({ ...child.job(), started: true });
  await delay(40);
  assert.deepEqual(child.signals, [], "80 ms after submit, 40 ms after start: inside the 60 ms run budget");
  child.reply({ ...child.job(), vector: [1] });
  assert.deepEqual(Array.from(await work), [1]);
});

test("a job the child never starts still times out, and the deadline log names queue wait, run time and text length", async () => {
  const children: FakeChild[] = [];
  const executor = executorFor(children, { deadlineMs: 20, termGraceMs: 60_000 });
  const logged: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    logged.push(args.join(" "));
  };
  try {
    const work = executor.embed("twelve chars", "backend-a", {});
    const child = children[0];
    assert.ok(child);
    await delay(30);
    child.exit(0, "SIGTERM");
    await assert.rejects(work, assertCode("transformer_deadline"));
  } finally {
    console.warn = originalWarn;
  }
  const line = logged.find((entry) => entry.includes("[local-transformer] deadline"));
  assert.ok(line, "one line per deadline firing");
  const detail = JSON.parse(line.slice(line.indexOf("{"))) as Record<string, number>;
  assert.equal(detail.text_chars, 12, "a length, never the text");
  assert.ok((detail.queue_wait_ms ?? 0) >= 15, "never started: all of the wait was queue wait");
  assert.equal(detail.run_ms, 0);
  assert.ok(!line.includes("twelve chars"));
});

test("a waiting job's queue timer does not tear down a child that is busy running another job; the running job takes the blame", async () => {
  const children: FakeChild[] = [];
  const executor = executorFor(children, { deadlineMs: 60, termGraceMs: 60_000 });
  const outcome = (job: Promise<unknown>) =>
    job.then(
      () => "resolved",
      (error: unknown) => (error instanceof LocalTransformerExecutorError ? error.code : "other")
    );
  const running = executor.embed("running", "backend-a", {});
  const runningOutcome = outcome(running);
  const child = children[0];
  assert.ok(child);
  await delay(10);
  const waiting = executor.embed("waiting", "backend-a", {});
  const waitingOutcome = outcome(waiting);
  await delay(30);
  child.reply({ ...JSON.parse(child.writes[0] ?? "{}"), started: true });
  await delay(40);
  assert.deepEqual(child.signals, [], "the waiting job's queue timer (60 ms after its submit) passed; the child is busy, not silent");
  await delay(45);
  assert.deepEqual(child.signals, ["SIGTERM"], "the running job's own run deadline began the teardown");
  child.exit(0, "SIGTERM");
  assert.equal(await runningOutcome, "transformer_deadline");
  assert.equal(await waitingOutcome, "transformer_session_restarted");
});

test("silent child deadline reports started jobs and observed child state", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const children: FakeChild[] = [];
  const executor = executorFor(children, { deadlineMs: 30_000 });
  const warn = t.mock.method(console, "warn", () => undefined);
  const work = executor.embed("private input", "backend-a", {});
  const rejected = assert.rejects(work, assertCode("transformer_deadline"));
  const [child] = children;
  assert.ok(child);
  child.onKill = () => child.exit(0, "SIGTERM");
  t.mock.timers.tick(30_001);
  await rejected;
  const line = String(warn.mock.calls[0]?.arguments[0]);
  const detail = JSON.parse(line.slice(line.indexOf("{")));
  assert.equal(detail.pending_jobs, 1);
  assert.equal(detail.started_jobs, 0);
  assert.equal(detail.run_ms, 0);
  assert.equal(detail.queue_wait_ms, 30_001);
  assert.equal(detail.timer_lag_ms, 1);
  assert.deepEqual(detail.child_state, {
    active: null,
    exit_confirmed: false,
    fenced: false,
    generation: 0,
    last_reply_age_ms: null,
    pid: child.pid,
    queue_depth: null,
    terminating: false,
  });
  assert.ok(!line.includes("private input"));
  await executor.close();
});

test("long queue wait can follow healthy job turnover before a child stops starting jobs", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const children: FakeChild[] = [];
  const executor = executorFor(children, { deadlineMs: 30_000, workLimit: 1 });
  const warn = t.mock.method(console, "warn", () => undefined);
  const ahead = Array.from({ length: 21 }, () => executor.embed("ahead", "backend-a", {}));
  const waiting = executor.embed("waiting", "backend-a", {});
  const rejected = assert.rejects(waiting, assertCode("transformer_deadline"));
  const [child] = children;
  assert.ok(child);
  const job = (index: number) => JSON.parse(child.writes[index] ?? "{}");
  child.reply({ ...job(0), started: true });
  // Keep one healthy job running across every waiting job timer, without
  // any individual run reaching its own deadline.
  t.mock.timers.tick(29_000);
  for (let index = 1; index < ahead.length; index += 1) {
    child.reply({ ...job(index - 1), vector: [1] });
    child.reply({ ...job(index), started: true });
    t.mock.timers.tick(29_000);
  }
  child.reply({ ...job(20), telemetry: { active: 1, queueDepth: 1 }, vector: [1] });
  await Promise.all(ahead);
  assert.equal(warn.mock.calls.length, 0);
  child.onKill = () => child.exit(0, "SIGTERM");
  t.mock.timers.tick(30_000);
  await rejected;
  const line = String(warn.mock.calls[0]?.arguments[0]);
  const detail = JSON.parse(line.slice(line.indexOf("{")));
  assert.equal(detail.started_jobs, 0);
  assert.equal(detail.queue_wait_ms, 639_000);
  assert.equal(detail.run_ms, 0);
  assert.equal(detail.child_state.last_reply_age_ms, 30_000);
  assert.equal(detail.child_state.active, 1, "last reply is a snapshot before the child's finally releases its slot");
  assert.equal(detail.child_state.queue_depth, 1);
  await executor.close();
});

function retryFixture() {
  const children: FakeChild[] = [];
  const backend = makeLocalTransformerBackend(
    {
      cacheDir: "/nonexistent-retry-fixture-cache",
      dimensions: 3,
      distanceMetric: "cosine",
      downloadAllowed: true,
      dtype: "q4",
      languageBias: { note: "test", primary: "en" },
      modelId: "synthetic-retry-model",
      profileId: "test",
    },
    {
      executorOptions: {
        readChildRssBytes: () => null,
        spawnChild: () => {
          const child = new FakeChild();
          children.push(child);
          child.onEnd = () => child.exit();
          child.onKill = (signal) => child.exit(0, signal);
          return child as unknown as TransformerChild;
        },
      },
    }
  );
  function childAt(index: number): FakeChild {
    const child = children[index];
    assert.ok(child, `Expected model process ${index + 1}`);
    return child;
  }
  return { backend, children, childAt };
}

test("local retry after lazy-load failure pauses, shares one fresh worker, and recovers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { backend, children, childAt } = retryFixture();
  try {
    const first = backend.embedDocument("synthetic");
    childAt(0).reply({ ...childAt(0).job(), error: "fixture load failed" });
    await assert.rejects(first, assertCode("transformer_compute_failed"));
    assert.equal(backend.available(), false);
    assert.equal(backend.warmStatus?.()?.status, "failed");
    assert.equal(backend.deviceIngestMayDeferSemantic?.(), true);
    await assert.rejects(backend.prepare?.() ?? Promise.resolve());
    t.mock.timers.tick(59_999);
    await assert.rejects(backend.prepare?.() ?? Promise.resolve());
    assert.equal(children.length, 1);
    t.mock.timers.tick(1);
    const one = backend.prepare?.();
    const two = backend.prepare?.();
    // Attach handlers before assertions even when the unfixed code rejects.
    void one?.catch(() => undefined);
    void two?.catch(() => undefined);
    assert.equal(one, two, "only one preparation is allowed after cooldown");
    await afterIo();
    assert.equal(children.length, 2, "the rejected load promise must not be reused");
    assert.equal(childAt(0).exitCode, 0, "a replacement only follows confirmed exit");
    assert.equal(backend.available(), false, "not ready while probing");
    assert.equal(backend.warmStatus?.()?.status, "failed");
    childAt(1).reply({ ...childAt(1).job(), vector: [0.1, 0.2, 0.3] });
    await Promise.all([one, two]);
    assert.equal(backend.available(), true);
    assert.equal(backend.deviceIngestMayDeferSemantic?.(), false);
    assert.equal(backend.warmStatus?.()?.status, "ready");
  } finally {
    await backend.close?.();
  }
});

test("local retry doubles failed preparation pauses up to an hour and resets on success", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { backend, children, childAt } = retryFixture();
  try {
    let attempt = backend.prepare?.();
    for (let count = 1; count <= 10; count++) {
      void attempt?.catch(() => undefined);
      await afterIo();
      assert.equal(children.length, count);
      const child = childAt(count - 1);
      child.reply({ ...child.job(), error: "fixture load failed" });
      await assert.rejects(attempt ?? Promise.resolve());
      const delay = Math.min(3_600_000, 60_000 * 2 ** (count - 1));
      t.mock.timers.tick(delay - 1);
      await assert.rejects(backend.prepare?.() ?? Promise.resolve());
      assert.equal(children.length, count);
      t.mock.timers.tick(1);
      attempt = backend.prepare?.();
    }
    void attempt?.catch(() => undefined);
    await afterIo();
    assert.equal(children.length, 11);
    childAt(10).reply({ ...childAt(10).job(), vector: [0.1, 0.2, 0.3] });
    await attempt;
    assert.equal(backend.available(), true);
    const later = backend.embedDocument("later synthetic");
    const current = childAt(10);
    current.reply({ ...JSON.parse(current.writes.at(-1) ?? "{}"), error: "later fixture load failed" });
    await assert.rejects(later);
    t.mock.timers.tick(59_999);
    await assert.rejects(backend.prepare?.() ?? Promise.resolve());
    t.mock.timers.tick(1);
    const final = backend.prepare?.();
    void final?.catch(() => undefined);
    await afterIo();
    assert.equal(children.length, 12, "successful recovery resets the delay");
    childAt(11).reply({ ...childAt(11).job(), vector: [0.1, 0.2, 0.3] });
    await final;
  } finally {
    await backend.close?.();
  }
});

test("local retry does not retry an embedding with permanent wrong dimensions", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { backend, children, childAt } = retryFixture();
  try {
    const first = backend.embedDocument("synthetic");
    childAt(0).reply({ ...childAt(0).job(), vector: [0.1] });
    await assert.rejects(first, /dimensions/);
    assert.equal(backend.available(), false);
    assert.equal(backend.warmStatus?.()?.status, "failed");
    t.mock.timers.tick(10 * 3_600_000);
    await assert.rejects(backend.prepare?.() ?? Promise.resolve());
    assert.equal(children.length, 1);
  } finally {
    await backend.close?.();
  }
});

test("local retry is nudged by reconcile without waiting for the model", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { backend, children, childAt } = retryFixture();
  configureSemanticBackend(backend);
  try {
    const first = backend.prepare?.();
    childAt(0).reply({ ...childAt(0).job(), error: "fixture load failed" });
    await assert.rejects(first ?? Promise.resolve());
    t.mock.timers.tick(60_000);
    const scope = systemScope("synthetic semantic retry observation");
    // No storage read/write is reached during the failure or in-flight retry.
    await Promise.all([observeSemanticModelReadiness(scope), observeSemanticModelReadiness(scope)]);
    await afterIo();
    assert.equal(children.length, 2);
    assert.equal(backend.available(), false);
    const warming = backend.prepare?.();
    childAt(1).reply({ ...childAt(1).job(), vector: [0.1, 0.2, 0.3] });
    await warming;
    assert.equal(backend.available(), true);
  } finally {
    configureSemanticBackend(null);
    await backend.close?.();
  }
});

test("local retry refuses a malformed vector reply rather than retrying the model", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { backend, children, childAt } = retryFixture();
  try {
    const first = backend.embedDocument("synthetic");
    childAt(0).reply({ ...childAt(0).job(), vector: null });
    await assert.rejects(first, assertCode("transformer_output_shape"));
    assert.equal(backend.warmStatus?.()?.status, "failed");
    t.mock.timers.tick(3_600_000);
    await assert.rejects(backend.prepare?.() ?? Promise.resolve());
    assert.equal(children.length, 1);
  } finally {
    await backend.close?.();
  }
});

test("local retry keeps transient preparation admission open and a normal success restores status", async () => {
  const { backend, childAt } = retryFixture();
  try {
    const first = backend.prepare?.();
    // A confirmed child exit is a transient lifecycle fault, not a model
    // failure. Device ingestion must not defer solely because of that.
    childAt(0).exit();
    await assert.rejects(first ?? Promise.resolve(), assertCode("transformer_child_exited"));
    assert.equal(backend.available(), true);
    assert.equal(backend.deviceIngestMayDeferSemantic?.(), false);
    const ordinary = backend.embedDocument("synthetic after confirmed exit");
    childAt(1).reply({ ...childAt(1).job(), vector: [0.1, 0.2, 0.3] });
    await ordinary;
    assert.equal(backend.warmStatus?.()?.status, "ready");
    assert.equal(backend.warmStatus?.()?.error, null);
  } finally {
    await backend.close?.();
  }
});

test("local retry rearms a deferred index even if the model recovered between observations", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { backend, children, childAt } = retryFixture();
  const scope = systemScope("observe a synthetic model recovery");
  const key = { connectorInstanceId: "fixture-paused", stream: "notes" };
  initDb(":memory:");
  configureSemanticBackend(backend);
  try {
    await observeSemanticModelReadiness(scope);
    const first = backend.embedDocument("synthetic");
    childAt(0).reply({ ...childAt(0).job(), error: "fixture load failed" });
    await assert.rejects(first);

    markSearchIndexDirtySqlite({ ...key, connectorId: "fixture" }, new Date().toISOString());
    // Drive the persisted backoff beyond the model's first one-minute cooldown.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal(await recordSearchIndexDirtyFailure(key, 1, SEMANTIC_MODEL_UNAVAILABLE_ERROR), true);
    }
    t.mock.timers.tick(60_000);
    assert.deepEqual(await listDirtySearchIndexScopes(10), []);

    const recovery = backend.prepare?.();
    void recovery?.catch(() => undefined);
    await afterIo();
    assert.equal(children.length, 2);
    childAt(1).reply({ ...childAt(1).job(), vector: [0.1, 0.2, 0.3] });
    await recovery;
    await observeSemanticModelReadiness(scope);
    assert.deepEqual((await listDirtySearchIndexScopes(10)).map((entry) => entry.connectorInstanceId), [
      key.connectorInstanceId,
    ]);
  } finally {
    configureSemanticBackend(null);
    await backend.close?.();
    closeDb();
  }
});

test("local retry treats a non-numeric vector component as a permanent output fault", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { backend, children, childAt } = retryFixture();
  try {
    const first = backend.embedDocument("synthetic");
    childAt(0).reply({ ...childAt(0).job(), vector: [0.1, null, 0.3] });
    await assert.rejects(first, assertCode("transformer_output_shape"));
    t.mock.timers.tick(3_600_000);
    await assert.rejects(backend.prepare?.() ?? Promise.resolve());
    assert.equal(backend.warmStatus?.()?.status, "failed");
    assert.equal(children.length, 1);
  } finally {
    await backend.close?.();
  }
});

test("local retry rejects preparation after a concurrent job proves the model is broken", async () => {
  const { backend, childAt } = retryFixture();
  try {
    const preparing = backend.prepare?.() ?? Promise.resolve();
    void preparing.catch(() => undefined);
    const job = backend.embedDocument("synthetic");
    const [preparationRequest, concurrentRequest] = childAt(0).writes.map((line) => JSON.parse(line));
    childAt(0).reply({ ...concurrentRequest, vector: [0.1] });
    await assert.rejects(job, /dimensions/);
    childAt(0).reply({ ...preparationRequest, vector: [0.1, 0.2, 0.3] });
    await assert.rejects(preparing, /dimensions/);
    assert.equal(backend.warmStatus?.()?.status, "failed");
    assert.equal(backend.available(), false);
  } finally {
    await backend.close?.();
  }
});
