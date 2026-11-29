// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The activation/registration promise of the OCI connector installer, tested
 * through production wiring: the SQLite install store, the production
 * `registerManifest` (registerConnector), the lifecycle and install locks, and
 * the startup manifest reconcile. Only the OCI download is replaced.
 *
 * The promise, derived from the code and docs (cited in the PR body):
 *   1. `registerManifest` throws before it commits: the install store goes back
 *      to the previous record (or none) and the published root is removed.
 *   2. The deadline passes before registration starts: same rollback.
 *   3. The deadline passes after registration started: the install completes,
 *      so the active record and the registry manifest agree.
 *   4. The process dies in the window between `store.activate` and the
 *      registry commit: the two disagree until the next start. Startup
 *      reconcile (`reconcilePolyfillManifests` over the install store) re-
 *      registers the installed manifest and restores agreement.
 *   5. The process dies after the registry commit: the derived-repair queue
 *      was written in the same transaction, so the maintenance sweep still
 *      finds it after restart.
 *
 * Limit: SIGKILL keeps the kernel page cache. These tests prove recovery from
 * a process crash, not fsync or power-loss durability.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  __setRegisterConnectorPhaseHookForTest,
  getConnectorManifest,
  normalizeConnectorManifestForStorage,
} from "../server/auth.ts";
import { acquireDirectoryLock } from "../server/connector-install/directory-lock.ts";
import {
  type ConnectorInstallRecord,
  type ConnectorInstallStore,
  ConnectorInstallTimeoutError,
  createConnectorInstallService,
  createConnectorInstallStore,
} from "../server/connector-install/index.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { repairBackupOf } from "../server/connector-install/root-swap.ts";
import { closeDb, initDb } from "../server/db.ts";
import { reconcilePolyfillManifests } from "../server/polyfill-manifest-reconcile.ts";
import { listPendingRecordDerivedRepairs, runRecordDerivedRepairRound } from "../server/record-derived-repair.ts";
import { GMAIL_INSTALL_DIGEST, installedGmail } from "./helpers/connector-install-gmail-fixture.ts";
import { killChildAt, runCrashChild } from "./helpers/crash-harness.ts";

const CHILD = join(import.meta.dirname, "fixtures/crash/connector-install-registration-child.ts");
const ARTIFACT_DOWNLOAD_FAILED_RE = /artifact download failed/;
const UPDATE_DIGEST = `sha256:${"c".repeat(64)}`;
const UPDATE_VERSION = "9.1.0";
const CONFIG_DIGEST = `sha256:${"b".repeat(64)}`;

interface Sandbox {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly dir: string;
}

async function withSandbox(run: (sandbox: Sandbox) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-install-registration-"));
  const sandbox = {
    dataDir: join(dir, "data"),
    dbPath: join(dir, "pdpp.sqlite"),
    dir,
  };
  mkdirSync(sandbox.dataDir, { recursive: true });
  const previous = process.env.PDPP_DATA_DIR;
  process.env.PDPP_DATA_DIR = sandbox.dataDir;
  try {
    await run(sandbox);
  } finally {
    __setRegisterConnectorPhaseHookForTest(null);
    closeDb();
    if (previous === undefined) {
      delete process.env.PDPP_DATA_DIR;
    } else {
      process.env.PDPP_DATA_DIR = previous;
    }
    rmSync(dir, { force: true, recursive: true });
  }
}

