// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chdir } from "node:process";
// biome-ignore lint/correctness/noUnresolvedImports: Biome's Node module registry does not yet recognize node:sqlite; Node and tsc resolve the built-in module.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parseArgs, resolveInspectionOptions } from "../bin/pdpp-local-collector.ts";
import {
  acquireMigrationLock,
  CollectorStateResolutionError,
  canonicalCollectorQueuePath,
  collectorStateDirectory,
  defaultCollectorStateRoot,
  MigrationLockHeldError,
  releaseMigrationLock,
  resolveCollectorQueue,
  resolveCollectorQueuePath,
  syncDirectoryDurably,
  syncFileDurably,
} from "../src/durable-state.ts";
import { LocalDeviceOutbox } from "../src/runner.ts";

const SOURCE_A = "dsrc_test_a";
const SOURCE_B = "dsrc_test_b";
const MODULE_FILE = "durable-state.js";

function withTempRoot<T>(prefix: string, callback: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return callback(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

function modulePath(installRoot: string): string {
  return join(installRoot, "dist", "local-collector", "src", MODULE_FILE);
}

function packageLegacyPath(installRoot: string, name: string): string {
  return join(installRoot, "dist", "local-collector", ".pdpp-data", name);
}

function seedOutbox(path: string, sourceInstanceId: string, id = `test-${sourceInstanceId}-${path.length}`): void {
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id,
      kind: "record_batch",
      payload: { source: sourceInstanceId },
      sourceInstanceId,
    });
  } finally {
    outbox.close();
  }
}

function sourceSummary(path: string, sourceInstanceId: string): number {
  const outbox = new LocalDeviceOutbox({ path });
  try {
    return outbox.summary({ sourceInstanceId }).total;
  } finally {
    outbox.close();
  }
}

test("a test run keeps out of the home folder of the person running it", () => {
  assert.notEqual(homedir(), userInfo().homedir, "Run these tests with `pnpm test`, which gives them an empty home folder.");
  assert.ok(defaultCollectorStateRoot().startsWith(homedir()), defaultCollectorStateRoot());
});

test("platform state roots are independent of cwd and use the platform convention", () => {
  assert.equal(
    defaultCollectorStateRoot({
      env: { XDG_STATE_HOME: "/state/x" },
      home: "/home/tester",
      platform: "linux",
    }),
    "/state/x"
  );
  assert.equal(
    defaultCollectorStateRoot({ env: {}, home: "/home/tester", platform: "linux" }),
    "/home/tester/.local/state"
  );
  assert.equal(
    defaultCollectorStateRoot({ env: { XDG_STATE_HOME: "/state/x" }, home: "/Users/tester", platform: "darwin" }),
    "/Users/tester/Library/Application Support"
  );
  assert.equal(
    defaultCollectorStateRoot({
      env: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
      home: "C:\\Users\\tester",
      platform: "win32",
    }),
    "C:\\Users\\tester\\AppData\\Local"
  );
  assert.equal(
    defaultCollectorStateRoot({ env: { XDG_STATE_HOME: "relative-state" }, home: "/home/tester", platform: "linux" }),
    "/home/tester/.local/state"
  );
});

test("source ids use injective filename segments", () => {
  const first = canonicalCollectorQueuePath({ sourceInstanceId: "a%b", stateRoot: "/state" });
  const second = canonicalCollectorQueuePath({ sourceInstanceId: "a_25b", stateRoot: "/state" });
  assert.notEqual(first, second);
  const pairFirst = canonicalCollectorQueuePath({ connectorId: "a-b", sourceInstanceId: "c", stateRoot: "/state" });
  const pairSecond = canonicalCollectorQueuePath({ connectorId: "a", sourceInstanceId: "b-c", stateRoot: "/state" });
  assert.notEqual(pairFirst, pairSecond);
});

test("explicit queue paths preserve valid path bytes", () => {
  const explicitPath = " /state/queue with spaces.sqlite ";
  assert.equal(
    resolveCollectorQueuePath({ configuredPath: explicitPath, configuredPathIsExplicit: true }),
    explicitPath
  );
});

test("explicit environment and profile queue paths preserve leading and trailing spaces", {
  concurrency: false,
}, () => {
  withTempRoot("pdpp-durable-state-whitespace-", (root) => {
    const profileDirectory = join(root, "profiles");
    const profileQueuePath = ` ${join(root, "profile queue.sqlite")} `;
    const environmentQueuePath = ` ${join(root, "environment queue.sqlite")} `;
    mkdirSync(profileDirectory, { recursive: true });
    writeFileSync(
      join(profileDirectory, "profile.env"),
      `PDPP_CONNECTION_ID=${SOURCE_A}\nPDPP_COLLECTOR_QUEUE="${profileQueuePath}"\n`
    );
    const previousProfileDirectory = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    const previousQueuePath = process.env.PDPP_COLLECTOR_QUEUE;
    process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDirectory;
    process.env.PDPP_COLLECTOR_QUEUE = environmentQueuePath;
    try {
      assert.equal(parseArgs(["status"]).queuePath, environmentQueuePath);
      delete process.env.PDPP_COLLECTOR_QUEUE;
      const options = resolveInspectionOptions(parseArgs(["status", "--source-instance-id", SOURCE_A]));
      assert.equal(options.queuePath, profileQueuePath);
    } finally {
      if (previousProfileDirectory === undefined) {
        delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
      } else {
        process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previousProfileDirectory;
      }
      if (previousQueuePath === undefined) {
        delete process.env.PDPP_COLLECTOR_QUEUE;
      } else {
        process.env.PDPP_COLLECTOR_QUEUE = previousQueuePath;
      }
    }
  });
});

test("whitespace-only environment and profile queue paths remain explicit instead of falling back", {
  concurrency: false,
}, () => {
  const previousProfileDirectory = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  const previousQueuePath = process.env.PDPP_COLLECTOR_QUEUE;
  withTempRoot("pdpp-durable-state-whitespace-only-", (root) => {
    const profileDirectory = join(root, "profiles");
    mkdirSync(profileDirectory, { recursive: true });
    writeFileSync(
      join(profileDirectory, "profile.env"),
      `PDPP_CONNECTION_ID=${SOURCE_A}\nPDPP_COLLECTOR_QUEUE="   "\n`
    );
    process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDirectory;
    process.env.PDPP_COLLECTOR_QUEUE = "   ";
    try {
      const fromEnvironment = parseArgs(["status"]);
      assert.equal(fromEnvironment.queuePath, "   ");
      assert.equal(fromEnvironment.queuePathExplicit, true);
      delete process.env.PDPP_COLLECTOR_QUEUE;
      const fromProfile = resolveInspectionOptions(parseArgs(["status", "--source-instance-id", SOURCE_A]));
      assert.equal(fromProfile.queuePath, "   ");
      assert.equal(fromProfile.queuePathExplicit, true);
    } finally {
      if (previousProfileDirectory === undefined) {
        delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
      } else {
        process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previousProfileDirectory;
      }
      if (previousQueuePath === undefined) {
        delete process.env.PDPP_COLLECTOR_QUEUE;
      } else {
        process.env.PDPP_COLLECTOR_QUEUE = previousQueuePath;
      }
    }
  });
});

test("the same source resolves to the same state across cwd and install roots", { concurrency: false }, () => {
  withTempRoot("pdpp-durable-state-stable-", (root) => {
    const stateRoot = join(root, "user-state");
    const cwdA = join(root, "worktree-a");
    const cwdB = join(root, "worktree-b");
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const installA = join(root, "npx-cache-a", "package");
    const installB = join(root, "global-node-modules", "package");
    const previousCwd = process.cwd();
    try {
      chdir(cwdA);
      const first = resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installA),
        sourceInstanceId: SOURCE_A,
        stateRoot,
      });
      chdir(cwdB);
      const second = resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installB),
        sourceInstanceId: SOURCE_A,
        stateRoot,
      });

      assert.equal(first, second);
      assert.equal(
        first,
        canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot })
      );
      assert.ok(first.startsWith(collectorStateDirectory(stateRoot)));
      assert.ok(!first.startsWith(installA));
      assert.ok(!first.startsWith(installB));
      assert.ok(!first.startsWith(cwdA));
      assert.ok(!first.startsWith(cwdB));
      assert.notEqual(
        first,
        canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_B, stateRoot })
      );
    } finally {
      chdir(previousCwd);
    }
  });
});

