// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// The supervisor starts on import. These fakes stand in for the processes it
// spawns, so a test can make one child fail and watch what happens to the rest.
type FakeChild = EventEmitter & {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
};

const spawned: { name: string; child: FakeChild }[] = [];

vi.mock("node:child_process", () => ({
  spawn: vi.fn((_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 1000 + spawned.length,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }) as FakeChild;
    const name = args.some((arg) => arg.includes("reference-implementation")) ? "reference" : "console";
    spawned.push({ name, child });
    return child;
  }),
}));

// Keep the reference readiness probe off the network: every probe fails, unless a test opens the ports.
const probe = vi.hoisted(() => ({ portsOpen: false }));
vi.mock("node:net", () => ({
  default: {
    createConnection: () => {
      const socket = Object.assign(new EventEmitter(), { destroy: () => undefined });
      setImmediate(() => (probe.portsOpen ? socket.emit("connect") : socket.emit("error", new Error("ECONNREFUSED"))));
      return socket;
    },
  },
}));

vi.mock("./core-first-boot.ts", () => ({ prepareFirstBoot: () => ({ env: {} }) }));

let exitSpy: ReturnType<typeof vi.spyOn>;
let signalListeners: Record<"SIGTERM" | "SIGINT", ReturnType<typeof process.listeners>>;

beforeEach(() => {
  spawned.length = 0;
  probe.portsOpen = false;
  vi.resetModules();
  vi.stubEnv("PDPP_BROWSER_HEADLESS", "1");
  vi.stubEnv("PDPP_CORE_RUNTIME_ORACLE", "");
  const directory = mkdtempSync(path.join(tmpdir(), "core-supervisor-"));
  vi.stubEnv("PDPP_REFERENCE_READY_FILE", path.join(directory, "ready"));
  vi.stubEnv("PDPP_REFERENCE_START_FILE", path.join(directory, "start"));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  signalListeners = { SIGTERM: process.listeners("SIGTERM"), SIGINT: process.listeners("SIGINT") };
});

afterEach(() => {
  // Stop the readiness probe and drop the signal handlers the import added.
  for (const { child } of spawned) {
    child.exitCode = 1;
  }
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!signalListeners[signal].includes(listener)) {
        process.removeListener(signal, listener as NodeJS.SignalsListener);
      }
    }
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function startSupervisor(): Promise<{ reference: FakeChild; console: FakeChild }> {
  await import("./core-supervisor.ts");
  await vi.waitFor(() => expect(spawned).toHaveLength(2));
  const find = (name: string) => spawned.find((entry) => entry.name === name)!.child;
  return { reference: find("reference"), console: find("console") };
}