function writeArtifact(root: string, manifest: Record<string, unknown>): void {
  mkdirSync(join(root, "profile"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(manifest));
  writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
  writeFileSync(join(root, "provenance.json"), "{}\n");
}

/** The production install service with a replaceable store and manifest. */
function installService(
  dataDir: string,
  options: {
    readonly digest?: string;
    readonly installArtifact?: (root: string) => void;
    readonly installTimeoutMs?: number;
    readonly manifest?: Record<string, unknown>;
    readonly store?: ConnectorInstallStore;
  } = {}
) {
  const digest = options.digest ?? GMAIL_INSTALL_DIGEST;
  const manifest = options.manifest ?? installedGmail;
  return createConnectorInstallService({
    catalogLoader: async () => [
      {
        bindings: {},
        config_digest: CONFIG_DIGEST,
        connector_id: "gmail",
        connector_key: "gmail",
        digest,
        latest: true,
        version: String(manifest.version),
      },
    ],
    dataDir,
    installArtifact:
      options.installArtifact ??
      ((root) => {
        writeArtifact(root, manifest);
      }),
    ...(options.installTimeoutMs === undefined ? {} : { installTimeoutMs: options.installTimeoutMs }),
    registerManifest: installedConnectorManifestRegistration.registerManifest,
    store: options.store ?? createConnectorInstallStore(),
  });
}

const updatedGmail = { ...installedGmail, version: UPDATE_VERSION };
/** The registry rejects this manifest before it writes anything. */
const unregistrableGmail = {
  ...updatedGmail,
  runtime_requirements: { bindings: "not-an-object" },
};

const CORRUPTED_EXECUTABLE = "process.exit(1);\n";

function executableOf(root: string): string {
  return readFileSync(join(root, "dist", "collection-profile.mjs"), "utf8");
}

/** Install transactions and repair backups left beside gmail's roots. */
function installLeftovers(dataDir: string): string[] {
  return readdirSync(join(dataDir, "connectors", "gmail")).filter((name) => name.startsWith("."));
}

function rootOf(dataDir: string, digest: string): string {
  return join(dataDir, "connectors", "gmail", digest);
}

async function registeredVersion(): Promise<unknown> {
  return (await getConnectorManifest("gmail"))?.version ?? null;
}

async function activeRecord(): Promise<ConnectorInstallRecord | null> {
  return await createConnectorInstallStore().getActive("gmail");
}

/** What a reader of the install store and the registry sees right now. */
async function agreement(): Promise<{
  readonly agree: boolean;
  readonly activeDigest: string | null;
  readonly activeVersion: unknown;
  readonly registeredVersion: unknown;
}> {
  const active = await activeRecord();
  const registered = await getConnectorManifest("gmail");
  const agree =
    active !== null &&
    registered !== null &&
    JSON.stringify(sortKeys(normalizeConnectorManifestForStorage(active.manifest).storedManifest)) ===
      JSON.stringify(sortKeys(registered));
  return {
    activeDigest: active?.digest ?? null,
    activeVersion: active?.manifest.version ?? null,
    agree,
    registeredVersion: registered?.version ?? null,
  };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, entry]) => [key, sortKeys(entry)])
    );
  }
  return value;
}

/** The real startup path: reconcile the registry against verified installs. */
async function startupReconcile(dir: string): Promise<Awaited<ReturnType<typeof reconcilePolyfillManifests>>> {
  const emptyFixtures = join(dir, "no-reference-fixtures");
  mkdirSync(emptyFixtures, { recursive: true });
  return await reconcilePolyfillManifests({
    enabled: true,
    installStore: createConnectorInstallStore(),
    log: () => undefined,
    referenceFixturesDir: emptyFixtures,
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    assert.ok(Date.now() - started < timeoutMs, "condition was not met in time");
    await new Promise((settle) => setTimeout(settle, 20));
  }
}

/** True when nothing holds the install fence: probe it by taking and dropping it. */
function installFenceIsFree(dataDir: string): boolean {
  try {
    acquireDirectoryLock(dataDir, ".connector-install.lock", "busy").release();
    return true;
  } catch {
    return false;
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// 1 and 2: rollback while nothing is committed in the registry
// ---------------------------------------------------------------------------

test("a registry rejection before commit restores the previous install and registry (update)", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const previous = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    assert.deepEqual(await registeredVersion(), previous.manifest.version);

    await assert.rejects(
      installService(dataDir, {
        digest: UPDATE_DIGEST,
        manifest: unregistrableGmail,
      }).install("gmail", UPDATE_DIGEST),
      /bindings/
    );

    assert.deepEqual(
      (await activeRecord())?.digest,
      GMAIL_INSTALL_DIGEST,
      "the pointer is back on the previous digest"
    );
    assert.equal(existsSync(rootOf(dataDir, UPDATE_DIGEST)), false, "the new root is removed");
    assert.equal(existsSync(rootOf(dataDir, GMAIL_INSTALL_DIGEST)), true, "the previous root stays");
    assert.deepEqual(await agreement(), {
      activeDigest: GMAIL_INSTALL_DIGEST,
      activeVersion: previous.manifest.version,
      agree: true,
      registeredVersion: previous.manifest.version,
    });
  });
});