test("a queue file named with the legacy underscore connector id keeps its name; a new device gets the hyphen name", () => {
  withTempRoot("pdpp-durable-state-underscore-", (root) => {
    const stateRoot = join(root, "state");
    const hyphenPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    const underscorePath = canonicalCollectorQueuePath({
      connectorId: "claude_code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    assert.notEqual(hyphenPath, underscorePath);

    // No file yet: a fresh device is given the hyphen-named path and nothing is created.
    assert.equal(
      resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
      hyphenPath
    );
    assert.equal(existsSync(underscorePath), false);

    seedOutbox(underscorePath, SOURCE_A);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.equal(
        resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
        underscorePath
      );
    }
    assert.equal(existsSync(hyphenPath), false);
    assert.equal(sourceSummary(underscorePath, SOURCE_A), 1);
  });
});

test("an underscore-named queue beside the hyphen-named queue is left in place, with a warning while it holds pending rows", () => {
  withTempRoot("pdpp-durable-state-underscore-both-", (root) => {
    const stateRoot = join(root, "state");
    const resolve = () =>
      captureStderr(() => resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }));
    const hyphenPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    const underscorePath = canonicalCollectorQueuePath({
      connectorId: "claude_code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(hyphenPath, SOURCE_A, "canonical-row");
    seedOutbox(underscorePath, SOURCE_A, "legacy-row");

    const first = resolve();
    assert.equal(first.result, hyphenPath);
    assert.match(first.stderr, /holds 1 pending row\(s\) for this source/);
    assert.ok(first.stderr.includes(`--queue ${underscorePath}`));
    assert.equal(sourceSummary(underscorePath, SOURCE_A), 1, "the legacy rows are neither moved nor deleted");
    assert.equal(sourceSummary(hyphenPath, SOURCE_A), 1, "the canonical queue is not merged into");

    // It warns on every run until the operator delivers the legacy rows.
    assert.match(resolve().stderr, /holds 1 pending row/);

    const drained = new DatabaseSync(underscorePath);
    try {
      drained.prepare("UPDATE local_device_outbox SET status = 'succeeded'").run();
    } finally {
      drained.close();
    }
    const quiet = resolve();
    assert.equal(quiet.result, hyphenPath);
    assert.equal(quiet.stderr, "");
  });
});

test("an underscore-named file that is not a queue, beside a hyphen-named queue with rows, does not stop the hyphen one resolving", () => {
  withTempRoot("pdpp-durable-state-underscore-unreadable-", (root) => {
    const stateRoot = join(root, "state");
    const hyphenPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    const underscorePath = canonicalCollectorQueuePath({
      connectorId: "claude_code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(hyphenPath, SOURCE_A, "canonical-row");
    writeFileSync(underscorePath, "this is not a SQLite database, but it is long enough to have a header\n");

    const resolved = captureStderr(() =>
      resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot })
    );
    assert.equal(resolved.result, hyphenPath);
    assert.match(resolved.stderr, /could not be read .* may still hold pending rows/);
    assert.ok(resolved.stderr.includes(`--queue ${underscorePath}`));
    assert.equal(sourceSummary(hyphenPath, SOURCE_A), 1);
  });
});

test("an install already moved by a released collector opens the hyphen-named queue", () => {
  withTempRoot("pdpp-durable-state-underscore-moved-", (root) => {
    const { hyphenPath, stateRoot, underscorePath } = underscoreQueueFixture(join(root, "path with spaces #1"));
    seedOutbox(underscorePath, SOURCE_A, "moved-row");
    renameSync(underscorePath, hyphenPath);

    const selection = resolveCollectorQueue({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    assert.deepEqual(selection, { path: hyphenPath, mustExist: true });
    const outbox = new LocalDeviceOutbox(selection);
    try {
      assert.equal(outbox.get("moved-row")?.status, "ready");
    } finally {
      outbox.close();
    }
    assert.equal(existsSync(underscorePath), false);
  });
});

test("an empty newer queue does not hide uploads in the older queue", () => {
  withTempRoot("pdpp-durable-state-underscore-pending-", (root) => {
    const { hyphenPath, stateRoot, underscorePath } = underscoreQueueFixture(root);
    seedOutbox(hyphenPath, SOURCE_B);
    seedOutbox(underscorePath, SOURCE_A, "older-row");
    const resolve = () => resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    assert.throws(resolve, (error: unknown) =>
      error instanceof CollectorStateResolutionError &&
      error.message.includes(hyphenPath) && error.message.includes(underscorePath) &&
      error.message.includes(`Run with --queue '${underscorePath}'`)
    );
    assert.equal(sourceSummary(underscorePath, SOURCE_A), 1);
    assert.equal(sourceSummary(hyphenPath, SOURCE_A), 0);
  });
});

test("an empty older queue or one whose uploads completed does not block the newer queue", () => {
  withTempRoot("pdpp-durable-state-underscore-done-", (root) => {
    const { hyphenPath, stateRoot, underscorePath } = underscoreQueueFixture(root);
    seedOutbox(hyphenPath, SOURCE_B);
    const resolve = () => resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    writeFileSync(underscorePath, "");
    assert.equal(resolve(), hyphenPath);

    new LocalDeviceOutbox({ path: underscorePath }).close();
    assert.equal(resolve(), hyphenPath);

    seedDeliveredOutbox(underscorePath, SOURCE_A, "delivered");
    assert.equal(resolve(), hyphenPath);
    assert.equal(sourceSummary(underscorePath, SOURCE_A), 1);
    assert.equal(sourceSummary(hyphenPath, SOURCE_A), 0);
  });
});

for (const shared of [false, true]) {
  test(shared ? "one empty file under both names does not hide another store" : "an empty old queue does not hide another store", () => {
    withTempRoot("pdpp-durable-state-underscore-other-store-", (root) => {
      const { hyphenPath, stateRoot, underscorePath } = underscoreQueueFixture(root);
      const otherPath = join(dirname(underscorePath), "earlier.sqlite");
      seedOutbox(underscorePath, SOURCE_B);
      if (shared) linkSync(underscorePath, hyphenPath);
      seedOutbox(otherPath, SOURCE_A, "waiting-upload");

      assert.throws(
        () => resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
        (error: unknown) => error instanceof CollectorStateResolutionError &&
          error.code === "legacy_state_ambiguous" &&
          error.message.includes("--queue") && error.message.includes(otherPath)
      );
      assert.equal(sourceSummary(otherPath, SOURCE_A), 1);
    });
  });
}

test("a zero-byte old file leaves normal queue discovery in place", () => {
  withTempRoot("pdpp-durable-state-underscore-zero-", (root) => {
    const { stateRoot, underscorePath } = underscoreQueueFixture(root);
    const otherPath = join(dirname(underscorePath), "earlier.sqlite");
    seedOutbox(otherPath, SOURCE_A, "waiting-upload");
    writeFileSync(underscorePath, "");

    assert.deepEqual(
      resolveCollectorQueue({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
      { path: otherPath, mustExist: true }
    );
    assert.equal(statSync(underscorePath).size, 0);
  });
});

test("an orphaned rollback journal does not stop the collector", () => {
  withTempRoot("pdpp-durable-state-underscore-orphan-rollback-", (root) => {
    const { hyphenPath, stateRoot, underscorePath } = underscoreQueueFixture(root);
    seedOutbox(hyphenPath, SOURCE_A);
    const journal = `${underscorePath}-journal`;
    writeFileSync(journal, "leftover rollback journal");

    assert.equal(
      resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
      hyphenPath
    );
    assert.equal(readFileSync(journal, "utf8"), "leftover rollback journal");
  });
});

test("an orphaned write-ahead log names the two queues and gives a way to start", () => {
  withTempRoot("pdpp-durable-state-underscore-orphan-", (root) => {
    const { hyphenPath, stateRoot, underscorePath } = underscoreQueueFixture(root);
    seedOutbox(hyphenPath, SOURCE_A);
    writeFileSync(`${underscorePath}-wal`, "saved WAL");
    assert.throws(
      () => resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
      (error: unknown) => error instanceof CollectorStateResolutionError &&
        error.message.includes(hyphenPath) && error.message.includes(underscorePath) &&
        error.message.includes("Stop all collectors") &&
        error.message.includes(`copy of ${underscorePath}-wal`) &&
        error.message.includes(`--queue '${hyphenPath}'`) &&
        error.message.includes("Moving the log aside can leave uploads behind.")
    );
    assert.equal(readFileSync(`${underscorePath}-wal`, "utf8"), "saved WAL");
  });
});

test("opening a selected queue does not recreate it if it has disappeared", () => {
  withTempRoot("pdpp-durable-state-underscore-disappeared-", (root) => {
    const { hyphenPath, stateRoot, underscorePath } = underscoreQueueFixture(root);
    seedOutbox(underscorePath, SOURCE_A);
    const selection = resolveCollectorQueue({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    rmSync(selection.path);
    assert.throws(() => new LocalDeviceOutbox(selection), /unable to open database file/);
    assert.equal(existsSync(underscorePath), false);
    assert.equal(existsSync(hyphenPath), false);
  });
});

function underscoreQueueFixture(root: string) {
  const stateRoot = join(root, "state");
  const hyphenPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
  const underscorePath = canonicalCollectorQueuePath({
    connectorId: "claude_code",
    sourceInstanceId: SOURCE_A,
    stateRoot,
  });
  return { hyphenPath, stateRoot, underscorePath };
}

/**
 * Another process takes the handoff lock and keeps it until it exits. Resolves
 * once that process says it holds the lock.
 */
async function holdHandoffLockInAnotherProcess(lockPath: string): Promise<ChildProcess> {
  const durableState = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "../src/durable-state.ts")).href;
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { acquireMigrationLock } from ${JSON.stringify(durableState)};
// Keep the lock referenced for the life of the process: a dropped DatabaseSync can be collected, which closes it and frees the lock.
globalThis.__heldMigrationLock = acquireMigrationLock(${JSON.stringify(lockPath)});
process.stdout.write("held\\n");
setInterval(() => {}, 1000);`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] }
  );
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`lock holder exited early: ${code ?? signal}`)));
    child.stdout?.once("data", (chunk: Buffer) => {
      if (chunk.toString().startsWith("held")) {
        child.removeAllListeners("exit");
        resolve();
      }
    });
  });
  return child;
}

async function killAndWait(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

async function withTempRootAsync<T>(prefix: string, callback: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await callback(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

// The lock belongs to the process that holds it, not to a file that says so: a
// collector that is killed outright cannot leave a lock behind, and the next
// collector takes the handoff on its first attempt.
test("a collector killed while it holds the handoff lock does not block the next collector", async () => {
  await withTempRootAsync("pdpp-durable-state-killed-owner-", async (root) => {
    const lockPath = join(root, "queue.handoff.lock");
    const owner = await holdHandoffLockInAnotherProcess(lockPath);
    try {
      assertLockRefusal(() => acquireMigrationLock(lockPath), lockPath);
    } finally {
      await killAndWait(owner);
    }
    assert.equal(existsSync(lockPath), true, "the killed collector left its marker behind");
    releaseMigrationLock(acquireMigrationLock(lockPath));
    assert.equal(existsSync(lockPath), false);
  });
});

/** The pid of a process that has exited, so nothing runs under it. */
function deadPid(): number {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid);
  return pid;
}

/** What a released collector did to take the lock: create the marker file exclusively, owner pid first. */
function takeLockLikeReleasedCollector(markerPath: string, pid: number): string {
  const content = `${pid} 5e0c5b1e-0000-4000-8000-000000000000\n`;
  writeFileSync(markerPath, content, { flag: "wx", mode: 0o600 });
  return content;
}

test("a live released collector’s handoff marker is left untouched", () => {
  withTempRoot("pdpp-durable-state-old-marker-live-", (root) => {
    const lockPath = join(root, "queue.handoff.lock");
    const content = takeLockLikeReleasedCollector(lockPath, process.pid);

    assertLockRefusal(() => acquireMigrationLock(lockPath), lockPath);
    assert.equal(readFileSync(lockPath, "utf8"), content);
  });
});

test("a released collector that starts while the kernel lock is held finds the marker and refuses, as it does for its own kind", () => {
  withTempRoot("pdpp-durable-state-old-marker-reverse-", (root) => {
    const lockPath = join(root, "queue.handoff.lock");
    const held = acquireMigrationLock(lockPath);
    try {
      assert.throws(
        () => takeLockLikeReleasedCollector(lockPath, process.pid),
        (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST"
      );
    } finally {
      releaseMigrationLock(held);
    }
    assert.equal(existsSync(lockPath), false, "release removes the marker it published");
    // The released collector can take it again afterwards.
    takeLockLikeReleasedCollector(lockPath, process.pid);
  });
});

// A collector that has the kernel lock can see a marker disappear and a different
// released collector create its own before the next step. Nothing a collector
// does to a marker it only read may remove a marker it did not read.
test("a marker another collector creates while the handoff settles a released collector's marker is never removed", () => {
  withTempRoot("pdpp-durable-state-marker-race-", (root) => {
    const lockPath = join(root, "queue.handoff.lock");
    takeLockLikeReleasedCollector(lockPath, process.pid);
    let second = "";
    let firstDone = false;
    let secondDone = false;
    const hooks = {
      // Released collector A finishes and removes its marker.
      afterMarkerExists: () => {
        if (!firstDone) {
          firstDone = true;
          rmSync(lockPath);
        }
      },
      // Released collector B starts and creates its marker before this collector acts on what it read.
      afterMarkerRead: () => {
        if (!secondDone) {
          secondDone = true;
          second = takeLockLikeReleasedCollector(lockPath, process.pid);
        }
      },
    };
    assert.throws(() => acquireMigrationLock(lockPath, hooks), MigrationLockHeldError);
    assert.equal(readFileSync(lockPath, "utf8"), second, "B's marker is untouched");
  });
});

test("a released collector that finishes while the handoff settles its marker lets the handoff take the marker", () => {
  withTempRoot("pdpp-durable-state-marker-released-", (root) => {
    const lockPath = join(root, "queue.handoff.lock");
    takeLockLikeReleasedCollector(lockPath, process.pid);
    const lock = acquireMigrationLock(lockPath, { afterMarkerExists: () => rmSync(lockPath) });
    assert.match(readFileSync(lockPath, "utf8"), / os-lock\n$/, "the marker is this collector's own");
    releaseMigrationLock(lock);
    assert.equal(existsSync(lockPath), false);
  });
});

// Whether a released collector's pid still exists cannot be told apart from
// that collector having finished and a new one starting, so a marker it wrote is
// never removed by a collector that has the kernel lock; the operator is told.
test("a marker left by a released collector that was killed refuses the handoff and says what to do", () => {
  withTempRoot("pdpp-durable-state-old-marker-", (root) => {
    const lockPath = join(root, "queue.handoff.lock");
    const content = takeLockLikeReleasedCollector(lockPath, deadPid());

    assert.throws(
      () => acquireMigrationLock(lockPath),
      (error: unknown) =>
        error instanceof MigrationLockHeldError &&
        error.message.includes(lockPath) &&
        error.message.includes("no longer running") &&
        error.message.includes("delete"),
    );
    assert.equal(readFileSync(lockPath, "utf8"), content, "the marker is left for the operator");
  });
});

test("a marker that records no owner is treated as live and refuses the handoff", () => {
  withTempRoot("pdpp-durable-state-old-marker-unreadable-", (root) => {
    const lockPath = join(root, "queue.handoff.lock");
    writeFileSync(lockPath, "");
    assert.throws(() => acquireMigrationLock(lockPath), MigrationLockHeldError);
    assert.equal(readFileSync(lockPath, "utf8"), "", "the marker is left for its owner");
  });
});

test("a refused marker does not leave the kernel lock held", () => {
  withTempRoot("pdpp-durable-state-old-marker-no-leak-", (root) => {
    const lockPath = join(root, "queue.handoff.lock");
    takeLockLikeReleasedCollector(lockPath, process.pid);
    assert.throws(() => acquireMigrationLock(lockPath), MigrationLockHeldError);
    rmSync(lockPath);
    releaseMigrationLock(acquireMigrationLock(lockPath));
    assert.equal(existsSync(lockPath), false);
  });
});

test("two collectors in one process exclude each other and the lock is free again after release", () => {
  withTempRoot("pdpp-durable-state-lock-exclusion-", (root) => {
    const lockPath = join(root, "queue.handoff.lock");
    const first = acquireMigrationLock(lockPath);
    assert.throws(() => acquireMigrationLock(lockPath), MigrationLockHeldError);
    releaseMigrationLock(first);
    releaseMigrationLock(acquireMigrationLock(lockPath));
  });
});

test("a held lock stops the package-store handoff and names the lock path", () => {
  withTempRoot("pdpp-durable-state-lock-message-", (root) => {
    const stateRoot = join(root, "store", "user-state");
    const installRoot = join(root, "store", "npx-temp-package");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedOutbox(packageLegacyPath(installRoot, "collector-runner-queue.sqlite"), SOURCE_A, "legacy-pending");
    mkdirSync(dirname(canonicalPath), { recursive: true });
    const storeLock = acquireMigrationLock(`${canonicalPath}.handoff.lock`);
    try {
      assertLockRefusal(
        () =>
          resolveCollectorQueuePath({
            connectorId: "claude-code",
            moduleUrl: modulePath(installRoot),
            sourceInstanceId: SOURCE_A,
            stateRoot,
          }),
        `${canonicalPath}.handoff.lock`
      );
    } finally {
      releaseMigrationLock(storeLock);
    }
  });
});

function assertLockRefusal(run: () => unknown, lockPath: string): void {
  assert.throws(
    run,
    (error: unknown) =>
      error instanceof CollectorStateResolutionError &&
      error.code === "legacy_state_migration_failed" &&
      error.message.includes(lockPath)
  );
}

test("two names for one queue keep the name that has uploads in its journal", () => {
  withTempRoot("pdpp-durable-state-underscore-alias-", (root) => {
    const { hyphenPath, stateRoot, underscorePath } = underscoreQueueFixture(root);
    seedOutbox(underscorePath, SOURCE_A, "main-file");
    useWriteAheadLog(underscorePath);
    linkSync(underscorePath, hyphenPath);
    const writer = new LocalDeviceOutbox({ path: underscorePath });
    try {
      enqueueRow(writer, "journal-only");
      assert.ok(statSync(`${underscorePath}-wal`).size > 0);
      const selection = resolveCollectorQueue({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
      assert.deepEqual(selection, { path: underscorePath, mustExist: true });
      assert.equal(sourceSummary(selection.path, SOURCE_A), 2);
      assert.equal(existsSync(hyphenPath), true);
      assert.equal(existsSync(underscorePath), true);
    } finally {
      writer.close();
    }
  });
});

test("two journals for the same queue are preserved and require recovery", () => {
  withTempRoot("pdpp-durable-state-underscore-alias-logs-", (root) => {
    const { hyphenPath, stateRoot, underscorePath } = underscoreQueueFixture(root);
    seedOutbox(underscorePath, SOURCE_A);
    linkSync(underscorePath, hyphenPath);
    const oldJournal = `${underscorePath}-wal`;
    const newJournal = `${hyphenPath}-wal`;
    writeFileSync(oldJournal, "older log");
    writeFileSync(newJournal, "newer log");

    assert.throws(
      () => resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
      (error: unknown) => error instanceof CollectorStateResolutionError &&
        error.message.includes(hyphenPath) && error.message.includes(underscorePath) &&
        error.message.includes("Stop all collectors") &&
        error.message.includes("Copy each queue name and its log to a separate folder")
    );
    assert.equal(readFileSync(oldJournal, "utf8"), "older log");
    assert.equal(readFileSync(newJournal, "utf8"), "newer log");
  });
});

test("a legacy queue candidate that cannot be inspected gives its explicit queue command", () => {
  withTempRoot("pdpp-durable-state-candidate-unreadable-", (root) => {
    const { hyphenPath, stateRoot } = underscoreQueueFixture(root);
    seedOutbox(hyphenPath, SOURCE_B);
    const candidate = join(dirname(hyphenPath), "unreadable queue.sqlite");
    writeFileSync(candidate, "SQLite format 3\0");

    assert.throws(
      () => resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
      (error: unknown) => error instanceof CollectorStateResolutionError &&
        error.code === "legacy_state_unreadable" && error.message.includes(`--queue '${candidate}'`)
    );
  });
});

test("an empty hyphen-named queue beside an underscore-named queue that cannot be opened fails closed", {
  skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs POSIX permissions and a non-root user" : false,
}, () => {
  withTempRoot("pdpp-durable-state-underscore-unopenable-", (root) => {
    const stateRoot = join(root, "state");
    const hyphenPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    const underscorePath = canonicalCollectorQueuePath({
      connectorId: "claude_code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(hyphenPath, SOURCE_B);
    seedOutbox(underscorePath, SOURCE_A);
    chmodSync(underscorePath, 0o000);
    try {
      captureStderr(() =>
        assert.throws(
          () => resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
          (error: unknown) =>
            error instanceof CollectorStateResolutionError &&
            error.code === "legacy_state_unreadable" &&
            error.message.includes(hyphenPath) &&
            error.message.includes(underscorePath)
        )
      );
    } finally {
      chmodSync(underscorePath, 0o600);
    }
    assert.equal(sourceSummary(underscorePath, SOURCE_A), 1, "the underscore-named queue is left as it was");
  });
});

test("an empty hyphen-named queue beside an underscore-named file that is not SQLite resolves to the hyphen one", () => {
  withTempRoot("pdpp-durable-state-underscore-junk-", (root) => {
    const stateRoot = join(root, "state");
    const hyphenPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    const underscorePath = canonicalCollectorQueuePath({
      connectorId: "claude_code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(hyphenPath, SOURCE_B);
    writeFileSync(underscorePath, "this is not a SQLite database, but it is long enough to have a header\n");

    const resolved = captureStderr(() =>
      resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot })
    );
    assert.equal(resolved.result, hyphenPath);
  });
});

function enqueueRow(outbox: LocalDeviceOutbox, id: string): void {
  outbox.enqueue({ id, kind: "record_batch", payload: { id }, sourceInstanceId: SOURCE_A });
}

/** Put a queue in WAL mode, so committed rows can sit in the `-wal` file. */
function useWriteAheadLog(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL");
  } finally {
    db.close();
  }
}

test("rows that exist only in an underscore-named queue's write-ahead log stay readable after a restart", () => {
  withTempRoot("pdpp-durable-state-underscore-wal-", (root) => {
    const stateRoot = join(root, "state");
    const hyphenPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    const underscorePath = canonicalCollectorQueuePath({
      connectorId: "claude_code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(underscorePath, SOURCE_A, "row-1");
    useWriteAheadLog(underscorePath);
    // A second row committed to the log only. Copying the files while the writer is open
    // reproduces the state a crashed or killed collector leaves behind.
    const writer = new LocalDeviceOutbox({ path: underscorePath });
    const crashed = join(root, "crashed.sqlite");
    try {
      enqueueRow(writer, "row-2");
      assert.ok(statSync(`${underscorePath}-wal`).size > 0, "the new row is in the log, not the main file");
      copyFileSync(underscorePath, crashed);
      copyFileSync(`${underscorePath}-wal`, `${crashed}-wal`);
    } finally {
      writer.close();
    }
    rmSync(underscorePath);
    for (const suffix of ["-wal", "-shm"]) {
      rmSync(`${underscorePath}${suffix}`, { force: true });
    }
    mkdirSync(dirname(underscorePath), { recursive: true });
    copyFileSync(crashed, underscorePath);
    copyFileSync(`${crashed}-wal`, `${underscorePath}-wal`);

    const selection = resolveCollectorQueue({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    assert.deepEqual(selection, { path: underscorePath, mustExist: true });
    assert.equal(existsSync(hyphenPath), false);
    assert.ok(statSync(`${underscorePath}-wal`).size > 0, "selection does not checkpoint the log");
    const restarted = new LocalDeviceOutbox(selection);
    try {
      assert.equal(restarted.get("row-2")?.status, "ready");
    } finally {
      restarted.close();
    }
  });
});

test("an underscore-named queue held open by a running collector is not renamed", () => {
  withTempRoot("pdpp-durable-state-underscore-held-", (root) => {
    const stateRoot = join(root, "state");
    const hyphenPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    const underscorePath = canonicalCollectorQueuePath({
      connectorId: "claude_code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(underscorePath, SOURCE_A, "row-1");
    useWriteAheadLog(underscorePath);
    const running = new LocalDeviceOutbox({ path: underscorePath });
    try {
      const input = { connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot };
      const selection = resolveCollectorQueue(input);
      assert.deepEqual(selection, { path: underscorePath, mustExist: true });
      enqueueRow(running, "late-row");
      const next = new LocalDeviceOutbox(selection);
      try {
        assert.equal(next.get("late-row")?.status, "ready");
        assert.equal(existsSync(hyphenPath), false);
      } finally {
        next.close();
      }
      assert.equal(resolveCollectorQueuePath(input), underscorePath);
    } finally {
      running.close();
    }
    assert.equal(sourceSummary(underscorePath, SOURCE_A), 2);
  });
});

test("an underscore-named queue beside a hyphen-named one is left alone; the hyphen one wins", () => {
  withTempRoot("pdpp-durable-state-underscore-both-", (root) => {
    const stateRoot = join(root, "state");
    const hyphenPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    const underscorePath = canonicalCollectorQueuePath({
      connectorId: "claude_code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(hyphenPath, SOURCE_A);
    seedOutbox(underscorePath, SOURCE_A);
    assert.equal(
      resolveCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot }),
      hyphenPath
    );
    assert.equal(existsSync(underscorePath), true, "no data is deleted when both exist");
  });
});

test("an explicit queue path wins before legacy discovery, including ambiguous stores", () => {
  withTempRoot("pdpp-durable-state-explicit-", (root) => {
    const stateRoot = join(root, "user-state");
    const legacyA = join(root, "legacy-a");
    const legacyB = join(root, "legacy-b");
    const explicitPath = join(root, "operator-owned", "queue.sqlite");
    seedOutbox(join(legacyA, "a.sqlite"), SOURCE_A);
    seedOutbox(join(legacyB, "b.sqlite"), SOURCE_A);

    const resolved = resolveCollectorQueuePath({
      configuredPath: explicitPath,
      configuredPathIsExplicit: true,
      connectorId: "claude-code",
      legacyRoots: [legacyA, legacyB],
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });

    assert.equal(resolved, explicitPath);
    assert.equal(
      existsSync(canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot })),
      false
    );
    assert.equal(sourceSummary(join(legacyA, "a.sqlite"), SOURCE_A), 1);
    assert.equal(sourceSummary(join(legacyB, "b.sqlite"), SOURCE_A), 1);
  });
});

test("an explicit environment queue path remains ahead of a saved profile queue", { concurrency: false }, () => {
  withTempRoot("pdpp-durable-state-profile-precedence-", (root) => {
    const profileDirectory = join(root, "profiles");
    const profileQueuePath = join(root, "profile.sqlite");
    const explicitQueuePath = join(root, "explicit.sqlite");
    mkdirSync(profileDirectory, { recursive: true });
    writeFileSync(
      join(profileDirectory, "profile.env"),
      `PDPP_CONNECTION_ID=${SOURCE_A}\nPDPP_COLLECTOR_QUEUE=${profileQueuePath}\n`
    );
    const previousProfileDirectory = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    const previousQueuePath = process.env.PDPP_COLLECTOR_QUEUE;
    process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDirectory;
    process.env.PDPP_COLLECTOR_QUEUE = explicitQueuePath;
    try {
      for (const command of ["status", "doctor", "retry-dead-letters", "prune-sent", "compact"] as const) {
        const options = resolveInspectionOptions(parseArgs([command, "--source-instance-id", SOURCE_A]));
        assert.equal(options.queuePath, explicitQueuePath);
        assert.equal(options.queuePathExplicit, true);
      }
    } finally {
      if (previousProfileDirectory === undefined) {
        delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
      } else {
        process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previousProfileDirectory;
      }
      if (previousQueuePath === undefined) {
        delete process.env.PDPP_COLLECTOR_QUEUE;
      } else {
        process.env.PDPP_COLLECTOR_QUEUE = previousQueuePath;
      }
    }
  });
});

test("a unique legacy stable-state store remains discoverable in place and stays source-isolated", () => {
  withTempRoot("pdpp-durable-state-legacy-", (root) => {
    const stateRoot = join(root, "user-state");
    const stableDirectory = collectorStateDirectory(stateRoot);
    const legacyA = join(stableDirectory, "legacy-a.sqlite");
    const legacyB = join(stableDirectory, "legacy-b.sqlite");
    seedOutbox(legacyA, SOURCE_A);
    seedOutbox(legacyB, SOURCE_B);

    const resolvedA = resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(join(root, "install")),
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    const resolvedB = resolveCollectorQueuePath({
      connectorId: "codex",
      moduleUrl: modulePath(join(root, "install")),
      sourceInstanceId: SOURCE_B,
      stateRoot,
    });

    assert.equal(resolvedA, legacyA);
    assert.equal(resolvedB, legacyB);
    assert.equal(sourceSummary(resolvedA, SOURCE_A), 1);
    assert.equal(sourceSummary(resolvedB, SOURCE_B), 1);
    assert.equal(sourceSummary(resolvedA, SOURCE_B), 0);
    assert.equal(sourceSummary(resolvedB, SOURCE_A), 0);
  });
});

test("a unique package-local legacy store is handed off atomically without deleting the old pathname", () => {
  withTempRoot("pdpp-durable-state-migrate-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A);

    const resolved = resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });

    assert.equal(resolved, canonicalPath);
    assert.equal(existsSync(legacyPath), true);
    assert.equal(existsSync(canonicalPath), true);
    assert.equal(sourceSummary(legacyPath, SOURCE_A), 1);
    assert.equal(sourceSummary(canonicalPath, SOURCE_A), 1);
    assert.equal(readFileSync(canonicalPath, { encoding: "utf8" }).startsWith("SQLite format 3"), true);
  });
});

test("migration reconciles a legacy write that lands after the snapshot", () => {
  withTempRoot("pdpp-durable-state-reconcile-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "before-snapshot");

    const resolved = resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
      beforeMigrationReconcile: () => seedOutbox(legacyPath, SOURCE_A, "after-snapshot"),
    });

    assert.equal(resolved, canonicalPath);
    assert.equal(sourceSummary(canonicalPath, SOURCE_A), 2);
  });
});

test("migration retires a live WAL legacy writer before canonical installation", () => {
  withTempRoot("pdpp-durable-state-handoff-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    const liveLegacyWriter = new LocalDeviceOutbox({ path: legacyPath });
    liveLegacyWriter.enqueue({
      id: "before-handoff",
      kind: "record_batch",
      payload: { source: SOURCE_A },
      sourceInstanceId: SOURCE_A,
    });
    assert.equal(existsSync(`${legacyPath}-wal`), true);

    try {
      let canonicalWriter: LocalDeviceOutbox | undefined;
      const resolved = resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
        afterMigrationInstall: () => {
          canonicalWriter = new LocalDeviceOutbox({ path: canonicalPath });
          canonicalWriter.enqueue({
            id: "canonical-during-handoff",
            kind: "record_batch",
            payload: { source: SOURCE_A },
            sourceInstanceId: SOURCE_A,
          });
          assert.throws(() =>
            liveLegacyWriter.enqueue({
              id: "after-canonical-install",
              kind: "record_batch",
              payload: { source: SOURCE_A },
              sourceInstanceId: SOURCE_A,
            })
          );
        },
      });

      assert.equal(resolved, canonicalPath);
      assert.equal(sourceSummary(canonicalPath, SOURCE_A), 2);
      assert.equal(sourceSummary(legacyPath, SOURCE_A), 1);
      assert.notEqual(statSync(legacyPath).ino, statSync(canonicalPath).ino);
      canonicalWriter?.close();
    } finally {
      liveLegacyWriter.close();
    }
  });
});

// The snapshot is taken before the legacy writer is fenced. A row the legacy
// worker delivered and acknowledged in between exists in both files, and the
// locked legacy file is the authority on what happened to it: the canonical copy
// must not deliver it again.
for (const [label, finishInLegacy] of [
  [
    "acknowledged",
    (db: DatabaseSync) =>
      db.exec(
        "UPDATE local_device_outbox SET status = 'succeeded', lease_holder = NULL, lease_until = NULL, acknowledged_at = CURRENT_TIMESTAMP WHERE id = 'in-flight'"
      ),
  ],
  [
    "acknowledged and pruned",
    (db: DatabaseSync) => db.exec("DELETE FROM local_device_outbox WHERE id = 'in-flight'"),
  ],
] as const) {
  test(`a legacy row that is ${label} after the snapshot is not pending in the canonical queue`, () => {
    withTempRoot(`pdpp-durable-state-reconcile-existing-${label.replaceAll(" ", "-")}-`, (root) => {
      const stateRoot = join(root, "user-state");
      const installRoot = join(root, "npx-temp-package");
      const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
      const canonicalPath = canonicalCollectorQueuePath({
        connectorId: "claude-code",
        sourceInstanceId: SOURCE_A,
        stateRoot,
      });
      seedOutbox(legacyPath, SOURCE_A, "in-flight");

      resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
        beforeMigrationReconcile: () => {
          const legacy = new DatabaseSync(legacyPath);
          try {
            finishInLegacy(legacy);
          } finally {
            legacy.close();
          }
        },
      });

      const canonical = new LocalDeviceOutbox({ path: canonicalPath });
      try {
        const summary = canonical.summary({ sourceInstanceId: SOURCE_A });
        assert.equal(summary.ready + summary.leased, 0, "nothing is left to deliver again");
      } finally {
        canonical.close();
      }
    });
  });
}

test("restart completes a handoff after failure between retirement and canonical install", () => {
  withTempRoot("pdpp-durable-state-crash-restart-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "before-crash");

    assert.throws(() =>
      resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
        afterRetirementFence: () => {
          throw new Error("simulated crash after durable retirement");
        },
      })
    );
    assert.equal(existsSync(canonicalPath), false);
    assert.equal(existsSync(legacyPath), true);

    const restarted = resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    assert.equal(restarted, canonicalPath);
    assert.equal(sourceSummary(canonicalPath, SOURCE_A), 1);
    assert.equal(sourceSummary(legacyPath, SOURCE_A), 1);
  });
});

// A migration that finished and whose rows were delivered and acknowledged in the
// canonical queue must not run again when that queue goes missing: the legacy
// file still shows the same rows as pending, and delivering them again sends
// every record twice. A missing canonical queue alone is not proof that no
// migration happened.
test("a canonical queue that goes missing after a completed migration is not rebuilt from the legacy queue", () => {
  withTempRoot("pdpp-durable-state-published-lost-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "delivered-once");
    const resolve = () =>
      resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
      });

    assert.equal(resolve(), canonicalPath);
    // The row is delivered and acknowledged in the canonical queue only.
    const canonical = new DatabaseSync(canonicalPath);
    canonical.exec("UPDATE local_device_outbox SET status = 'succeeded', acknowledged_at = CURRENT_TIMESTAMP");
    canonical.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${canonicalPath}${suffix}`, { force: true });
    }

    assert.throws(
      resolve,
      (error: unknown) =>
        error instanceof CollectorStateResolutionError &&
        error.code === "legacy_state_migration_failed" &&
        error.message.includes(canonicalPath) &&
        error.message.includes(legacyPath) &&
        error.message.includes("--queue")
    );
    assert.equal(existsSync(canonicalPath), false, "no queue was rebuilt from the legacy rows");
    assert.equal(sourceSummary(legacyPath, SOURCE_A), 1, "the legacy queue is left as it was");
  });
});

