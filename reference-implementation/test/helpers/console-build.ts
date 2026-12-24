// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  cleanupOwnedConsoleBuildAfterExit,
  createOwnedConsoleBuild,
  sharedConsoleBuild,
} from "../../../scripts/test-scratch/console-build-output.mjs";

const REFERENCE_IMPL_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const REPO_ROOT = dirname(REFERENCE_IMPL_DIR);

export const DEFAULT_CONSOLE_BUILD_DIR = ".next";

export interface ConsoleBuildPaths {
  buildIdPath: string;
  prerenderManifestPath: string;
  standaloneServerPath: string;
}

function pathsForDistDir(repoRoot: string, distDir: string): ConsoleBuildPaths {
  const buildDir = join(repoRoot, "apps/console", distDir);
  return {
    buildIdPath: join(buildDir, "BUILD_ID"),
    prerenderManifestPath: join(buildDir, "prerender-manifest.json"),
    standaloneServerPath: join(buildDir, "standalone/apps/console/server.js"),
  };
}

export function requireConsoleBuild(
  repoRoot: string = REPO_ROOT,
  distDir: string = DEFAULT_CONSOLE_BUILD_DIR
): ConsoleBuildPaths {
  const paths = pathsForDistDir(repoRoot, distDir);
  const missing = Object.values(paths).filter((path) => !existsSync(path));
  if (missing.length > 0) {
    const shard = process.env.PDPP_TEST_SHARD_INDEX;
    const shardLabel = shard === undefined ? "" : " in shard " + shard;
    const remedy =
      shard === undefined
        ? "run `pnpm --dir apps/console run build` before this test"
        : "the shard must build apps/console first (run `pnpm --dir apps/console run build` locally)";
    throw new Error(
      "Console build output is missing " +
        missing.join(", ") +
        shardLabel +
        "; " +
        remedy +
        "."
    );
  }
  return paths;
}

export interface ConsoleBuild {
  /** Set for a build made by the tests; the console child must be started with it. */
  distDir?: string;
  paths: ConsoleBuildPaths;
}

function runConsoleBuild(distDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = ["--dir", "apps/console", "run", "build"];
    const child = spawn("pnpm", args, {
      cwd: REPO_ROOT,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", PDPP_TEST_NEXT_DIST_DIR: distDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`pnpm ${args.join(" ")}: exit=${code ?? "null"} signal=${signal ?? "none"}\n${output}`));
    });
  });
}

let ownedBuild: Awaited<ReturnType<typeof createOwnedConsoleBuild>> | null = null;
let build: Promise<ConsoleBuild> | null = null;

async function findOrMakeConsoleBuild(): Promise<ConsoleBuild> {
  try {
    return { paths: requireConsoleBuild(REPO_ROOT) };
  } catch (error) {
    // CI's shard runner owns the shared build. Keep the helper's shard-specific error.
    if (process.env.CI === "true") throw error;
  }
  const consoleDir = join(REPO_ROOT, "apps/console");
  const scratchRoot = process.env.PDPP_TEST_SCRATCH_ROOT;
  let distDir: string;
  if (scratchRoot) {
    distDir = await sharedConsoleBuild(consoleDir, scratchRoot, runConsoleBuild);
  } else {
    // Run without the launcher, so no other file can share the build and this file removes it.
    ownedBuild = await createOwnedConsoleBuild(consoleDir);
    ({ distDir } = ownedBuild);
    await runConsoleBuild(distDir);
  }
  return { distDir, paths: requireConsoleBuild(REPO_ROOT, distDir) };
}

/** The complete build in the checkout, or else the one build of this test run. */
export function ensureConsoleBuild(): Promise<ConsoleBuild> {
  build ??= findOrMakeConsoleBuild();
  return build;
}

/** Removes a build that only this file used, once its console child is known to have exited. */
export async function releaseConsoleBuild(consumerExitObserved: boolean): Promise<void> {
  await cleanupOwnedConsoleBuildAfterExit(ownedBuild, consumerExitObserved);
}

/**
 * Waits until this console child reports that it is listening. A 200 from its
 * port alone does not prove that: the port is chosen free and then released,
 * so another test's server can take it first and answer in its place.
 */
export async function waitForConsoleReady(
  child: ChildProcessByStdio<null, Readable, Readable>,
  getOutput: () => string,
  timeoutMs = 20_000
): Promise<void> {
  const ready = /Ready in \d+/i;
  if (ready.test(getOutput())) return;
  await new Promise<void>((resolve, reject) => {
    // Exception: the owned Console child can fail to start; this deadline bounds that real process failure.
    const timer = setTimeout(() => finish(new Error(`Console did not report ready within ${timeoutMs}ms`)), timeoutMs);
    const onData = () => {
      if (ready.test(getOutput())) finish();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(new Error(`Console exited before ready (code=${code}, signal=${signal})`));
    const onError = (error: Error) => finish(new Error(`Console failed before ready: ${error.message}`));
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stderr.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
      if (error) reject(error);
      else resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
    }
    if (ready.test(getOutput())) finish();
  });
}