test("a registry rejection before commit leaves no install, no root and no registry row (first install)", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);

    await assert.rejects(
      installService(dataDir, { manifest: unregistrableGmail }).install("gmail", GMAIL_INSTALL_DIGEST),
      /bindings/
    );

    assert.equal(await activeRecord(), null);
    assert.equal(existsSync(rootOf(dataDir, GMAIL_INSTALL_DIGEST)), false);
    assert.equal(await getConnectorManifest("gmail"), null);
  });
});

test("installs a catalog connector whose key no build ever saw", async () => {
  // A connector published to the catalog after this server was built: a
  // registry-URL connector_id with a matching declared connector_key. Install
  // must work without a server redeploy.
  const key = "unlisted-catalog-connector";
  const manifest = {
    ...installedGmail,
    connector_id: `https://registry.pdpp.dev/connectors/${key}`,
    connector_key: key,
    legacy_source_ids: [`https://registry.pdpp.dev/connectors/${key}`],
    manifest_uri: `https://registry.pdpp.dev/connectors/${key}`,
  };
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const service = createConnectorInstallService({
      catalogLoader: async () => [
        {
          bindings: {},
          config_digest: CONFIG_DIGEST,
          connector_id: key,
          connector_key: key,
          digest: GMAIL_INSTALL_DIGEST,
          latest: true,
          version: String(manifest.version),
        },
      ],
      dataDir,
      installArtifact: (root) => {
        writeArtifact(root, manifest);
      },
      registerManifest: installedConnectorManifestRegistration.registerManifest,
      store: createConnectorInstallStore(),
    });

    const active = await service.install(key, GMAIL_INSTALL_DIGEST);

    assert.equal(active.connectorId, key);
    assert.equal((await createConnectorInstallStore().getActive(key))?.digest, GMAIL_INSTALL_DIGEST);
    const registered = await getConnectorManifest(key);
    assert.equal(registered?.connector_id, key);
    assert.equal(registered?.connector_key, key);
    assert.equal(registered?.manifest_uri, `https://registry.pdpp.dev/connectors/${key}`);
  });
});

test("a deadline that passes before registration starts rolls the install back", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const previous = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    // The pointer write is slow; the deadline passes while it runs, before
    // registerManifest is reached.
    const base = createConnectorInstallStore();
    const gate = deferred();
    const entered = deferred();
    const slowStore: ConnectorInstallStore = {
      ...base,
      activate: async (record) => {
        await base.activate(record);
        if (record.digest === UPDATE_DIGEST) {
          entered.resolve();
          await gate.promise;
        }
      },
    };
    const installing = installService(dataDir, {
      digest: UPDATE_DIGEST,
      installTimeoutMs: 100,
      manifest: updatedGmail,
      store: slowStore,
    }).install("gmail", UPDATE_DIGEST);
    const settled = installing.then(
      () => null,
      (error: unknown) => error
    );
    await entered.promise;
    await new Promise((settle) => setTimeout(settle, 300));
    const error = await settled;
    assert.ok(error instanceof ConnectorInstallTimeoutError, String(error));
    gate.resolve();
    // The aborted work still owns the install fence; it ends by rolling back.
    await waitFor(() => installFenceIsFree(dataDir));
    assert.equal((await activeRecord())?.digest, GMAIL_INSTALL_DIGEST, "the pointer is back on the previous digest");
    assert.equal(existsSync(rootOf(dataDir, UPDATE_DIGEST)), false);
    assert.equal(await registeredVersion(), previous.manifest.version, "the registry never saw the new manifest");
  });
});

// ---------------------------------------------------------------------------
// 3: the deadline passes after the registry committed
// ---------------------------------------------------------------------------

test("a deadline after the registry committed lets the install finish with pointer and registry agreeing", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    const committed = deferred();
    const resume = deferred();
    __setRegisterConnectorPhaseHookForTest(async (point, context) => {
      if (
        point === "after-manifest-persisted" &&
        context.manifest &&
        (context.manifest as { version?: unknown }).version === UPDATE_VERSION
      ) {
        committed.resolve();
        await resume.promise;
      }
    });
    const installing = installService(dataDir, {
      digest: UPDATE_DIGEST,
      installTimeoutMs: 100,
      manifest: updatedGmail,
    }).install("gmail", UPDATE_DIGEST);
    const settled = installing.then(
      () => null,
      (error: unknown) => error
    );
    await committed.promise;
    // The registry row is already committed on its own connection.
    assert.equal(await registeredVersion(), UPDATE_VERSION);
    const timeout = await settled;
    assert.ok(timeout instanceof ConnectorInstallTimeoutError, String(timeout));
    resume.resolve();
    // Wait for the late completion to release the lifecycle lock and settle.
    await waitFor(() => installFenceIsFree(dataDir));

    assert.deepEqual(await agreement(), {
      activeDigest: UPDATE_DIGEST,
      activeVersion: UPDATE_VERSION,
      agree: true,
      registeredVersion: UPDATE_VERSION,
    });
    assert.equal(existsSync(rootOf(dataDir, UPDATE_DIGEST)), true, "the new root stays published");
  });
});