// The first attempt's snapshot is the only record that nothing was published
// until the next attempt's own retirement row is committed. A second attempt
// that stops before that point must leave it, or a third start reads a row that
// names nothing as "published" and refuses a queue that was never published.
test("a second interrupted attempt keeps the first attempt's snapshot until its own fence commits", () => {
  withTempRoot("pdpp-durable-state-three-starts-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "never-published");
    const start = (hooks: Partial<Parameters<typeof resolveCollectorQueuePath>[0]> = {}) =>
      resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
        ...hooks,
      });

    assert.throws(() =>
      start({
        afterRetirementFence: () => {
          throw new Error("first start stops after the fence");
        },
      })
    );
    assert.throws(() =>
      start({
        beforeMigrationReconcile: () => {
          throw new Error("second start stops before its fence");
        },
      })
    );
    assert.equal(existsSync(canonicalPath), false);

    assert.equal(start(), canonicalPath, "the third start migrates: nothing was ever published");
    assert.equal(sourceSummary(canonicalPath, SOURCE_A), 1);
  });
});

test("the stop message cannot claim the publish did not happen and quotes the --queue path", () => {
  withTempRoot("pdpp-durable-state-it's-quoted-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "pending-row");
    const resolve = () =>
      resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
      });
    assert.equal(resolve(), canonicalPath);
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${canonicalPath}${suffix}`, { force: true });
    }
    assert.throws(resolve, (error: unknown) => {
      assert.ok(error instanceof CollectorStateResolutionError);
      assert.match(error.message, /cannot prove that the migration did not already publish/);
      assert.ok(error.message.includes(`--queue '${legacyPath.replaceAll("'", "'\\''")}'`), error.message);
      return true;
    });
  });
});

// A fence an earlier version wrote names no snapshot, so a missing canonical
// queue cannot be told from a lost one. It stops the same way, and the legacy
// rows stay where they are.
test("a retirement row that names no snapshot and a missing canonical queue stops the migration", () => {
  withTempRoot("pdpp-durable-state-unnamed-fence-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    seedOutbox(legacyPath, SOURCE_A, "pending-row");
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE pdpp_legacy_retirements (
        source_instance_id TEXT PRIMARY KEY,
        canonical_path TEXT NOT NULL,
        retired_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO pdpp_legacy_retirements (source_instance_id, canonical_path) VALUES ('${SOURCE_A}', '/gone');
    `);
    legacy.close();

    assert.throws(
      () =>
        resolveCollectorQueuePath({
          connectorId: "claude-code",
          moduleUrl: modulePath(installRoot),
          sourceInstanceId: SOURCE_A,
          stateRoot,
        }),
      (error: unknown) => error instanceof CollectorStateResolutionError && error.message.includes("--queue")
    );
    assert.equal(sourceSummary(legacyPath, SOURCE_A), 1);
  });
});