function failToSpawn(child: FakeChild): void {
  child.pid = undefined;
  child.emit("error", Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" }));
}

test("a child that fails to spawn stops its siblings and the supervisor exits non-zero", async () => {
  const { reference, console: consoleChild } = await startSupervisor();

  failToSpawn(reference);

  expect(consoleChild.kill).toHaveBeenCalledWith("SIGTERM");
  expect(exitSpy).not.toHaveBeenCalled();

  consoleChild.emit("exit", null, "SIGTERM");

  expect(exitSpy).toHaveBeenCalledTimes(1);
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("a spawn error followed by an exit event ends the child once", async () => {
  const { reference, console: consoleChild } = await startSupervisor();

  failToSpawn(reference);
  reference.emit("exit", 1, null);

  expect(consoleChild.kill).toHaveBeenCalledTimes(1);
  expect(exitSpy).not.toHaveBeenCalled();

  consoleChild.emit("exit", null, "SIGTERM");

  expect(exitSpy).toHaveBeenCalledTimes(1);
  expect(exitSpy).toHaveBeenCalledWith(1);
});

test("an error on a running child does not end it; its exit does", async () => {
  const { reference, console: consoleChild } = await startSupervisor();

  consoleChild.emit("error", new Error("kill EPERM"));

  expect(reference.kill).not.toHaveBeenCalled();
  expect(exitSpy).not.toHaveBeenCalled();

  consoleChild.emit("exit", 2, null);
  expect(reference.kill).toHaveBeenCalledWith("SIGTERM");
  reference.emit("exit", null, "SIGTERM");

  expect(exitSpy).toHaveBeenCalledTimes(1);
});

test("each start records an attempt for the console and clears a ready file left by an earlier one", async () => {
  const readyFile = process.env.PDPP_REFERENCE_READY_FILE as string;
  const startFile = process.env.PDPP_REFERENCE_START_FILE as string;
  writeFileSync(readyFile, JSON.stringify({ attempt: "earlier-attempt" }));
  const before = Date.now();

  await startSupervisor();

  expect(existsSync(readyFile)).toBe(false);
  const recorded = JSON.parse(readFileSync(startFile, "utf8")) as { attempt: string; started_at: string };
  expect(recorded.attempt).not.toBe("earlier-attempt");
  expect(recorded.attempt).not.toBe("");
  expect(Date.parse(recorded.started_at)).toBeGreaterThanOrEqual(before - 1000);
  const consoleCall = vi.mocked(spawn).mock.calls.find(([, args]) => (args as string[]).some((arg) => arg.includes("console")));
  const consoleEnv = (consoleCall?.[2] as { env?: Record<string, string> }).env;
  expect(consoleEnv?.PDPP_REFERENCE_START_FILE).toBe(startFile);
  expect(consoleEnv?.PDPP_REFERENCE_READY_FILE).toBe(readyFile);
  // The server writes its "preparing your records" note where the console reads it.
  const referenceCall = vi.mocked(spawn).mock.calls.find(([, args]) => !(args as string[]).some((arg) => arg.includes("console")));
  const referenceEnv = (referenceCall?.[2] as { env?: Record<string, string> }).env;
  expect(consoleEnv?.PDPP_REFERENCE_PREPARING_FILE).toBeTruthy();
  expect(referenceEnv?.PDPP_REFERENCE_PREPARING_FILE).toBe(consoleEnv?.PDPP_REFERENCE_PREPARING_FILE);
});

test("the recorded start deadline grows with a SQLite database file, so a long one-time build stays Starting", async () => {
  const startFile = process.env.PDPP_REFERENCE_START_FILE as string;
  const directory = mkdtempSync(path.join(tmpdir(), "pdpp-deadline-"));
  const database = path.join(directory, "pdpp.sqlite");
  // A sparse 2.6 GiB file: the size of a store of about 8 million records, whose one-time build takes about 45 s.
  writeFileSync(database, "");
  truncateSync(database, Math.floor(2.6 * 1024 ** 3));
  vi.stubEnv("PDPP_DB_PATH", database);
  try {
    await startSupervisor();
  } finally {
    vi.unstubAllEnvs();
  }
  const recorded = JSON.parse(readFileSync(startFile, "utf8")) as { startup_deadline_seconds: number };
  expect(recorded.startup_deadline_seconds).toBeGreaterThanOrEqual(120 + 45 * 5);
  expect(recorded.startup_deadline_seconds).toBeLessThanOrEqual(120 + 30 * 60);
});

test("a start without a SQLite database file records the base deadline", async () => {
  const startFile = process.env.PDPP_REFERENCE_START_FILE as string;
  vi.stubEnv("PDPP_DB_PATH", "");
  try {
    await startSupervisor();
  } finally {
    vi.unstubAllEnvs();
  }
  expect((JSON.parse(readFileSync(startFile, "utf8")) as { startup_deadline_seconds: number }).startup_deadline_seconds).toBe(120);
});

test("once the reference server answers, the ready file carries this start's attempt id", async () => {
  const readyFile = process.env.PDPP_REFERENCE_READY_FILE as string;
  const startFile = process.env.PDPP_REFERENCE_START_FILE as string;
  probe.portsOpen = true;

  await startSupervisor();
  await vi.waitFor(() => expect(existsSync(readyFile)).toBe(true));

  const recorded = JSON.parse(readFileSync(startFile, "utf8")) as { attempt: string };
  expect(JSON.parse(readFileSync(readyFile, "utf8"))).toEqual({ attempt: recorded.attempt });
});

test("a server that is alive but never answers is named in the log once, and nothing is stopped", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { reference, console: dashboard } = await startSupervisor();
    const overdue = () => vi.mocked(console.error).mock.calls.filter(([line]) => String(line).includes("has not opened ports 7662 and 7663"));

    await vi.advanceTimersByTimeAsync(110_000);
    expect(overdue()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(overdue()).toHaveLength(1);
    expect(reference.kill).not.toHaveBeenCalled();
    expect(dashboard.kill).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