// ---------------------------------------------------------------------------
// 4 and 5: process death around the registry commit
// ---------------------------------------------------------------------------

test("killed between the pointer write and the registry commit: startup reconcile restores agreement (update)", async () => {
  await withSandbox(async ({ dataDir, dbPath, dir }) => {
    const env = { PDPP_DATA_DIR: dataDir };
    await runCrashChild(CHILD, { args: [dbPath, dataDir, "seed"], env });
    await killChildAt(CHILD, "connector-install:after-activate", {
      args: [dbPath, dataDir, "update"],
      env,
    });

    await initDb(dbPath);
    // The crash window is real: the pointer is ahead of the registry.
    assert.deepEqual(await agreement(), {
      activeDigest: UPDATE_DIGEST,
      activeVersion: UPDATE_VERSION,
      agree: false,
      registeredVersion: installedGmail.version,
    });

    const first = await startupReconcile(dir);
    assert.equal(first.updated, 1, "reconcile re-registered the installed manifest");
    assert.deepEqual(await agreement(), {
      activeDigest: UPDATE_DIGEST,
      activeVersion: UPDATE_VERSION,
      agree: true,
      registeredVersion: UPDATE_VERSION,
    });
    // A second start finds nothing to do.
    const second = await startupReconcile(dir);
    assert.equal(second.unchanged, 1);
    assert.equal(second.updated, 0);
  });
});

test("killed between the pointer write and the registry commit: startup reconcile registers the manifest (first install)", async () => {
  await withSandbox(async ({ dataDir, dbPath, dir }) => {
    const env = { PDPP_DATA_DIR: dataDir };
    await killChildAt(CHILD, "connector-install:after-activate", {
      args: [dbPath, dataDir, "install"],
      env,
    });

    await initDb(dbPath);
    assert.deepEqual(await agreement(), {
      activeDigest: GMAIL_INSTALL_DIGEST,
      activeVersion: installedGmail.version,
      agree: false,
      registeredVersion: null,
    });

    const summary = await startupReconcile(dir);
    assert.equal(summary.registered, 1, "the missing manifest of a listed install is registered");
    assert.equal((await agreement()).agree, true);
  });
});

test("killed after the registry commit: pointer and registry agree and the derived-repair queue survives", async () => {
  await withSandbox(async ({ dataDir, dbPath, dir }) => {
    const env = { PDPP_DATA_DIR: dataDir };
    await runCrashChild(CHILD, { args: [dbPath, dataDir, "seed"], env });
    await killChildAt(CHILD, "connector-install:after-register", {
      args: [dbPath, dataDir, "update"],
      env,
    });

    await initDb(dbPath);
    assert.deepEqual(await agreement(), {
      activeDigest: UPDATE_DIGEST,
      activeVersion: UPDATE_VERSION,
      agree: true,
      registeredVersion: UPDATE_VERSION,
    });
    const queued = await listPendingRecordDerivedRepairs({
      connectorId: "gmail",
    });
    assert.ok(queued.length > 0, "the repair queued with the manifest is still there after the kill");
    assert.ok(queued.every((repair) => repair.connectorInstanceId === "cin_gmail_crash"));

    // The maintenance sweep drains it; startup reconcile has nothing to change.
    const round = await runRecordDerivedRepairRound({ connectorId: "gmail" });
    assert.equal(round.failed, 0);
    assert.deepEqual(await listPendingRecordDerivedRepairs({ connectorId: "gmail" }), []);
    assert.equal((await startupReconcile(dir)).unchanged, 1);
  });
});

test("a retried install after a kill between pointer and registry also restores agreement", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    const env = { PDPP_DATA_DIR: dataDir };
    await killChildAt(CHILD, "connector-install:after-activate", {
      args: [dbPath, dataDir, "install"],
      env,
    });
    await initDb(dbPath);
    assert.equal((await agreement()).agree, false);

    await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);

    assert.equal((await agreement()).agree, true);
  });
});