function captureStderr<T>(callback: () => T): { result: T; stderr: string } {
  const original = process.stderr.write;
  let stderr = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: callback(), stderr };
  } finally {
    process.stderr.write = original;
  }
}

function assertLegacyStillWritable(legacyPath: string): void {
  // A retired source rejects writes through the trigger fence.
  seedOutbox(legacyPath, SOURCE_A, "legacy-write-after-race");
}

/**
 * A canonical queue another process creates that already holds the legacy queue's work for `sourceId`: every outbox row,
 * receipt and supersession of the source, copied as they are, plus a row of its own. `change` edits it afterwards.
 */
function seedWinnerHoldingLegacyWork(
  canonicalPath: string,
  legacyPath: string,
  sourceId: string,
  change: (db: DatabaseSync) => void = () => undefined
): void {
  new LocalDeviceOutbox({ path: canonicalPath }).close();
  const db = new DatabaseSync(canonicalPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`ATTACH DATABASE '${legacyPath.replaceAll("'", "''")}' AS legacy`);
    const source = `'${sourceId.replaceAll("'", "''")}'`;
    db.exec(`
      INSERT INTO main.local_device_outbox SELECT * FROM legacy.local_device_outbox WHERE source_instance_id = ${source};
      INSERT INTO main.local_device_terminal_coverage_receipts SELECT * FROM legacy.local_device_terminal_coverage_receipts WHERE source_instance_id = ${source};
      INSERT INTO main.local_device_terminal_commit_supersessions SELECT * FROM legacy.local_device_terminal_commit_supersessions
        WHERE retired_terminal_commit_id IN (SELECT id FROM legacy.local_device_outbox WHERE source_instance_id = ${source});
    `);
    db.exec("DETACH DATABASE legacy");
    change(db);
  } finally {
    db.close();
  }
  seedOutbox(canonicalPath, sourceId, "canonical-own-row");
}

