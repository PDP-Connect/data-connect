#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import process from "node:process";

import { prepareFirstBoot } from "./core-first-boot.ts";

const children = new Map<string, ChildProcess>();
let shuttingDown = false;
let exitCode = 0;

const DEFAULT_XVFB_DISPLAY = ":99";
const DEFAULT_XVFB_SCREEN = "1920x1080x24";
const XVFB_START_TIMEOUT_MS = 10_000;
const DISPLAY_RE = /^:\d+$/u;
const SCREEN_RE = /^\d+x\d+x(?:8|16|24|32)$/u;
const REFERENCE_READY_POLL_MS = 100;
const DEFAULT_REFERENCE_READY_FILE = "/tmp/pdpp-reference-ready";
const DEFAULT_REFERENCE_START_FILE = "/tmp/pdpp-reference-start";
const DEFAULT_REFERENCE_PREPARING_FILE = "/tmp/pdpp-reference-preparing";

function configuredDisplay(): string {
  const display = process.env.PDPP_XVFB_DISPLAY?.trim() || DEFAULT_XVFB_DISPLAY;
  if (!DISPLAY_RE.test(display)) {
    throw new Error(`PDPP_XVFB_DISPLAY must be an X display such as :99, got ${display}`);
  }
  return display;
}

function configuredScreen(): string {
  const screen = process.env.PDPP_XVFB_SCREEN?.trim() || DEFAULT_XVFB_SCREEN;
  if (!SCREEN_RE.test(screen)) {
    throw new Error(`PDPP_XVFB_SCREEN must be WIDTHxHEIGHTxDEPTH, got ${screen}`);
  }
  return screen;
}

function displaySocket(display: string): string {
  return `/tmp/.X11-unix/X${display.slice(1)}`;
}

function start(name: string, command: string, args: string[], options: SpawnOptions) {
  const child = spawn(command, args, {
    ...options,
    stdio: "inherit",
  });
  children.set(name, child);
  // A child ends once: by exiting, or by failing to spawn, which emits "error"
  // and may never emit "exit". Both paths share this handler, and the guard
  // keeps a later duplicate event from counting the child twice.
  let ended = false;
  const onEnd = (code: number | null, signal: NodeJS.Signals | null) => {
    if (ended) {
      return;
    }
    ended = true;
    children.delete(name);
    if (code !== 0 || signal) {
      exitCode = code ?? 1;
    }
    if (shuttingDown) {
      if (children.size === 0) {
        process.exit(exitCode);
      }
      return;
    }
    shuttingDown = true;
    for (const [otherName, other] of children.entries()) {
      console.error(`[core] ${name} exited; stopping ${otherName}`);
      other.kill("SIGTERM");
    }
    if (children.size === 0) {
      process.exit(exitCode);
    }
  };
  child.on("exit", onEnd);
  child.on("error", (error) => {
    console.error(`[core] ${name} error: ${error.message}`);
    // "error" also reports a failed kill or IPC send on a running child; only a
    // child that never got a pid has ended here. A running child ends on "exit".
    if (child.pid === undefined) {
      onEnd(1, null);
    }
  });
  return child;
}

async function waitForManagedDisplay(child: ChildProcess, display: string): Promise<void> {
  const socket = displaySocket(display);
  const deadline = Date.now() + XVFB_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Xvfb exited before ${display} became ready`);
    }
    if (existsSync(socket)) {
      return;
    }
    // biome-ignore lint/performance/noAwaitInLoops: this is a bounded readiness poll for the supervisor-owned X socket
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Xvfb did not create ${socket} within ${String(XVFB_START_TIMEOUT_MS)}ms`);
}

async function startManagedDisplay(): Promise<string | undefined> {
  // This is the one deployment-level escape hatch: headless mode does not
  // need a virtual display and therefore keeps the advanced minimal path
  // free of an Xvfb child.
  if (process.env.PDPP_BROWSER_HEADLESS === "1") {
    return;
  }
  const display = configuredDisplay();
  const xvfb = start("xvfb", "Xvfb", [display, "-screen", "0", configuredScreen(), "-nolisten", "tcp", "-ac"], {
    cwd: "/app",
    env: process.env,
  });
  await waitForManagedDisplay(xvfb, display);
  console.log(`[core] managed Xvfb ready on ${display}`);
  return display;
}

function referenceReadyFile(): string {
  return process.env.PDPP_REFERENCE_READY_FILE?.trim() || DEFAULT_REFERENCE_READY_FILE;
}

/** Where the server leaves its "preparing your records" note while it builds a large store before it listens. */
function referencePreparingFile(): string {
  return process.env.PDPP_REFERENCE_PREPARING_FILE?.trim() || DEFAULT_REFERENCE_PREPARING_FILE;
}

function referenceStartFile(): string {
  return process.env.PDPP_REFERENCE_START_FILE?.trim() || DEFAULT_REFERENCE_START_FILE;
}

/**
 * Record this start attempt for the console: an id and the time it began. The console
 * shows "starting" only for a recorded attempt younger than its deadline whose ready
 * file (written below with the same id) is missing. A ready file from an earlier
 * attempt carries another id, so it does not count. Written after the old ready file
 * is cleared, before any child starts.
 */