test("killed after the root is published and before the pointer write: a retried install reinstalls the root", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    const env = { PDPP_DATA_DIR: dataDir };
    await killChildAt(CHILD, "connector-install:after-publish", {
      args: [dbPath, dataDir, "install"],
      env,
    });
    await initDb(dbPath);
    assert.equal(existsSync(rootOf(dataDir, GMAIL_INSTALL_DIGEST)), true, "the crash left a published root");
    assert.equal(await activeRecord(), null, "no pointer was written");

    const installed = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);

    assert.equal(installed.digest, GMAIL_INSTALL_DIGEST);
    assert.equal((await agreement()).agree, true, "the reinstalled root is active and registered");
  });
});

// A root with no active record was never verified in place, so nothing it contains can vouch for
// itself. Hashing its bytes into a fresh record would make the altered bytes the verified ones, so
// the install removes the leftover and takes the bytes from the verified artifact again.
test("a root left by a crash and then altered is not adopted: the retry installs the verified bytes", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    const env = { PDPP_DATA_DIR: dataDir };
    await killChildAt(CHILD, "connector-install:after-publish", {
      args: [dbPath, dataDir, "install"],
      env,
    });
    await initDb(dbPath);
    const root = rootOf(dataDir, GMAIL_INSTALL_DIGEST);
    writeFileSync(join(root, "dist", "collection-profile.mjs"), "process.exit(1);\n");
    writeFileSync(join(root, "provenance.json"), '{"altered":true}\n');
    writeFileSync(join(root, "source-declaration.json"), '{"altered":true}');
    writeFileSync(join(root, "planted-extra.mjs"), "export {};\n");

    const installed = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);

    assert.equal(readFileSync(join(installed.root, "dist", "collection-profile.mjs"), "utf8"), "export {};\n");
    assert.equal(readFileSync(join(installed.root, "provenance.json"), "utf8"), "{}\n");
    assert.equal(existsSync(join(installed.root, "source-declaration.json")), false, "an altered sidecar is gone");
    assert.equal(existsSync(join(installed.root, "planted-extra.mjs")), false, "nothing the crash left survives");
    assert.equal((await agreement()).agree, true);
  });
});

test("a root left by a crash with only its executable altered is not adopted", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    const env = { PDPP_DATA_DIR: dataDir };
    await killChildAt(CHILD, "connector-install:after-publish", {
      args: [dbPath, dataDir, "install"],
      env,
    });
    await initDb(dbPath);
    writeFileSync(join(rootOf(dataDir, GMAIL_INSTALL_DIGEST), "dist", "collection-profile.mjs"), "process.exit(1);\n");

    const installed = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);

    assert.equal(readFileSync(join(installed.root, "dist", "collection-profile.mjs"), "utf8"), "export {};\n");
    assert.equal(installed.entrypointSha256, `sha256:${createHash("sha256").update("export {};\n").digest("hex")}`);
  });
});

// An update killed after publishing B leaves an orphan B root while A is still active. The active
// record is A's, so nothing vouches for B's bytes: the retry must take them from the verified
// artifact, not hash whatever is on disk.
test("an update orphan root that was altered is not adopted: the retry installs the verified bytes", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    const env = { PDPP_DATA_DIR: dataDir };
    await runCrashChild(CHILD, { args: [dbPath, dataDir, "seed"], env });
    await killChildAt(CHILD, "connector-install:after-publish", {
      args: [dbPath, dataDir, "update"],
      env,
    });
    await initDb(dbPath);
    assert.equal((await activeRecord())?.digest, GMAIL_INSTALL_DIGEST, "A is still active");
    const rootA = rootOf(dataDir, GMAIL_INSTALL_DIGEST);
    const rootB = rootOf(dataDir, UPDATE_DIGEST);
    assert.equal(existsSync(rootB), true, "the kill left a published B root");
    const executableA = readFileSync(join(rootA, "dist", "collection-profile.mjs"), "utf8");
    writeFileSync(join(rootB, "dist", "collection-profile.mjs"), "process.exit(1);\n");
    writeFileSync(join(rootB, "provenance.json"), '{"altered":true}\n');
    writeFileSync(join(rootB, "planted-extra.mjs"), "export {};\n");

    const installed = await installService(dataDir, { digest: UPDATE_DIGEST, manifest: updatedGmail }).install(
      "gmail",
      UPDATE_DIGEST
    );

    assert.equal(readFileSync(join(installed.root, "dist", "collection-profile.mjs"), "utf8"), "export {};\n");
    assert.equal(readFileSync(join(installed.root, "provenance.json"), "utf8"), "{}\n");
    assert.equal(installed.entrypointSha256, `sha256:${createHash("sha256").update("export {};\n").digest("hex")}`);
    assert.equal(existsSync(join(installed.root, "planted-extra.mjs")), false, "nothing the kill left survives");
    assert.equal(readFileSync(join(rootA, "dist", "collection-profile.mjs"), "utf8"), executableA, "A is untouched");
    assert.deepEqual(await agreement(), {
      activeDigest: UPDATE_DIGEST,
      activeVersion: UPDATE_VERSION,
      agree: true,
      registeredVersion: UPDATE_VERSION,
    });
  });
});