/** A legacy row for the source that is already delivered: it is queue history, not pending work. */
function seedDeliveredOutbox(path: string, sourceInstanceId: string, id: string): void {
  seedOutbox(path, sourceInstanceId, id);
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE local_device_outbox SET status = 'succeeded', acknowledged_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(id);
  } finally {
    db.close();
  }
}

function migrationSnapshots(canonicalPath: string): string[] {
  return readdirSync(dirname(canonicalPath)).filter((name) => name.includes(".migration-") && name.endsWith(".tmp"));
}

function ids(path: string): string[] {
  const outbox = new LocalDeviceOutbox({ path });
  try {
    return outbox
      .list()
      .map((row) => row.id)
      .sort();
  } finally {
    outbox.close();
  }
}

function assertLegacyFenced(legacyPath: string): void {
  assert.throws(() => assertLegacyStillWritable(legacyPath), /retired/);
}

for (const [label, hookName] of [
  ["before reconcile", "beforeMigrationReconcile"],
  ["after the retirement fence commits", "afterRetirementFence"],
] as const) {
  test(`a canonical queue that holds the legacy work and appears mid-migration (${label}) leaves the legacy queue unfenced and writable`, () => {
    withTempRoot("pdpp-durable-state-race-", (root) => {
      const stateRoot = join(root, "user-state");
      const installRoot = join(root, "npx-temp-package");
      const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
      const canonicalPath = canonicalCollectorQueuePath({
        connectorId: "claude-code",
        sourceInstanceId: SOURCE_A,
        stateRoot,
      });
      seedOutbox(legacyPath, SOURCE_A, "legacy-pending");

      const input = {
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
        [hookName]: () => seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A),
      };
      const { result: resolved, stderr } = captureStderr(() => resolveCollectorQueuePath(input));

      assert.equal(resolved, canonicalPath);
      assert.equal(sourceSummary(legacyPath, SOURCE_A), 1);
      assertLegacyStillWritable(legacyPath);
      assert.equal(sourceSummary(legacyPath, SOURCE_A), 2);
      assert.equal(sourceSummary(canonicalPath, SOURCE_A), 2);
      assert.match(stderr, /warning/i);
      assert.ok(stderr.includes(legacyPath), "warning names the legacy path");
      assert.ok(stderr.includes(canonicalPath), "warning names the canonical path");
      assert.match(stderr, /holds every pending row, receipt and supersession/);
      assert.equal(
        readdirSync(dirname(canonicalPath)).some((name) => name.endsWith(".tmp")),
        false
      );
      releaseMigrationLock(acquireMigrationLock(`${canonicalPath}.handoff.lock`));
    });
  });
}

test("a canonical queue that appears between the existence check and the publish is not replaced", () => {
  withTempRoot("pdpp-durable-state-publish-race-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");

    const { result: resolved, stderr } = captureStderr(() =>
      resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
        // After installSnapshot saw no canonical file, and before it publishes.
        beforeSnapshotPublish: () => seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A),
      })
    );

    assert.equal(resolved, canonicalPath);
    // The other process's queue is still there, with its own row and the legacy row it already held; nothing is merged in.
    assert.deepEqual(ids(canonicalPath), ["canonical-own-row", "legacy-pending"]);
    // The legacy queue is untouched and writable again: the fence was lifted.
    assert.equal(sourceSummary(legacyPath, SOURCE_A), 1);
    assertLegacyStillWritable(legacyPath);
    assert.match(stderr, /warning/i);
    assert.ok(stderr.includes(legacyPath), "warning names the legacy path");
    assert.ok(stderr.includes(canonicalPath), "warning names the canonical path");
    assert.equal(
      readdirSync(dirname(canonicalPath)).some((name) => name.endsWith(".tmp")),
      false,
      "the snapshot is dropped"
    );
    releaseMigrationLock(acquireMigrationLock(`${canonicalPath}.handoff.lock`));
  });
});

test("migration carries the terminal receipt of a legacy acknowledgement that lands after the snapshot", () => {
  withTempRoot("pdpp-durable-state-receipt-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "before-snapshot");

    resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
      beforeMigrationReconcile: () => {
        const legacy = new LocalDeviceOutbox({ path: legacyPath });
        try {
          legacy.enqueue({
            id: "terminal-after-snapshot",
            kind: "terminal_run_commit",
            payload: {
              collection_boundary: "scope-1",
              run_id: "run-1",
              terminal_facts: [{ scoped: true, stores: [{ status: "collected", store: "messages" }], stream: "messages" }],
              version: 2,
            },
            sourceInstanceId: SOURCE_A,
          });
          // The queue is first in, first out: the earlier record batch is claimed too; only the terminal commit is acknowledged.
          const claimed = legacy
            .claimReady({ holder: "worker", leaseMs: 60_000, limit: 10, sourceInstanceId: SOURCE_A })
            .find((row) => row.id === "terminal-after-snapshot");
          assert.ok(claimed);
          legacy.acknowledge({
            holder: "worker",
            id: claimed.id,
            leaseEpoch: claimed.lease_epoch,
            terminalAck: { collectionRevision: 7, runId: "run-1", runSequence: 1, storageEpoch: 1 },
          });
        } finally {
          legacy.close();
        }
      },
    });

    const canonical = new LocalDeviceOutbox({ path: canonicalPath });
    try {
      assert.equal(canonical.get("terminal-after-snapshot")?.status, "succeeded");
      const receipt = canonical.latestTerminalCoverageReceipt({ sourceInstanceId: SOURCE_A });
      assert.equal(receipt?.asOf?.runId, "run-1", "the acknowledged run's receipt is in the canonical queue");
      assert.equal(receipt?.asOf?.runSequence, 1);
    } finally {
      canonical.close();
    }
  });
});