function recordReferenceStartAttempt(startFile: string): string {
  const attempt = randomUUID();
  const record = { attempt, started_at: new Date().toISOString(), startup_deadline_seconds: referenceStartupDeadlineSeconds() };
  writeFileSync(startFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return attempt;
}

/**
 * How long this start may take before the console stops calling it "starting". A SQLite store of more than 200,000
 * records builds its record lookups once before the server listens (about 45 s for 8 million records, in a file of about
 * 2.6 GiB), so the allowance grows with the database file: 120 s plus 120 s per GiB, at most 30 minutes more.
 * PostgreSQL has no such build and no database file here, so it keeps the 120 s base.
 */
export function referenceStartupDeadlineSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const base = 120;
  const dbPath = env.PDPP_DB_PATH?.trim();
  let bytes = 0;
  if (dbPath && dbPath !== ":memory:") {
    try {
      bytes = statSync(dbPath).size;
    } catch {
      bytes = 0;
    }
  }
  return base + Math.min(30 * 60, Math.floor((bytes / 1024 ** 3) * 120));
}

function clearReferenceReadyFile(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function waitForTcpPort(child: ChildProcess, port: number): Promise<void> {
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`reference server exited before port ${String(port)} became ready`);
    }
    // biome-ignore lint/performance/noAwaitInLoops: this probe must wait between retries so it does not busy-loop during a cold start
    const listening = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port, timeout: REFERENCE_READY_POLL_MS });
      const finish = (value: boolean) => {
        socket.destroy();
        resolve(value);
      };
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.once("timeout", () => finish(false));
    });
    if (listening) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, REFERENCE_READY_POLL_MS));
  }
}

async function publishReferenceReadiness(child: ChildProcess, readyFile: string, attempt: string): Promise<void> {
  // Said once and nothing is stopped: a store that is still being prepared must not be interrupted.
  const deadlineSeconds = referenceStartupDeadlineSeconds();
  const overdue = setTimeout(() => {
    console.error(
      `[core] the reference server has not opened ports 7662 and 7663 after ${String(deadlineSeconds)} seconds; still waiting. The dashboard cannot show data until it does. Look for its last message above.`
    );
  }, deadlineSeconds * 1000);
  try {
    await Promise.all([waitForTcpPort(child, 7662), waitForTcpPort(child, 7663)]);
  } finally {
    clearTimeout(overdue);
  }
  writeFileSync(readyFile, `${JSON.stringify({ attempt })}\n`, { mode: 0o600 });
  console.log("[core] reference services ready; dashboard requests can now be served");
}

function stop(signal: NodeJS.Signals) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  for (const child of children.values()) {
    child.kill(signal);
  }
  if (children.size === 0) {
    process.exit(exitCode);
  }
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

async function main(): Promise<void> {
  // Owner setup is handled by the reference server. With no
  // PDPP_OWNER_PASSWORD it creates a single-use setup token and serves /setup;
  // do not create or log a fallback password here.
  const firstBoot = prepareFirstBoot();
  const readyFile = referenceReadyFile();
  const startFile = referenceStartFile();
  clearReferenceReadyFile(readyFile);
  const startAttempt = recordReferenceStartAttempt(startFile);
  const display = await startManagedDisplay();
  const childBaseEnv = { ...process.env };
  if (display) {
    childBaseEnv.DISPLAY = display;
  } else {
    childBaseEnv.DISPLAY = undefined;
  }

  const referenceEnv = {
    ...childBaseEnv,
    ...firstBoot.env,
    AS_PORT: "7662",
    RS_PORT: "7663",
    PDPP_AS_URL: "http://127.0.0.1:7662",
    PDPP_RS_URL: "http://127.0.0.1:7663",
    PDPP_REFERENCE_PREPARING_FILE: referencePreparingFile(),
    PDPP_REFERENCE_READY_FILE: readyFile,
  };

  const consoleEnv = {
    ...childBaseEnv,
    ...firstBoot.env,
    HOSTNAME: process.env.HOSTNAME || "0.0.0.0",
    PORT: process.env.PORT || "3000",
    PDPP_AS_URL: "http://127.0.0.1:7662",
    PDPP_RS_URL: "http://127.0.0.1:7663",
    PDPP_REFERENCE_PREPARING_FILE: referencePreparingFile(),
    PDPP_REFERENCE_READY_FILE: readyFile,
    PDPP_REFERENCE_START_FILE: startFile,
  };

  if (process.env.PDPP_CORE_RUNTIME_ORACLE === "1") {
    start(
      "runtime-oracle",
      process.execPath,
      ["--import", "tsx", "/app/scripts/core-headed-patchright-runtime-oracle.ts"],
      {
        cwd: "/app",
        env: referenceEnv,
      }
    );
    return;
  }

  const reference = start("reference", process.execPath, ["/app/reference-implementation/server/index.ts"], {
    cwd: "/app",
    env: referenceEnv,
  });
  start("console", process.execPath, ["/console/apps/console/server.js"], {
    cwd: "/console",
    env: consoleEnv,
  });
  publishReferenceReadiness(reference, readyFile, startAttempt).catch((error: unknown) => {
    if (shuttingDown) {
      return;
    }
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[core] reference readiness failed: ${detail}`);
    stop("SIGTERM");
  });
}

main().catch((error: unknown) => {
  exitCode = 1;
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[core] startup failed: ${message}`);
  stop("SIGTERM");
});