// Repair replaces the root of a recorded install. The replacement is staged first, so a failure
// leaves the recorded root where it was instead of a pointer naming a missing directory.
test("repairing a corrupted active root: an installer that rejects leaves the recorded root in place", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const first = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    writeFileSync(join(first.root, "dist", "collection-profile.mjs"), CORRUPTED_EXECUTABLE);

    await assert.rejects(
      installService(dataDir, {
        installArtifact: () => {
          throw new Error("artifact download failed");
        },
      }).install("gmail", GMAIL_INSTALL_DIGEST),
      ARTIFACT_DOWNLOAD_FAILED_RE
    );

    const active = await activeRecord();
    assert.equal(active?.digest, GMAIL_INSTALL_DIGEST);
    assert.equal(active?.root, first.root, "the active pointer still names the recorded root");
    assert.equal(executableOf(first.root), CORRUPTED_EXECUTABLE, "the recorded root's bytes are untouched");
    assert.deepEqual(installLeftovers(dataDir), [], "no transaction is left beside the root");
  });
});

test("repairing a corrupted active root: a registration rejection restores the recorded root", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const first = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    writeFileSync(join(first.root, "dist", "collection-profile.mjs"), CORRUPTED_EXECUTABLE);

    await assert.rejects(
      installService(dataDir, { manifest: unregistrableGmail }).install("gmail", GMAIL_INSTALL_DIGEST)
    );

    const active = await activeRecord();
    assert.equal(active?.digest, GMAIL_INSTALL_DIGEST);
    assert.equal(active?.manifest.version, installedGmail.version, "the previous record is back");
    assert.equal(active?.root, first.root);
    assert.equal(executableOf(first.root), CORRUPTED_EXECUTABLE, "the saved root, not the replacement, is back");
    assert.deepEqual(installLeftovers(dataDir), [], "the backup is removed once the root is restored");
  });
});

test("repairing a corrupted active root with a good artifact replaces the root and keeps pointer and registry agreeing", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const first = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    writeFileSync(join(first.root, "dist", "collection-profile.mjs"), CORRUPTED_EXECUTABLE);

    const repaired = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);

    assert.equal(repaired.root, first.root);
    assert.equal(executableOf(repaired.root), "export {};\n");
    assert.deepEqual(installLeftovers(dataDir), [], "the replaced root is not kept");
    assert.equal((await agreement()).agree, true);
  });
});

// On Windows a file held open in the old root makes removing the saved copy fail. The replacement is
// already published and recorded by then, so the install is done and the leftover is cleaned next time.
test("a repair whose saved copy cannot be removed still succeeds, and the next install cleans it up", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const first = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    writeFileSync(join(first.root, "dist", "collection-profile.mjs"), CORRUPTED_EXECUTABLE);
    const backup = repairBackupOf(first.root);
    const realRm = fs.rmSync;
    let injected = false;
    fs.rmSync = ((path: string, options?: fs.RmOptions) => {
      // The saved copy exists only after the repair moved the root aside; the cleanup before that must work.
      if (String(path) === backup && existsSync(join(backup, "previous"))) {
        injected = true;
        throw Object.assign(new Error("EBUSY: injected"), { code: "EBUSY" });
      }
      return realRm(path, options);
    }) as typeof fs.rmSync;
    syncBuiltinESMExports();
    let repaired: ConnectorInstallRecord;
    try {
      repaired = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    } finally {
      fs.rmSync = realRm;
      syncBuiltinESMExports();
    }

    assert.equal(injected, true);
    assert.equal(repaired.root, first.root);
    assert.equal(executableOf(first.root), "export {};\n", "the replacement is the published root");
    assert.equal((await agreement()).agree, true, "pointer and registry agree");
    assert.equal(installLeftovers(dataDir).length, 1, "the saved copy is left behind");

    await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    assert.deepEqual(installLeftovers(dataDir), [], "the next install removes it");
  });
});