test("migration carries the retirement of a rejected terminal commit made after the snapshot", () => {
  withTempRoot("pdpp-durable-state-supersession-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    const identity = {
      collection_boundary: "scope-1",
      connector_id: "claude-code",
      connector_instance_id: "cin-1",
      device_id: "device-1",
      source_instance_id: SOURCE_A,
    };
    const rejectedId = "terminal-rejected";
    const replacementId = "terminal-replacement";
    const legacy = new LocalDeviceOutbox({ path: legacyPath });
    try {
      legacy.enqueue({
        id: rejectedId,
        kind: "terminal_run_commit",
        payload: { ...identity, commit_id: "c-old", run_id: "run-old", state_delta: {}, terminal_facts: [], version: 1 },
        sourceInstanceId: SOURCE_A,
      });
      const [claimed] = legacy.claimReady({ holder: "worker", leaseMs: 60_000, sourceInstanceId: SOURCE_A });
      assert.ok(claimed);
      legacy.deadLetter({ error: "local device request failed: 400 invalid_request", holder: "worker", id: claimed.id, leaseEpoch: claimed.lease_epoch });
    } finally {
      legacy.close();
    }

    resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
      beforeMigrationReconcile: () => {
        const late = new LocalDeviceOutbox({ path: legacyPath });
        try {
          late.enqueue({
            id: replacementId,
            kind: "terminal_run_commit",
            payload: { ...identity, commit_id: "c-new", run_id: "run-new", state_delta: {}, terminal_facts: [], version: 1 },
            sourceInstanceId: SOURCE_A,
          });
          const [claimed] = late.claimReady({ holder: "worker", leaseMs: 60_000, sourceInstanceId: SOURCE_A });
          assert.ok(claimed);
          late.acknowledge({ holder: "worker", id: claimed.id, leaseEpoch: claimed.lease_epoch });
          assert.equal(
            late.retireDeadLetteredTerminalCommits({
              collectionBoundary: "scope-1",
              connectorId: "claude-code",
              connectorInstanceId: "cin-1",
              replacementId,
              sourceInstanceId: SOURCE_A,
            }),
            1
          );
        } finally {
          late.close();
        }
      },
    });

    const canonical = new LocalDeviceOutbox({ path: canonicalPath });
    try {
      assert.equal(canonical.isTerminalCommitSuperseded(rejectedId), true, "the rejected commit stays retired");
    } finally {
      canonical.close();
    }
  });
});

const FENCE_IDENTITY = {
  collection_boundary: "scope-1",
  connector_id: "claude-code",
  connector_instance_id: "cin-1",
  device_id: "device-1",
};

/**
 * A legacy queue for `sourceId` holding an acknowledged terminal commit (so a receipt row), a rejected terminal
 * commit, and an acknowledged replacement that a retire would link to it. The retire has not been called.
 */
function seedTerminalState(path: string, sourceId: string): void {
  const outbox = new LocalDeviceOutbox({ path });
  try {
    const claimOne = (id: string) => {
      const claimed = outbox
        .claimReady({ holder: "worker", leaseMs: 60_000, limit: 10, sourceInstanceId: sourceId })
        .find((row) => row.id === id);
      assert.ok(claimed);
      return claimed;
    };
    const terminal = (id: string, runId: string) =>
      outbox.enqueue({
        id,
        kind: "terminal_run_commit",
        payload: {
          ...FENCE_IDENTITY,
          commit_id: id,
          run_id: runId,
          source_instance_id: sourceId,
          state_delta: {},
          terminal_facts: [{ scoped: true, stores: [{ status: "collected", store: "messages" }], stream: "messages" }],
          version: 2,
        },
        sourceInstanceId: sourceId,
      });
    terminal(`${sourceId}-rejected`, "run-old");
    const rejected = claimOne(`${sourceId}-rejected`);
    outbox.deadLetter({ error: "local device request failed: 400 invalid_request", holder: "worker", id: rejected.id, leaseEpoch: rejected.lease_epoch });
    terminal(`${sourceId}-replacement`, "run-new");
    const replacement = claimOne(`${sourceId}-replacement`);
    outbox.acknowledge({
      holder: "worker",
      id: replacement.id,
      leaseEpoch: replacement.lease_epoch,
      terminalAck: { collectionRevision: 3, runId: "run-new", runSequence: 1, storageEpoch: 1 },
    });
  } finally {
    outbox.close();
  }
}

function retireIn(path: string, sourceId: string): number {
  const outbox = new LocalDeviceOutbox({ path });
  try {
    return outbox.retireDeadLetteredTerminalCommits({
      collectionBoundary: FENCE_IDENTITY.collection_boundary,
      connectorId: FENCE_IDENTITY.connector_id,
      connectorInstanceId: FENCE_IDENTITY.connector_instance_id,
      replacementId: `${sourceId}-replacement`,
      sourceInstanceId: sourceId,
    });
  } finally {
    outbox.close();
  }
}

function writeReceipt(path: string, sourceId: string, sql: "insert" | "update" | "delete"): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    if (sql === "insert") {
      db.prepare(
        "INSERT OR REPLACE INTO local_device_terminal_coverage_receipts (source_instance_id, collection_boundary, terminal_facts_json, acknowledged_at) VALUES (?, 'scope-x', '[]', '2026-01-01T00:00:00.000Z')"
      ).run(sourceId);
    } else if (sql === "update") {
      db.prepare("UPDATE local_device_terminal_coverage_receipts SET collection_boundary = 'scope-y' WHERE source_instance_id = ?").run(sourceId);
    } else {
      db.prepare("DELETE FROM local_device_terminal_coverage_receipts WHERE source_instance_id = ?").run(sourceId);
    }
  } finally {
    db.close();
  }
}

test("once the retirement fence commits, the legacy file refuses every table the reconcile carries, for that source only", () => {
  withTempRoot("pdpp-durable-state-fence-tables-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedTerminalState(legacyPath, SOURCE_A);
    // Another source in the same file is not part of this handoff and stays writable.
    seedTerminalState(legacyPath, SOURCE_B);
    const base = {
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
    };
    assert.throws(() =>
      resolveCollectorQueuePath({
        ...base,
        afterRetirementFence: () => {
          throw new Error("simulated crash after durable retirement");
        },
      })
    );

    assert.throws(() => retireIn(legacyPath, SOURCE_A), /retired/, "a legacy retire is refused");
    for (const sql of ["insert", "update", "delete"] as const) {
      assert.throws(() => writeReceipt(legacyPath, SOURCE_A, sql), /retired/, `a legacy receipt ${sql} is refused`);
    }
    assert.equal(retireIn(legacyPath, SOURCE_B), 1, "another source's retire is not refused");
    writeReceipt(legacyPath, SOURCE_B, "update");

    // A canonical queue appears: the fence is lifted and the legacy file takes writes again.
    captureStderr(() =>
      resolveCollectorQueuePath({
        ...base,
        beforeMigrationReconcile: () => seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A),
      })
    );
    assert.equal(retireIn(legacyPath, SOURCE_A), 1, "the retire works once the fence is lifted");
    writeReceipt(legacyPath, SOURCE_A, "update");
  });
});

test("the fence is installed on a legacy file that has none of the terminal tables", () => {
  withTempRoot("pdpp-durable-state-fence-old-schema-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
    const db = new DatabaseSync(legacyPath);
    db.exec("DROP TABLE local_device_terminal_coverage_receipts; DROP TABLE local_device_terminal_commit_supersessions;");
    db.close();
    const canonicalPath = resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    assert.equal(sourceSummary(canonicalPath, SOURCE_A), 1);
    assert.throws(() => seedOutbox(legacyPath, SOURCE_A, "legacy-after"), /retired/);
  });
});

test("a failure right after the fence commits keeps the snapshot the retirement row names, and the next start recovers", () => {
  withTempRoot("pdpp-durable-state-post-commit-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
    const base = {
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
    };

    // The commit has landed; DETACH, the close or an ambiguous COMMIT error then throws.
    assert.throws(() =>
      resolveCollectorQueuePath({
        ...base,
        afterFenceCommit: () => {
          throw new Error("simulated failure after the fence's COMMIT");
        },
      })
    );
    const snapshots = () => readdirSync(dirname(canonicalPath)).filter((name) => name.endsWith(".tmp"));
    assert.equal(snapshots().length, 1, "the snapshot the retirement row names is kept");
    assert.equal(existsSync(canonicalPath), false);
    assert.throws(() => seedOutbox(legacyPath, SOURCE_A, "legacy-after"), /retired/, "the legacy source is fenced");

    // The next start finds the row and its snapshot and finishes the move, instead of refusing for good.
    const resolved = resolveCollectorQueuePath(base);
    assert.equal(resolved, canonicalPath);
    assert.equal(sourceSummary(canonicalPath, SOURCE_A), 1);
    assert.equal(snapshots().length, 0);
  });
});

test("a failure before the fence commits still removes the snapshot", () => {
  withTempRoot("pdpp-durable-state-pre-commit-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
    assert.throws(() =>
      resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
        beforeMigrationReconcile: () => {
          throw new Error("simulated failure before the fence");
        },
      })
    );
    assert.equal(
      readdirSync(dirname(canonicalPath)).some((name) => name.endsWith(".tmp")),
      false,
      "no row names the snapshot, so it is removed"
    );
    seedOutbox(legacyPath, SOURCE_A, "legacy-still-writable");
  });
});

function fakeSyncIo(platform: NodeJS.Platform) {
  const calls: string[] = [];
  return {
    calls,
    io: {
      close: (fd: number) => calls.push(`close ${fd}`),
      fsync: (fd: number) => calls.push(`fsync ${fd}`),
      open: (path: string, flags: string) => {
        calls.push(`open ${path} ${flags}`);
        return 7;
      },
      platform,
    },
  };
}

test("a file is synced through a writable handle, and a directory only where the platform allows it", () => {
  // Windows refuses to flush a handle opened read-only and cannot open a directory like a file.
  const win = fakeSyncIo("win32");
  syncFileDurably("C:\\state\\queue.sqlite", win.io);
  syncDirectoryDurably("C:\\state", win.io);
  assert.deepEqual(win.calls, ["open C:\\state\\queue.sqlite r+", "fsync 7", "close 7"]);

  const posix = fakeSyncIo("linux");
  syncFileDurably("/state/queue.sqlite", posix.io);
  syncDirectoryDurably("/state", posix.io);
  assert.deepEqual(posix.calls, [
    "open /state/queue.sqlite r+",
    "fsync 7",
    "close 7",
    "open /state r",
    "fsync 7",
    "close 7",
  ]);

  // The handle is closed when the sync fails.
  const failing = fakeSyncIo("linux");
  failing.io.fsync = () => {
    throw new Error("EIO");
  };
  assert.throws(() => syncFileDurably("/state/queue.sqlite", failing.io), /EIO/);
  assert.equal(failing.calls.at(-1), "close 7");
});

function dropTerminalTables(path: string): void {
  const db = new DatabaseSync(path);
  db.exec("DROP TABLE local_device_terminal_coverage_receipts; DROP TABLE local_device_terminal_commit_supersessions;");
  db.close();
}

test("once the retirement fence commits, the legacy file refuses writes to the observed-stream index for that source", () => {
  withTempRoot("pdpp-durable-state-fence-observed-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedOutbox(legacyPath, SOURCE_A, "legacy-a");
    seedOutbox(legacyPath, SOURCE_B, "legacy-b");
    const base = { connectorId: "claude-code", moduleUrl: modulePath(installRoot), sourceInstanceId: SOURCE_A, stateRoot };
    const write = (sql: string, ...values: string[]) => {
      const db = new DatabaseSync(legacyPath);
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.prepare(sql).run(...values);
      } finally {
        db.close();
      }
    };
    const insert = (source: string) =>
      write("INSERT OR REPLACE INTO local_device_observed_stream (outbox_id, source_instance_id, stream) VALUES ('x', ?, 's')", source);
    assert.throws(() =>
      resolveCollectorQueuePath({ ...base, afterRetirementFence: () => { throw new Error("simulated crash after durable retirement"); } })
    );
    assert.throws(() => insert(SOURCE_A), /retired/, "an insert is refused");
    insert(SOURCE_B);
    captureStderr(() => resolveCollectorQueuePath({ ...base, beforeMigrationReconcile: () => seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A) }));
    insert(SOURCE_A);
  });
});

test("an empty canonical queue that wins the race is refused like one found before the check, and both files stay", () => {
  withTempRoot("pdpp-durable-state-empty-winner-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    // Nothing pending, so the empty winner holds all the legacy work and the proof passes; the empty check still refuses it.
    seedDeliveredOutbox(legacyPath, SOURCE_A, "legacy-delivered");
    let expectedLegacyRows = 1;
    for (const hook of ["beforeMigrationReconcile", "beforeSnapshotPublish"] as const) {
      rmSync(canonicalPath, { force: true });
      const outcome = (() => {
        try {
          captureStderr(() =>
            resolveCollectorQueuePath({
              connectorId: "claude-code",
              moduleUrl: modulePath(installRoot),
              sourceInstanceId: SOURCE_A,
              stateRoot,
              // Another process creates an initialised but empty queue.
              [hook]: () => new LocalDeviceOutbox({ path: canonicalPath }).close(),
            })
          );
          return "accepted";
        } catch (error) {
          return error instanceof CollectorStateResolutionError ? error.code : "other";
        }
      })();
      assert.equal(outcome, "legacy_state_ambiguous", `${hook}: the empty winner is refused`);
      assert.equal(existsSync(canonicalPath), true, "the canonical file stays");
      assert.equal(sourceSummary(legacyPath, SOURCE_A), expectedLegacyRows, "the legacy rows stay");
      seedDeliveredOutbox(legacyPath, SOURCE_A, `legacy-writable-after-${hook}`);
      expectedLegacyRows += 1;
    }
  });
});

test("a carried table that the live legacy file has and the snapshot lacks stops the migration before it retires anything", () => {
  withTempRoot("pdpp-durable-state-new-table-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
    dropTerminalTables(legacyPath);
    const base = { connectorId: "claude-code", moduleUrl: modulePath(installRoot), sourceInstanceId: SOURCE_A, stateRoot };
    // Between the snapshot and the lock, an older collector opens the file and creates the tables.
    assert.throws(
      () => resolveCollectorQueuePath({ ...base, beforeMigrationReconcile: () => seedOutbox(legacyPath, SOURCE_A, "opened-by-older-collector") }),
      (error: unknown) =>
        error instanceof CollectorStateResolutionError &&
        /gained table local_device_terminal_coverage_receipts/.test(String((error.cause as Error | undefined)?.message))
    );
    assert.equal(existsSync(canonicalPath), false);
    seedOutbox(legacyPath, SOURCE_A, "still-writable");
    assert.equal(
      readdirSync(dirname(canonicalPath)).some((name) => name.endsWith(".tmp")),
      false,
      "no retirement row names the snapshot, so it is removed"
    );
    // The next start takes a new snapshot that has the tables, and finishes.
    assert.equal(resolveCollectorQueuePath(base), canonicalPath);
    assert.equal(sourceSummary(canonicalPath, SOURCE_A), 3);
  });
});

test("a supersession the legacy collector removed after the snapshot is not resurrected in the canonical queue", () => {
  withTempRoot("pdpp-durable-state-supersession-prune-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedTerminalState(legacyPath, SOURCE_A);
    assert.equal(retireIn(legacyPath, SOURCE_A), 1);
    resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
      beforeMigrationReconcile: () => {
        const db = new DatabaseSync(legacyPath);
        db.exec("DELETE FROM local_device_terminal_commit_supersessions");
        db.close();
      },
    });
    const canonical = new LocalDeviceOutbox({ path: canonicalPath });
    try {
      assert.equal(canonical.isTerminalCommitSuperseded(`${SOURCE_A}-rejected`), false);
    } finally {
      canonical.close();
    }
  });
});

test("when the fence cannot be lifted beside an authoritative canonical queue, the run warns and continues", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  withTempRoot("pdpp-durable-state-lift-fails-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
    const { result: resolved, stderr } = captureStderr(() =>
      resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
        beforeSnapshotPublish: () => {
          seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A);
          // The legacy file can no longer be opened for writing, so the fence cannot be lifted.
          chmodSync(legacyPath, 0o444);
        },
      })
    );
    chmodSync(legacyPath, 0o644);
    assert.equal(resolved, canonicalPath);
    assert.match(stderr, /could not lift the retirement fence/);
    assert.ok(stderr.includes(legacyPath));
  });
});

test("a failed fence lift with an empty canonical winner keeps the snapshot, so a restart recovers once the winner is gone", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  withTempRoot("pdpp-durable-state-lift-fails-recover-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedDeliveredOutbox(legacyPath, SOURCE_A, "legacy-delivered");
    const base = { connectorId: "claude-code", moduleUrl: modulePath(installRoot), sourceInstanceId: SOURCE_A, stateRoot };
    const snapshots = () => readdirSync(dirname(canonicalPath)).filter((name) => name.includes(".migration-") && name.endsWith(".tmp"));
    try {
      assert.throws(
        () =>
          captureStderr(() =>
            resolveCollectorQueuePath({
              ...base,
              beforeSnapshotPublish: () => {
                // An empty queue wins the race, and the legacy file can no longer be written, so the fence stays.
                new LocalDeviceOutbox({ path: canonicalPath }).close();
                chmodSync(legacyPath, 0o444);
              },
            })
          ),
        (error: unknown) => error instanceof CollectorStateResolutionError && error.code === "legacy_state_ambiguous"
      );
    } finally {
      // SQLite gives its -wal and -shm files the main file's mode when it creates them.
      for (const suffix of ["", "-wal", "-shm"]) {
        if (existsSync(`${legacyPath}${suffix}`)) {
          chmodSync(`${legacyPath}${suffix}`, 0o644);
        }
      }
    }
    assert.equal(snapshots().length, 1, "the snapshot the fence names is kept");
    // The empty winner is removed, as an operator would; the next start must recover, not refuse for good.
    rmSync(canonicalPath, { force: true });
    rmSync(`${canonicalPath}-wal`, { force: true });
    rmSync(`${canonicalPath}-shm`, { force: true });
    assert.equal(resolveCollectorQueuePath(base), canonicalPath);
    assert.equal(sourceSummary(canonicalPath, SOURCE_A), 1);
    assert.equal(snapshots().length, 0);
  });
});

/**
 * The guidance for a winner that lacks legacy work keeps both files and asks for reconciliation or a backup. It never
 * names deleting or removing a file: delivered uploads do not show that a queue's receipts or other state are redundant.
 */
function guidanceKeepsBothFiles(message: string): boolean {
  return /Keep both files\./.test(message) && /backup/.test(message) && !/\b(delet|remov)/i.test(message);
}

function resolveWithWinner(
  base: { connectorId: string; moduleUrl: string; sourceInstanceId: string; stateRoot: string },
  hook: "beforeMigrationReconcile" | "beforeSnapshotPublish",
  winner: () => void
): { result: string; stderr: string } {
  return captureStderr(() => resolveCollectorQueuePath({ ...base, [hook]: winner }));
}

for (const hook of ["beforeMigrationReconcile", "beforeSnapshotPublish"] as const) {
  test(`a canonical winner that lacks a legacy pending row is not accepted (${hook}): the snapshot and the fence stay, and a restart recovers`, () => {
    withTempRoot("pdpp-durable-state-winner-missing-row-", (root) => {
      const stateRoot = join(root, "user-state");
      const installRoot = join(root, "npx-temp-package");
      const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
      const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
      seedOutbox(legacyPath, SOURCE_A, "legacy-a");
      seedOutbox(legacyPath, SOURCE_A, "legacy-b");
      const base = { connectorId: "claude-code", moduleUrl: modulePath(installRoot), sourceInstanceId: SOURCE_A, stateRoot };
      const fenced = hook === "beforeSnapshotPublish";

      assert.throws(
        () =>
          resolveWithWinner(base, hook, () => {
            // The other process's queue holds one of the two pending rows and one of its own.
            seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A, (db) =>
              db.exec("DELETE FROM local_device_outbox WHERE id = 'legacy-b'")
            );
          }),
        (error: unknown) =>
          error instanceof CollectorStateResolutionError &&
          error.code === "legacy_state_ambiguous" &&
          error.message.includes("1 pending row(s)") &&
          error.message.includes(canonicalPath) &&
          guidanceKeepsBothFiles(error.message)
      );

      assert.deepEqual(ids(canonicalPath), ["canonical-own-row", "legacy-a"], "the winner is not touched");
      assert.equal(sourceSummary(legacyPath, SOURCE_A), 2, "the legacy rows stay");
      if (fenced) {
        assertLegacyFenced(legacyPath);
        assert.equal(migrationSnapshots(canonicalPath).length, 1, "the snapshot the fence names is kept");
      } else {
        assertLegacyStillWritable(legacyPath);
        assert.equal(migrationSnapshots(canonicalPath).length, 0, "no fence names this attempt's snapshot");
      }

      // The operator removes the winner; the next start migrates the legacy queue, both rows included.
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${canonicalPath}${suffix}`, { force: true });
      }
      assert.equal(resolveCollectorQueuePath(base), canonicalPath);
      assert.deepEqual(ids(canonicalPath), fenced ? ["legacy-a", "legacy-b"] : ["legacy-a", "legacy-b", "legacy-write-after-race"]);
      assert.equal(migrationSnapshots(canonicalPath).length, 0);
    });
  });
}

for (const table of ["receipt", "supersession"] as const) {
  test(`a canonical winner whose ${table} differs from the legacy queue's is not accepted: the snapshot and the fence stay`, () => {
    withTempRoot(`pdpp-durable-state-winner-${table}-`, (root) => {
      const stateRoot = join(root, "user-state");
      const installRoot = join(root, "npx-temp-package");
      const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
      const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
      seedTerminalState(legacyPath, SOURCE_A);
      assert.equal(retireIn(legacyPath, SOURCE_A), 1);
      seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
      const base = { connectorId: "claude-code", moduleUrl: modulePath(installRoot), sourceInstanceId: SOURCE_A, stateRoot };
      const change =
        table === "receipt"
          ? "UPDATE local_device_terminal_coverage_receipts SET run_sequence = 2"
          : "UPDATE local_device_terminal_commit_supersessions SET superseded_at = '2000-01-01T00:00:00.000Z'";

      assert.throws(
        () =>
          resolveWithWinner(base, "beforeSnapshotPublish", () =>
            seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A, (db) => db.exec(change))
          ),
        (error: unknown) =>
          error instanceof CollectorStateResolutionError &&
          error.code === "legacy_state_ambiguous" &&
          error.message.includes(table === "receipt" ? "1 receipt(s)" : "1 supersession(s)") &&
          error.message.includes("0 pending row(s)") &&
          guidanceKeepsBothFiles(error.message)
      );
      assertLegacyFenced(legacyPath);
      assert.equal(migrationSnapshots(canonicalPath).length, 1, "the snapshot the fence names is kept");
    });
  });
}