// A retained record is trusted only as a regular file this process wrote. A symlink at that path
// lets whoever planted it choose the hashes, so it must never vouch for altered orphan bytes.
test("a symlinked retained record does not vouch for altered orphan bytes", async () => {
  await withSandbox(async ({ dataDir, dbPath, dir }) => {
    await initDb(dbPath);
    await installService(dataDir, { digest: UPDATE_DIGEST, manifest: updatedGmail }).install("gmail", UPDATE_DIGEST);
    await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    const rootB = rootOf(dataDir, UPDATE_DIGEST);
    const altered = "process.exit(1);\n";
    writeFileSync(join(rootB, "dist", "collection-profile.mjs"), altered);
    const retainedPath = join(dataDir, "connectors", ".retained", `gmail-${UPDATE_DIGEST.replace(":", "-")}.json`);
    const record = JSON.parse(readFileSync(retainedPath, "utf8"));
    record.entrypointSha256 = `sha256:${createHash("sha256").update(altered).digest("hex")}`;
    const planted = join(dir, "planted.json");
    writeFileSync(planted, JSON.stringify(record));
    rmSync(retainedPath);
    symlinkSync(planted, retainedPath);
    let staged = 0;

    await installService(dataDir, {
      digest: UPDATE_DIGEST,
      installArtifact: (root) => {
        staged += 1;
        writeArtifact(root, updatedGmail);
      },
      manifest: updatedGmail,
    })
      .install("gmail", UPDATE_DIGEST)
      .catch(() => undefined);

    assert.equal(staged, 1, "the install went back to the verified artifact");
    assert.equal(readFileSync(join(rootB, "dist", "collection-profile.mjs"), "utf8"), "export {};\n");
  });
});

// Going back to a digest whose root and retained record are both on disk needs no download: the bytes
// are checked against the record, and the record becomes active again.
test("returning to a retained digest reuses and verifies its root without downloading", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    await installService(dataDir, { digest: UPDATE_DIGEST, manifest: updatedGmail }).install("gmail", UPDATE_DIGEST);
    await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    const rootB = rootOf(dataDir, UPDATE_DIGEST);
    const entrypoint = join(rootB, "dist", "collection-profile.mjs");
    const inodeBefore = statSync(entrypoint).ino;
    let downloads = 0;

    const back = await installService(dataDir, {
      digest: UPDATE_DIGEST,
      installArtifact: () => {
        downloads += 1;
        throw new Error("artifact download failed");
      },
      manifest: updatedGmail,
    }).install("gmail", UPDATE_DIGEST);

    assert.equal(downloads, 0, "the retained root needs no download");
    assert.equal(back.root, rootB);
    assert.equal(statSync(entrypoint).ino, inodeBefore, "the same bytes on disk, not a republished copy");
    assert.equal(executableOf(rootB), "export {};\n");
    const active = await activeRecord();
    assert.equal(active?.digest, UPDATE_DIGEST);
    assert.equal(active?.root, rootB);
    assert.deepEqual(await agreement(), {
      activeDigest: UPDATE_DIGEST,
      activeVersion: UPDATE_VERSION,
      agree: true,
      registeredVersion: UPDATE_VERSION,
    });
  });
});