test("a canonical winner that holds every legacy pending row, receipt and supersession is accepted, whatever delivery state it has reached", () => {
  withTempRoot("pdpp-durable-state-winner-superset-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedTerminalState(legacyPath, SOURCE_A);
    assert.equal(retireIn(legacyPath, SOURCE_A), 1);
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
    const base = { connectorId: "claude-code", moduleUrl: modulePath(installRoot), sourceInstanceId: SOURCE_A, stateRoot };

    const { result, stderr } = resolveWithWinner(base, "beforeSnapshotPublish", () =>
      seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A, (db) =>
        // The winner has already delivered the pending row: the work is done there, not missing.
        db.exec("UPDATE local_device_outbox SET status = 'succeeded', attempt_count = 3 WHERE id = 'legacy-pending'")
      )
    );

    assert.equal(result, canonicalPath);
    assert.match(stderr, /holds every pending row, receipt and supersession/);
    assertLegacyStillWritable(legacyPath);
    assert.equal(migrationSnapshots(canonicalPath).length, 0, "the snapshot is dropped once the fence is lifted");
    assert.ok(ids(canonicalPath).includes("canonical-own-row"), "the winner's own row stays");
  });
});

test("the proof does not accept a winner that has no table for a legacy receipt", () => {
  withTempRoot("pdpp-durable-state-winner-no-table-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedTerminalState(legacyPath, SOURCE_A);
    const base = { connectorId: "claude-code", moduleUrl: modulePath(installRoot), sourceInstanceId: SOURCE_A, stateRoot };
    assert.throws(
      () =>
        resolveWithWinner(base, "beforeSnapshotPublish", () => {
          seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A);
          const db = new DatabaseSync(canonicalPath);
          db.exec("DROP TABLE local_device_terminal_coverage_receipts");
          db.close();
        }),
      (error: unknown) =>
        error instanceof CollectorStateResolutionError && error.message.includes("1 receipt(s)") && guidanceKeepsBothFiles(error.message)
    );
  });
});

test("the published queue's new name is flushed before the snapshot's name is removed", () => {
  withTempRoot("pdpp-durable-state-sync-order-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
    const directory = dirname(canonicalPath);
    const opened = new Map<number, string>();
    const atDirectorySync: { canonical: boolean; snapshots: number }[] = [];
    const io = {
      close: closeSync,
      fsync: (fd: number) => {
        if (opened.get(fd) === directory) {
          atDirectorySync.push({
            canonical: existsSync(canonicalPath),
            snapshots: readdirSync(directory).filter((name) => name.includes(".migration-") && name.endsWith(".tmp")).length,
          });
        }
        fsyncSync(fd);
      },
      open: (path: string, flags: string) => {
        const fd = openSync(path, flags);
        opened.set(fd, path);
        return fd;
      },
      platform: process.platform,
    };
    resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
      syncIo: io,
    });
    // First flush: both names exist (linked, not yet unlinked). Second: only the canonical name.
    // On Windows the adapter skips the directory flush (the platform refuses fsync on a directory), so none is made.
    assert.deepEqual(atDirectorySync, process.platform === "win32" ? [] : [
      { canonical: true, snapshots: 1 },
      { canonical: true, snapshots: 0 },
    ]);
  });
});

test("a supersession already in the snapshot takes the legacy file's later value, not its stale one", () => {
  withTempRoot("pdpp-durable-state-supersession-differs-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "claude-code", sourceInstanceId: SOURCE_A, stateRoot });
    seedTerminalState(legacyPath, SOURCE_A);
    assert.equal(retireIn(legacyPath, SOURCE_A), 1);
    resolveCollectorQueuePath({
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
      beforeMigrationReconcile: () => {
        const db = new DatabaseSync(legacyPath);
        db.exec("UPDATE local_device_terminal_commit_supersessions SET replacement_terminal_commit_id = 'later-replacement'");
        db.close();
      },
    });
    const db = new DatabaseSync(canonicalPath);
    try {
      const rows = db
        .prepare("SELECT replacement_terminal_commit_id AS replacement FROM local_device_terminal_commit_supersessions")
        .all();
      assert.deepEqual(rows.map((row) => row.replacement), ["later-replacement"]);
    } finally {
      db.close();
    }
  });
});

test("a fence left by a crashed attempt is lifted when a canonical queue appears before reconcile", () => {
  withTempRoot("pdpp-durable-state-stale-fence-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
    const base = {
      connectorId: "claude-code",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_A,
      stateRoot,
    };
    assert.throws(() =>
      resolveCollectorQueuePath({
        ...base,
        afterRetirementFence: () => {
          throw new Error("simulated crash after durable retirement");
        },
      })
    );
    assert.throws(() => assertLegacyStillWritable(legacyPath), /retired/);

    const { result: resolved, stderr } = captureStderr(() =>
      resolveCollectorQueuePath({
        ...base,
        beforeMigrationReconcile: () => seedWinnerHoldingLegacyWork(canonicalPath, legacyPath, SOURCE_A),
      })
    );

    assert.equal(resolved, canonicalPath);
    assertLegacyStillWritable(legacyPath);
    assert.equal(sourceSummary(legacyPath, SOURCE_A), 2);
    assert.match(stderr, /left writable/);
  });
});

test("a normal migration still migrates and fences the legacy source", () => {
  withTempRoot("pdpp-durable-state-normal-fence-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "npx-temp-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    seedOutbox(legacyPath, SOURCE_A, "legacy-pending");
    const { result: resolved, stderr } = captureStderr(() =>
      resolveCollectorQueuePath({
        connectorId: "claude-code",
        moduleUrl: modulePath(installRoot),
        sourceInstanceId: SOURCE_A,
        stateRoot,
      })
    );
    assert.equal(resolved, canonicalPath);
    assert.equal(stderr, "");
    assert.equal(sourceSummary(canonicalPath, SOURCE_A), 1);
    assert.throws(() => seedOutbox(legacyPath, SOURCE_A, "write-after-fence"));
    seedOutbox(legacyPath, SOURCE_B, "other-source-still-writable");
  });
});

test("migration fails closed when the legacy and canonical roots cross filesystems", () => {
  if (!existsSync("/dev/shm")) {
    return;
  }
  const crossFilesystemRoot = mkdtempSync(join("/dev/shm", "pdpp-durable-state-cross-"));
  try {
    withTempRoot("pdpp-durable-state-cross-source-", (root) => {
      const legacyPath = packageLegacyPath(join(root, "npx-temp-package"), "collector-runner-queue.sqlite");
      seedOutbox(legacyPath, SOURCE_A);
      assert.notEqual(statSync(join(root, "npx-temp-package")).dev, statSync(crossFilesystemRoot).dev);
      assert.throws(
        () =>
          resolveCollectorQueuePath({
            connectorId: "claude-code",
            moduleUrl: modulePath(join(root, "npx-temp-package")),
            sourceInstanceId: SOURCE_A,
            stateRoot: crossFilesystemRoot,
          }),
        (error: unknown) =>
          error instanceof CollectorStateResolutionError && error.code === "legacy_state_migration_failed"
      );
      assert.equal(existsSync(legacyPath), true);
    });
  } finally {
    rmSync(crossFilesystemRoot, { force: true, recursive: true });
  }
});

test("migration ignores an orphaned crash artifact and restart reuses the installed canonical copy", () => {
  withTempRoot("pdpp-durable-state-restart-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "reaped-npx-package");
    const legacyPath = packageLegacyPath(installRoot, "collector-runner-queue.sqlite");
    const canonicalPath = canonicalCollectorQueuePath({ connectorId: "codex", sourceInstanceId: SOURCE_B, stateRoot });
    seedOutbox(legacyPath, SOURCE_B);
    mkdirSync(collectorStateDirectory(stateRoot), { recursive: true });
    const orphanedTemporaryPath = `${canonicalPath}.migration-crashed.tmp`;
    writeFileSync(orphanedTemporaryPath, "partial snapshot");

    const first = resolveCollectorQueuePath({
      connectorId: "codex",
      moduleUrl: modulePath(installRoot),
      sourceInstanceId: SOURCE_B,
      stateRoot,
    });
    const second = resolveCollectorQueuePath({
      connectorId: "codex",
      moduleUrl: modulePath(join(root, "new-install")),
      sourceInstanceId: SOURCE_B,
      stateRoot,
    });

    assert.equal(first, canonicalPath);
    assert.equal(second, canonicalPath);
    assert.equal(existsSync(orphanedTemporaryPath), true);
    assert.equal(existsSync(legacyPath), true);
    assert.equal(sourceSummary(canonicalPath, SOURCE_B), 1);
  });
});

test("multiple nonempty legacy stores fail closed, and an empty canonical file is not allowed to hide one", () => {
  withTempRoot("pdpp-durable-state-ambiguous-", (root) => {
    const stateRoot = join(root, "user-state");
    const installRoot = join(root, "package");
    const legacyA = packageLegacyPath(installRoot, "a.sqlite");
    const legacyB = packageLegacyPath(installRoot, "b.sqlite");
    seedOutbox(legacyA, SOURCE_A);
    seedOutbox(legacyB, SOURCE_A);

    assert.throws(
      () =>
        resolveCollectorQueuePath({
          connectorId: "claude-code",
          moduleUrl: modulePath(installRoot),
          sourceInstanceId: SOURCE_A,
          stateRoot,
        }),
      (error: unknown) => error instanceof CollectorStateResolutionError && error.code === "legacy_state_ambiguous"
    );
    assert.equal(existsSync(legacyA), true);
    assert.equal(existsSync(legacyB), true);

    const canonicalPath = canonicalCollectorQueuePath({
      connectorId: "claude-code",
      sourceInstanceId: SOURCE_A,
      stateRoot,
    });
    const emptyCanonical = new LocalDeviceOutbox({ path: canonicalPath });
    emptyCanonical.close();
    assert.throws(
      () =>
        resolveCollectorQueuePath({
          connectorId: "claude-code",
          moduleUrl: modulePath(installRoot),
          sourceInstanceId: SOURCE_A,
          stateRoot,
        }),
      (error: unknown) => error instanceof CollectorStateResolutionError && error.code === "legacy_state_ambiguous"
    );
    assert.equal(existsSync(canonicalPath), true);
    assert.equal(sourceSummary(legacyA, SOURCE_A), 1);
    assert.equal(sourceSummary(legacyB, SOURCE_A), 1);
  });
});