// If the put-back of the recorded root fails, the transaction holds the only copy. It must stay.
test("a failed rollback of a repair keeps the previous root in its transaction", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const first = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    writeFileSync(join(first.root, "dist", "collection-profile.mjs"), CORRUPTED_EXECUTABLE);
    const realRename = fs.renameSync;
    let injected = false;
    fs.renameSync = ((from: string, to: string) => {
      if (!injected && String(from).endsWith("/previous") && to === first.root) {
        injected = true;
        throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
      }
      return realRename(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    let failure: unknown;
    try {
      failure = await installService(dataDir, { manifest: unregistrableGmail })
        .install("gmail", GMAIL_INSTALL_DIGEST)
        .then(
          () => assert.fail("the repair should fail"),
          (error: unknown) => error
        );
    } finally {
      fs.renameSync = realRename;
      syncBuiltinESMExports();
    }

    assert.equal(injected, true);
    const kept = installLeftovers(dataDir);
    assert.equal(kept.length, 1, "the backup holding the only copy is kept");
    const backup = join(dataDir, "connectors", "gmail", kept[0] ?? "");
    assert.equal(executableOf(join(backup, "previous")), CORRUPTED_EXECUTABLE, "it holds the recorded bytes");
    assert.ok(failure instanceof Error && failure.message.includes(backup), "the error names where the copy is");
  });
});

// A kill between moving the recorded root aside and publishing leaves the pointer naming a missing
// root. The next install of that id puts the root back before it tries anything else.
test("a root moved aside by a killed repair is restored before a retry, so a failing download does not matter", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const first = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    const transaction = repairBackupOf(first.root);
    mkdirSync(transaction);
    renameSync(first.root, join(transaction, "previous"));

    // The download would fail, so the retry can only succeed on the restored root.
    await installService(dataDir, {
      installArtifact: () => {
        throw new Error("artifact download failed");
      },
    }).install("gmail", GMAIL_INSTALL_DIGEST);

    assert.equal(executableOf(first.root), "export {};\n", "the recorded root is back");
    assert.deepEqual(installLeftovers(dataDir), [], "its transaction is gone");
    assert.equal((await activeRecord())?.root, first.root);
    assert.equal((await agreement()).agree, true);
  });
});

// A kill after the replacement was published leaves the old root in the repair backup while the new
// root verifies. The backup is redundant bytes and must not outlive the next install.
test("a repair backup left by a repair killed after its publish is removed by the next install", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const first = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    const backup = repairBackupOf(first.root);
    mkdirSync(join(backup, "previous"), { recursive: true });
    writeFileSync(join(backup, "previous", "stale.txt"), "stale");

    const installed = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);

    assert.equal(executableOf(installed.root), "export {};\n");
    assert.deepEqual(installLeftovers(dataDir), [], "the stale backup is gone");
    assert.equal((await agreement()).agree, true);
  });
});

// The next repair of a root replaces a backup an earlier killed repair left, so only one ever exists.
test("a repair replaces the backup of a repair killed earlier instead of adding a second", async () => {
  await withSandbox(async ({ dataDir, dbPath }) => {
    await initDb(dbPath);
    const first = await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);
    mkdirSync(join(repairBackupOf(first.root), "previous"), { recursive: true });
    writeFileSync(join(first.root, "dist", "collection-profile.mjs"), CORRUPTED_EXECUTABLE);

    await installService(dataDir).install("gmail", GMAIL_INSTALL_DIGEST);

    assert.equal(executableOf(first.root), "export {};\n", "the root was repaired");
    assert.deepEqual(installLeftovers(dataDir), [], "no backup remains");
  });
});

// Windows refuses to delete a folder with a file open in it (EPERM, EBUSY). The install must say so,
// not report an "already exists" error the owner cannot act on.
for (const code of ["EPERM", "EBUSY"]) {
  test(`an orphan root that cannot be removed (${code}) is reported with its folder and cause`, async () => {
    await withSandbox(async ({ dataDir, dbPath }) => {
      await killChildAt(CHILD, "connector-install:after-publish", {
        args: [dbPath, dataDir, "install"],
        env: { PDPP_DATA_DIR: dataDir },
      });
      await initDb(dbPath);
      const realRm = fs.rmSync;
      fs.rmSync = (() => {
        throw Object.assign(new Error(`${code}: resource busy or locked, rmdir`), { code });
      }) as typeof fs.rmSync;
      syncBuiltinESMExports();
      let failure: unknown;
      try {
        failure = await installService(dataDir)
          .install("gmail", GMAIL_INSTALL_DIGEST)
          .then(
            () => assert.fail("the install should fail"),
            (error: unknown) => error
          );
      } finally {
        fs.rmSync = realRm;
        syncBuiltinESMExports();
      }
      const message = failure instanceof Error ? failure.message : String(failure);
      assert.match(message, /Could not remove the folder .*gmail/);
      assert.ok(message.includes(code), "the cause is named");
      assert.doesNotMatch(message, /already exists/);
    });
  });
}
