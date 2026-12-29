// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { validateConnectorManifest } from "../server/connector-manifest-validation.ts";

import {
  type ConnectorCatalogSnapshot,
  type ConnectorCatalogView,
  type ConnectorCatalogEntry,
  ConnectorInstallTimeoutError,
  createConfigLimitedFetch,
  createConnectorInstallStore,
  createConnectorInstallService,
  createFileConnectorInstallStore,
  inspectActiveConnector,
  installedReleaseRoot,
  isRegistryUnreachable,
  normalizeCoreInstallLayout,
  reconcileConnectorUninstalls,
  resolveActiveConnectorPath,
} from "../server/connector-install/index.ts";
import { installationSupplies } from "../server/connector-install/development-offer.ts";
import { createEarlyFeatureStore } from "../server/early-feature-store.ts";
import { acquireDirectoryLock } from "../server/connector-install/directory-lock.ts";
import { withConnectorLifecycleLock, withConnectorLifecycleLockSync } from "../server/connector-lifecycle-lock.ts";
import {
  createFileLocalConnectorSourceStore,
  inspectActiveLocalConnectorSource,
} from "../server/connector-install/local-source.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { createSqliteSchedulerStore } from "../server/stores/scheduler-store.ts";
import {
  connectorUninstallJournalPath,
  writeConnectorUninstallJournal,
} from "../server/connector-uninstall-journal.ts";
import { mountOwnerConnectorInstall } from "../server/routes/owner-connector-install.ts";

const digest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const configDigest = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const RE_INTERRUPTED = /interrupted/;
const RE_ONE_MIB = /1 MiB/;
const RE_STATE_COMMIT_FAILED = /state commit failed/;
const RE_ROLLBACK = /rollback/;
const RE_INSTALL_IN_PROGRESS = /Another connector installation is in progress/;
const RE_INSTALL_PAST_DEADLINE = /exceeded its deadline at .* and has not stopped/;
const RE_DERIVED_REPAIR_FAILED = /derived repair failed/;
const RE_SYMBOLIC_LINK = /symbolic-link/;
// Windows makes a junction without special rights. Other systems ignore the kind.
const FOLDER_LINK = "junction";
const RE_UPDATE_FAILED = /crashed while staging update/;
const RE_UPDATE_TARGET_MISSING = /no verified update target/;
const RE_REGISTRATION_FAILED = /manifest registration failed/;
const RE_LOCAL_EXPAND_INVALID = /query\.expand.*must match a same-stream relationships\[\] entry/;
const require = createRequire(import.meta.url);
async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("condition was not met in time");
    }
    await delay(5);
  }
}
const installerCorePath = require.resolve("@opendatalabs/data-connectors-tools/installer-core");
const { assertCatalog } = await import(
  pathToFileURL(join(dirname(installerCorePath), "catalog-schema.mjs")).href
);
// The install-route tests below never read readiness.
const unusedReadinessResolver = {
  resolve: () => assert.fail("unexpected readiness read"),
  resolveMany: () => assert.fail("unexpected readiness read"),
};

const entry: ConnectorCatalogEntry = {
  bindings: { browser: "optional" },
  config_digest: configDigest,
  connector_id: "github",
  connector_key: "github",
  digest,
  tier: "supported",
  version: "1.0.0",
};

test("adding a developer source rejects invalid query.expand before publishing local source state", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-local-profile-validation-"));
  const sourceRoot = join(dataDir, "candidate");
  try {
    const profile = JSON.parse(
      readFileSync(new URL("./fixtures/collection-profiles/github.json", import.meta.url), "utf8")
    ) as Record<string, unknown>;
    // The authoritative validator accepts the unmodified profile. This test
    // changes only the semantic contract that shallow local checks miss.
    validateConnectorManifest(profile);
    assert.ok(Array.isArray(profile.streams));
    const firstStream = profile.streams[0] as Record<string, unknown>;
    firstStream.query = { expand: [{ name: "missing_relationship" }] };
    assert.throws(() => validateConnectorManifest(profile), RE_LOCAL_EXPAND_INVALID);

    mkdirSync(join(sourceRoot, "profile"), { recursive: true });
    mkdirSync(join(sourceRoot, "dist"));
    writeFileSync(join(sourceRoot, "profile", "collection-profile.json"), JSON.stringify(profile));
    writeFileSync(join(sourceRoot, "dist", "collection-profile.mjs"), "export {};\n");
    const localSourceStore = createFileLocalConnectorSourceStore(dataDir);
    const service = createConnectorInstallService({
      dataDir,
      localSourceStore,
      registerManifest: async (manifest) => {
        validateConnectorManifest(manifest);
      },
      store: createFileConnectorInstallStore(dataDir),
    });
    const { addLocalSource } = service;
    assert.ok(addLocalSource);
    await assert.rejects(() => addLocalSource(sourceRoot), RE_LOCAL_EXPAND_INVALID);
    assert.deepEqual(await localSourceStore.list(), [], "a rejected profile must not be published as a local source");
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("pinned catalog schema accepts binding features and rejects unknown binding fields", () => {
  const catalog = {
    catalog_version: "1.0",
    generated_at: "2026-09-30T12:00:00Z",
    source_commit: "a".repeat(40),
    connectors: [
      {
        connector_key: "github",
        connector_id: "https://github.com/PDP-Connect/data-connectors/connectors/github",
        display_name: "GitHub",
        tier: "supported",
        runtime_requirements: {
          bindings: {
            browser: { required: true, features: ["page_navigation", "page_content_read"] },
            network: { required: true, features: ["host_http_request", "same_origin_page_fetch"] },
          },
        },
        setup: { modality: "static_secret" },
        latest: { version: "1.0.0", digest },
        versions: [{ version: "1.0.0", digest }],
      },
    ],
  };

  assert.equal(assertCatalog(catalog), catalog);
  // Deliberately untyped: the point is a property the schema does not declare.
  const invalidCatalog = structuredClone(catalog) as unknown as {
    connectors: Array<{ runtime_requirements: { bindings: { browser: Record<string, unknown> } } }>;
  };
  const firstConnector = invalidCatalog.connectors[0];
  assert.ok(firstConnector);
  firstConnector.runtime_requirements.bindings.browser.unrecognized = true;
  assert.throws(() => assertCatalog(invalidCatalog), /must NOT have additional properties/);
});

test("PDPP_CONNECTOR_PRELOAD_DIR selects the file-backed install store", () => {
  const previous = process.env.PDPP_CONNECTOR_PRELOAD_DIR;
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-preload-"));
  process.env.PDPP_CONNECTOR_PRELOAD_DIR = dataDir;
  try {
    assert.equal(createConnectorInstallStore().dataDir, dataDir);
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_CONNECTOR_PRELOAD_DIR;
    } else {
      process.env.PDPP_CONNECTOR_PRELOAD_DIR = previous;
    }
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("owner local-source state lives in PDPP_DATA_DIR even when PDPP_CONNECTOR_PRELOAD_DIR is set", async () => {
  const preloadDir = mkdtempSync(join(tmpdir(), "pdpp-local-source-preload-"));
  const ownerDataDir = mkdtempSync(join(tmpdir(), "pdpp-local-source-data-"));
  const sourceRoot = mkdtempSync(join(tmpdir(), "pdpp-local-source-profile-"));
  const previousPreload = process.env.PDPP_CONNECTOR_PRELOAD_DIR;
  const previousData = process.env.PDPP_DATA_DIR;
  process.env.PDPP_CONNECTOR_PRELOAD_DIR = preloadDir;
  process.env.PDPP_DATA_DIR = ownerDataDir;
  try {
    mkdirSync(join(sourceRoot, "profile"));
    mkdirSync(join(sourceRoot, "dist"));
    const profile = JSON.parse(
      readFileSync(new URL("./fixtures/collection-profiles/github.json", import.meta.url), "utf8")
    ) as Record<string, unknown>;
    profile.connector_id = "https://vendor.example/connectors/preload-split-fixture";
    profile.manifest_uri = profile.connector_id;
    profile.connector_key = "preload-split-fixture";
    profile.version = "0.1.0";
    writeFileSync(
      join(sourceRoot, "profile", "collection-profile.json"),
      JSON.stringify(profile)
    );
    writeFileSync(join(sourceRoot, "dist", "collection-profile.mjs"), "export default {};\n");

    // Production call sites pass neither dataDir nor localSourceStore.
    const service = createConnectorInstallService({ registerManifest: () => Promise.resolve() });
    const added = await service.addLocalSource?.(sourceRoot);
    assert.ok(added);
    await service.selectLocalSource?.(added.connectorKey, added.sourceId);

    // The run path (runtime/controller.ts, server/index.ts) builds its store with
    // no argument, which resolves to PDPP_DATA_DIR.
    const runSideStore = createFileLocalConnectorSourceStore();
    assert.deepEqual(
      (await runSideStore.list()).map((source) => source.sourceId),
      [added.sourceId]
    );
    const active = await inspectActiveLocalConnectorSource(runSideStore, added.connectorId);
    assert.equal(active.status, "active");
    assert.equal(existsSync(join(preloadDir, "connector-local-sources.json")), false);
  } finally {
    if (previousPreload === undefined) delete process.env.PDPP_CONNECTOR_PRELOAD_DIR;
    else process.env.PDPP_CONNECTOR_PRELOAD_DIR = previousPreload;
    if (previousData === undefined) delete process.env.PDPP_DATA_DIR;
    else process.env.PDPP_DATA_DIR = previousData;
    for (const dir of [preloadDir, ownerDataDir, sourceRoot]) rmSync(dir, { force: true, recursive: true });
  }
});

function writeFixture(root: string): void {
  mkdirSync(join(root, "profile"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(
    join(root, "profile", "collection-profile.json"),
    JSON.stringify({ connector_id: "github", version: "1.0.0" })
  );
  writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
  writeFileSync(join(root, "provenance.json"), "{}\n");
}

test("installs into an immutable digest root and resolves the active verified entrypoint", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const active = await service.install("github", digest);
    assert.equal(active.digest, digest);
    assert.equal(
      await resolveActiveConnectorPath(createFileConnectorInstallStore(dataDir), "github"),
      join(active.root, "dist", "collection-profile.mjs")
    );
    assert.equal((await service.status())[0]?.tier, "supported");
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("uninstall removes the installed artifact and active record when no source uses it", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-uninstall-"));
  closeDb();
  initDb(join(dataDir, "pdpp.sqlite"));
  const store = createFileConnectorInstallStore(dataDir);
  const service = createConnectorInstallService({
    assertUninstallAllowed: async () => {},
    catalogLoader: async () => [entry],
    dataDir,
    installArtifact: (root) => writeFixture(root),
    registerManifest: () => Promise.resolve(),
    removeActivation: () => Promise.resolve(),
    store,
  });
  try {
    const active = await service.install("github", digest);
    await service.uninstall("github");
    assert.equal(existsSync(active.root), false);
    assert.equal(await store.getActive("github"), null);
  } finally {
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

/**
 * Run `body` with the rules of Windows that Linux and macOS do not have: no `<>:"|?*` in a file name, and no flush of
 * a file that is open for reading only.
 */
async function withWindowsFileRules(root: string, body: () => Promise<void>): Promise<void> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  const { fsyncSync, mkdirSync: mkdir, openSync, renameSync: rename } = fs;
  const readOnly = new Set<number>();
  const refuse = (code: string, name: string) => Object.assign(new Error(`${code}: ${name}`), { code });
  const checkName = (path: fs.PathLike) => {
    if (/[<>:"|?*]/.test(String(path).slice(root.length))) throw refuse("EINVAL", String(path));
  };
  fs.mkdirSync = ((path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    checkName(path);
    return mkdir(path, options);
  }) as typeof fs.mkdirSync;
  fs.renameSync = (from, to) => {
    checkName(to);
    rename(from, to);
  };
  fs.openSync = (path, flags, mode) => {
    const fd = openSync(path, flags, mode);
    if (flags === "r") readOnly.add(fd);
    else readOnly.delete(fd);
    return fd;
  };
  fs.fsyncSync = (fd) => {
    if (readOnly.has(fd)) throw refuse("EPERM", "fsync");
    fsyncSync(fd);
  };
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  syncBuiltinESMExports();
  try {
    await body();
  } finally {
    Object.assign(fs, { fsyncSync, mkdirSync: mkdir, openSync, renameSync: rename });
    Object.defineProperty(process, "platform", platform);
    syncBuiltinESMExports();
  }
}

test("a connector can be installed, updated and removed under the file rules of Windows", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-windows-"));
  closeDb();
  initDb(join(dataDir, "pdpp.sqlite"));
  const store = createFileConnectorInstallStore(dataDir);
  const newer = `sha256:${"c".repeat(64)}`;
  const service = createConnectorInstallService({
    assertUninstallAllowed: async () => {},
    catalogLoader: async () => [
      { ...entry, latest: false },
      { ...entry, digest: newer, latest: true, version: "1.0.1" },
    ],
    dataDir,
    installArtifact: (root) => writeFixture(root),
    registerManifest: () => Promise.resolve(),
    removeActivation: () => Promise.resolve(),
    store,
  });
  try {
    await withWindowsFileRules(dataDir, async () => {
      const first = await service.install("github", digest);
      assert.equal(first.root, join(dataDir, "connectors", "github", digest.replace(":", "-")));
      assert.equal((await service.install("github", digest)).root, first.root, "the same release is found again");
      assert.equal((await service.update("github")).digest, newer);
      assert.ok(await resolveActiveConnectorPath(store, "github"));
      await service.uninstall("github");
      assert.equal(existsSync(join(dataDir, "connectors", "github")), false);
      assert.equal(await store.getActive("github"), null);
    });
  } finally {
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("only Windows changes the name of an installed release's folder", () => {
  const folder = resolve("data", "connectors", "github");
  for (const platform of ["darwin", "linux"] as const) {
    assert.equal(installedReleaseRoot(resolve("data"), "github", digest, platform), join(folder, digest));
  }
  assert.equal(
    installedReleaseRoot(resolve("data"), "github", digest, "win32"),
    join(folder, digest.replace(":", "-"))
  );
});

test("uninstall refuses sources including revoked connections", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-uninstall-in-use-"));
  closeDb();
  initDb(join(dataDir, "pdpp.sqlite"));
  const store = createFileConnectorInstallStore(dataDir);
  const service = createConnectorInstallService({
    assertUninstallAllowed: async () => {
      const error = new Error("Cannot uninstall github: 2 sources still use this connector.") as Error & {
        code: string;
      };
      error.code = "connector_in_use";
      throw error;
    },
    catalogLoader: async () => [entry],
    dataDir,
    installArtifact: (root) => writeFixture(root),
    registerManifest: () => Promise.resolve(),
    removeActivation: () => Promise.resolve(),
    store,
  });
  try {
    const active = await service.install("github", digest);
    await assert.rejects(service.uninstall("github"), /2 sources still use this connector/);
    assert.equal((await store.getActive("github"))?.digest, digest);
    assert.equal(existsSync(active.root), true);
  } finally {
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("failed uninstall activation removal restores the installed artifact and record", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-uninstall-fail-"));
  closeDb();
  initDb(join(dataDir, "pdpp.sqlite"));
  const store = createFileConnectorInstallStore(dataDir);
  const service = createConnectorInstallService({
    assertUninstallAllowed: async () => {},
    catalogLoader: async () => [entry],
    dataDir,
    installArtifact: (root) => writeFixture(root),
    registerManifest: () => Promise.resolve(),
    removeActivation: async () => {
      throw new Error("activation removal failed");
    },
    store,
  });
  try {
    const active = await service.install("github", digest);
    await assert.rejects(service.uninstall("github"), /activation removal failed/);
    assert.equal((await store.getActive("github"))?.digest, digest);
    assert.equal(existsSync(join(active.root, "dist", "collection-profile.mjs")), true);
  } finally {
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a rollback error is explicit and the original entrypoint remains runnable", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-uninstall-rollback-error-"));
  closeDb();
  initDb(join(dataDir, "pdpp.sqlite"));
  const backingStore = createFileConnectorInstallStore(dataDir);
  let activationWrites = 0;
  const store = {
    ...backingStore,
    activate: async (record: Parameters<typeof backingStore.activate>[0]) => {
      await backingStore.activate(record);
      activationWrites += 1;
      if (activationWrites === 2) throw new Error("restore confirmation failed");
    },
  };
  const service = createConnectorInstallService({
    assertUninstallAllowed: async () => {},
    catalogLoader: async () => [entry],
    dataDir,
    installArtifact: (root) => writeFixture(root),
    registerManifest: () => Promise.resolve(),
    removeActivation: async () => {
      throw new Error("activation removal failed");
    },
    store,
  });
  try {
    const active = await service.install("github", digest);
    await assert.rejects(service.uninstall("github"), /rollback failed/);
    assert.equal(await resolveActiveConnectorPath(backingStore, "github"), join(active.root, active.entrypointPath));
  } finally {
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("an atomic uninstall failure leaves the prior active pointer and entrypoint intact", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-uninstall-atomic-failure-"));
  closeDb();
  initDb(join(dataDir, "pdpp.sqlite"));
  const backingStore = createFileConnectorInstallStore(dataDir);
  const store = {
    ...backingStore,
    activate: (record: Parameters<typeof backingStore.activate>[0]) => backingStore.activate(record),
    deactivateAndRemoveActivation: async () => {
      throw new Error("activation transaction failed");
    },
  };
  const service = createConnectorInstallService({
    assertUninstallAllowed: async () => {},
    catalogLoader: async () => [entry],
    dataDir,
    installArtifact: (root) => writeFixture(root),
    registerManifest: () => Promise.resolve(),
    removeActivation: async () => assert.fail("atomic store owns pointer removal"),
    store,
  });
  try {
    const active = await service.install("github", digest);
    await assert.rejects(service.uninstall("github"), /activation transaction failed/);
    assert.equal((await backingStore.getActive("github"))?.entrypointPath, active.entrypointPath);
    assert.equal(await resolveActiveConnectorPath(backingStore, "github"), join(active.root, active.entrypointPath));
    assert.equal(existsSync(join(active.root, "dist", "collection-profile.mjs")), true);
  } finally {
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("SQLite: install and activation deletes roll back together when the second delete fails", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-delete-atomicity-"));
  const previousPreloadDir = process.env.PDPP_CONNECTOR_PRELOAD_DIR;
  delete process.env.PDPP_CONNECTOR_PRELOAD_DIR;
  closeDb();
  initDb(join(dataDir, "pdpp.sqlite"));
  try {
    const now = new Date().toISOString();
    getDb()
      .prepare("INSERT INTO connector_installs(connector_id, record_json, updated_at) VALUES (?, ?, ?)")
      .run("github", "{}", now);
    getDb()
      .prepare(
        `INSERT INTO connector_activations(
          connector_id,state,record_json,canonical_manifest_json,manifest_revision,
          activation_id,attempt_id,updated_at
        ) VALUES (?, 'active', '{}', '{}', '1', 'activation', 'attempt', ?)`
      )
      .run("github", now);
    getDb().exec(`
      CREATE TRIGGER fail_connector_activation_delete
      BEFORE DELETE ON connector_activations
      BEGIN
        SELECT RAISE(ABORT, 'injected activation delete failure');
      END
    `);

    const store = createConnectorInstallStore();
    assert.ok(store.deactivateAndRemoveActivation);
    await assert.rejects(store.deactivateAndRemoveActivation("github"), /injected activation delete failure/);
    assert.ok(getDb().prepare("SELECT 1 FROM connector_installs WHERE connector_id=?").get("github"));
    assert.ok(getDb().prepare("SELECT 1 FROM connector_activations WHERE connector_id=?").get("github"));
  } finally {
    closeDb();
    if (previousPreloadDir === undefined) delete process.env.PDPP_CONNECTOR_PRELOAD_DIR;
    else process.env.PDPP_CONNECTOR_PRELOAD_DIR = previousPreloadDir;
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("startup recovery restores the original entrypoint at each root-move crash point", async () => {
  for (const { name, moveCount } of [
    { moveCount: 0, name: "before moves" },
    { moveCount: 1, name: "during moves" },
    { moveCount: Number.POSITIVE_INFINITY, name: "after moves" },
  ]) {
    const dataDir = mkdtempSync(join(tmpdir(), `pdpp-connector-uninstall-restart-${name.replace(/ /g, "-")}-`));
    closeDb();
    initDb(join(dataDir, "pdpp.sqlite"));
    const store = createFileConnectorInstallStore(dataDir);
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => writeFixture(root),
      registerManifest: () => Promise.resolve(),
      store,
    });
    try {
      const active = await service.install("github", digest);
      const connectorDir = join(dataDir, "connectors", "github");
      const moves = readdirSync(connectorDir, { withFileTypes: true }).map((item, index) => ({
        moved: join(connectorDir, `.uninstall-restart-${index}`),
        original: join(connectorDir, item.name),
      }));
      writeConnectorUninstallJournal(dataDir, { connectorId: "github", priorActiveRecord: active, rootMoves: moves });
      for (const move of moves.slice(0, moveCount)) renameSync(move.original, move.moved);

      await reconcileConnectorUninstalls(dataDir, store, async () => {});

      assert.equal(await resolveActiveConnectorPath(store, "github"), join(active.root, active.entrypointPath), name);
      assert.equal(existsSync(join(active.root, active.entrypointPath)), true, name);
    } finally {
      closeDb();
      rmSync(dataDir, { force: true, recursive: true });
    }
  }
});

test("startup uninstall recovery retries activation cleanup after its first failure", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-uninstall-retry-gap-"));
  closeDb();
  initDb(join(dataDir, "pdpp.sqlite"));
  const store = createFileConnectorInstallStore(dataDir);
  let cleanupCalls = 0;
  let activationStillPresent = true;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => writeFixture(root),
      registerManifest: () => Promise.resolve(),
      store,
    });
    const active = await service.install("github", digest);
    const moved = join(dataDir, "connectors", "github", ".uninstall-retry");
    writeConnectorUninstallJournal(dataDir, {
      connectorId: "github",
      priorActiveRecord: active,
      rootMoves: [{ original: active.root, moved }],
    });
    renameSync(active.root, moved);
    await store.deactivate("github");
    const removeActivation = async () => {
      cleanupCalls += 1;
      if (cleanupCalls === 1) throw new Error("temporary activation cleanup failure");
      activationStillPresent = false;
    };

    await assert.rejects(
      reconcileConnectorUninstalls(dataDir, store, removeActivation),
      /temporary activation cleanup failure/
    );
    await reconcileConnectorUninstalls(dataDir, store, removeActivation);

    assert.equal(cleanupCalls, 2, "the incomplete cleanup must be discovered again");
    assert.equal(activationStillPresent, false);
    assert.equal(existsSync(moved), false);
    assert.equal(existsSync(active.root), false);
    assert.equal(existsSync(connectorUninstallJournalPath(dataDir, "github")), false);
  } finally {
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a second store handle cannot create a source while uninstall owns the database fence", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-uninstall-fence-"));
  const previousDataDir = process.env.PDPP_DATA_DIR;
  const previousPreloadDir = process.env.PDPP_CONNECTOR_PRELOAD_DIR;
  process.env.PDPP_DATA_DIR = dataDir;
  delete process.env.PDPP_CONNECTOR_PRELOAD_DIR;
  initDb(join(dataDir, "pdpp.sqlite"));
  getDb()
    .prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)")
    .run("github", JSON.stringify({ connector_id: "github" }), new Date().toISOString());
  const instanceStore = createSqliteConnectorInstanceStore();
  const competingInstanceStore = createSqliteConnectorInstanceStore();
  let releaseCheck!: () => void;
  let checkStarted!: () => void;
  const started = new Promise<void>((resolve) => (checkStarted = resolve));
  const holdCheck = new Promise<void>((resolve) => (releaseCheck = resolve));
  let setupCompleted = false;
  const service = createConnectorInstallService({
    assertUninstallAllowed: async () => {
      checkStarted();
      await holdCheck;
    },
    catalogLoader: async () => [entry],
    dataDir,
    installArtifact: (root) => writeFixture(root),
    registerManifest: () => Promise.resolve(),
    removeActivation: async () => {
      return;
    },
    store: createFileConnectorInstallStore(dataDir),
  });
  try {
    await service.install("github", digest);
    const uninstalling = service.uninstall("github");
    await started;
    const now = new Date().toISOString();
    const settingUp = competingInstanceStore
      .upsertForEnrollment({
        connectorId: "github",
        connectorInstanceId: "source-1",
        createdAt: now,
        ownerSubjectId: "owner-1",
        sourceBinding: { account_hint: "owner" },
        sourceBindingKey: "owner",
        sourceKind: "account",
        updatedAt: now,
      })
      .then((created) => {
        setupCompleted = true;
        return created;
      });
    const setupRejected = assert.rejects(settingUp, /Connector lifecycle operation is busy|Connector is not installed/);
    const schedulerStore = createSqliteSchedulerStore();
    for (const trigger of ["scheduled", "recovery"] as const) {
      assert.throws(
        () =>
          schedulerStore.upsertActiveRun({
            connector_id: "github",
            connector_instance_id: `source-${trigger}`,
            run_generation: 1,
            run_id: `run-${trigger}`,
            scenario_id: "scenario-1",
            started_at: now,
            trace_id: `trace-${trigger}`,
          }),
        /Connector lifecycle operation is busy/
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(setupCompleted, false);
    assert.equal(await instanceStore.get("source-1"), null);
    releaseCheck();
    await uninstalling;
    await setupRejected;
    assert.equal(await instanceStore.get("source-1"), null);
  } finally {
    releaseCheck();
    closeDb();
    if (previousDataDir === undefined) delete process.env.PDPP_DATA_DIR;
    else process.env.PDPP_DATA_DIR = previousDataDir;
    if (previousPreloadDir === undefined) delete process.env.PDPP_CONNECTOR_PRELOAD_DIR;
    else process.env.PDPP_CONNECTOR_PRELOAD_DIR = previousPreloadDir;
    rmSync(dataDir, { force: true, recursive: true });
  }
});

const DUPLICATE_BINDING_PROFILES = {
  escaped:
    '{"connector_id":"github","version":"1.0.0","runtime_requirements":{"bindings":{"network":{"required":true},"n\\u0065twork":{"required":false}}}}',
  nested:
    '{"connector_id":"github","version":"1.0.0","runtime_requirements":{"bindings":{"network":{"required":true,"required":false}}}}',
  plain:
    '{"connector_id":"github","version":"1.0.0","runtime_requirements":{"bindings":{"network":{"required":true},"network":{"required":false}}}}',
} as const;
const RE_PROFILE_REPEATS_KEY = /Connector profile repeats an object key\./;

for (const [name, profileText] of Object.entries(DUPLICATE_BINDING_PROFILES)) {
  test(`an installed profile with a repeated object key (${name}) is refused, as the HTTP and local paths refuse it`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
    try {
      const store = createFileConnectorInstallStore(dataDir);
      const registered: unknown[] = [];
      const service = createConnectorInstallService({
        catalogLoader: async () => [entry],
        dataDir,
        installArtifact: (root) => {
          writeFixture(root);
          writeFileSync(join(root, "profile", "collection-profile.json"), profileText);
        },
        registerManifest: (manifest) => {
          registered.push(manifest);
          return Promise.resolve();
        },
        store,
      });
      await assert.rejects(service.install("github", digest), RE_PROFILE_REPEATS_KEY);
      assert.equal(await store.getActive("github"), null, "nothing became active");
      assert.deepEqual(registered, [], "nothing was registered, so no last-wins value reached the registry");
      assert.equal(existsSync(join(dataDir, "connectors", "github", digest)), false, "the published root is removed");
    } finally {
      rmSync(dataDir, { force: true, recursive: true });
    }
  });
}

test("an active record whose profile bytes repeat an object key is not runnable", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const store = createFileConnectorInstallStore(dataDir);
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store,
    });
    const active = await service.install("github", digest);
    // Re-record the altered profile under its own hash, so only the repeated key is wrong.
    const profile = join(active.root, "profile", "collection-profile.json");
    writeFileSync(profile, DUPLICATE_BINDING_PROFILES.plain);
    const manifestSha256 = `sha256:${createHash("sha256").update(readFileSync(profile)).digest("hex")}`;
    await store.activate({ ...active, manifestSha256 });

    const inspected = await inspectActiveConnector(store, "github");
    assert.equal(inspected.status, "invalid");
    assert.match(inspected.status === "invalid" ? inspected.reason : "", RE_PROFILE_REPEATS_KEY);
    assert.equal(await resolveActiveConnectorPath(store, "github"), null);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a corrupted active entrypoint fails closed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const active = await service.install("github", digest);
    writeFileSync(join(active.root, "dist", "collection-profile.mjs"), "tampered\n");
    assert.equal(await resolveActiveConnectorPath(createFileConnectorInstallStore(dataDir), "github"), null);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("status skips a stale active record with missing bytes and reinstall repairs it", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const active = await service.install("github", digest);
    rmSync(active.root, { force: true, recursive: true });

    assert.deepEqual(await service.status(), []);
    assert.equal(await resolveActiveConnectorPath(createFileConnectorInstallStore(dataDir), "github"), null);

    const repaired = await service.install("github", digest);
    assert.equal(repaired.digest, digest);
    assert.equal((await service.status())[0]?.digest, digest);
    assert.equal(existsSync(join(repaired.root, "dist", "collection-profile.mjs")), true);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("status skips a corrupt expected root and reinstall replaces it safely", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const active = await service.install("github", digest);
    writeFileSync(join(active.root, "dist", "collection-profile.mjs"), "tampered\n");

    assert.deepEqual(await service.status(), []);

    const repaired = await service.install("github", digest);
    assert.equal((await service.status())[0]?.digest, digest);
    assert.equal(readFileSync(join(repaired.root, "dist", "collection-profile.mjs"), "utf8"), "export {};\n");
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("reinstall refuses to replace a symlinked active digest root", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "pdpp-connector-outside-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const active = await service.install("github", digest);
    rmSync(active.root, { force: true, recursive: true });
    symlinkSync(outsideDir, active.root, FOLDER_LINK);

    assert.deepEqual(await service.status(), []);
    await assert.rejects(() => service.install("github", digest), /already exists without a matching active record/);
    assert.deepEqual(readdirSync(outsideDir), []);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
    rmSync(outsideDir, { force: true, recursive: true });
  }
});

test("an active root outside the configured data directory is invalid", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "pdpp-connector-outside-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const active = await service.install("github", digest);
    const statePath = join(dataDir, "connector-install-state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, Record<string, unknown>>;
    const { github } = state;
    assert.ok(github);
    github.root = join(outsideDir, "connectors", "github", digest);
    writeFileSync(statePath, JSON.stringify(state));
    assert.equal((await inspectActiveConnector(createFileConnectorInstallStore(dataDir), "github")).status, "invalid");
    assert.equal(await resolveActiveConnectorPath(createFileConnectorInstallStore(dataDir), "github"), null);
    assert.equal(active.connectorId, "github");
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
    rmSync(outsideDir, { force: true, recursive: true });
  }
});

test("a symlinked active path component fails closed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "pdpp-connector-outside-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const active = await service.install("github", digest);
    mkdirSync(join(outsideDir, "dist"), { recursive: true });
    writeFileSync(join(outsideDir, "dist", "collection-profile.mjs"), "export {};\n");
    rmSync(join(active.root, "dist"), { force: true, recursive: true });
    symlinkSync(join(outsideDir, "dist"), join(active.root, "dist"), FOLDER_LINK);
    assert.equal((await inspectActiveConnector(createFileConnectorInstallStore(dataDir), "github")).status, "invalid");
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
    rmSync(outsideDir, { force: true, recursive: true });
  }
});

test("a symlinked connectors parent is refused before publication", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "pdpp-connector-outside-"));
  try {
    symlinkSync(outsideDir, join(dataDir, "connectors"), FOLDER_LINK);
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await assert.rejects(() => service.install("github", digest), RE_SYMBOLIC_LINK);
    assert.deepEqual(await service.status(), []);
    assert.deepEqual(readdirSync(outsideDir), []);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
    rmSync(outsideDir, { force: true, recursive: true });
  }
});

test("uninstall refuses a connector folder that is reached through a link and keeps what is behind it", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-uninstall-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "pdpp-connector-outside-"));
  try {
    const service = createConnectorInstallService({
      assertUninstallAllowed: async () => {},
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      removeActivation: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.install("github", digest);
    const connectorsDir = join(dataDir, "connectors");
    renameSync(connectorsDir, join(outsideDir, "connectors"));
    symlinkSync(join(outsideDir, "connectors"), connectorsDir, FOLDER_LINK);
    const kept = readdirSync(join(outsideDir, "connectors", "github"));
    assert.equal(kept.length, 1);

    await assert.rejects(() => service.uninstall("github"), RE_SYMBOLIC_LINK);
    assert.deepEqual(readdirSync(join(outsideDir, "connectors", "github")), kept);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
    rmSync(outsideDir, { force: true, recursive: true });
  }
});

for (const [linked, below] of [
  ["a folder above the data folder", ["data"]],
  ["the data folder itself", []],
] as const) {
  test(`a source can be added and removed when ${linked} is a link`, async () => {
    const realDir = mkdtempSync(join(tmpdir(), "pdpp-connector-profile-"));
    const linkDir = mkdtempSync(join(tmpdir(), "pdpp-connector-link-"));
    try {
      symlinkSync(realDir, join(linkDir, "profile"), FOLDER_LINK);
      const dataDir = join(linkDir, "profile", ...below);
      mkdirSync(dataDir, { recursive: true });
      const service = createConnectorInstallService({
        assertUninstallAllowed: async () => {},
        catalogLoader: async () => [entry],
        dataDir,
        installArtifact: (root) => {
          writeFixture(root);
        },
        registerManifest: () => Promise.resolve(),
        removeActivation: () => Promise.resolve(),
        store: createFileConnectorInstallStore(dataDir),
      });
      await service.install("github", digest);
      assert.equal((await service.status()).length, 1);
      assert.equal((await inspectActiveConnector(createFileConnectorInstallStore(dataDir), "github")).status, "active");
      await service.uninstall("github");
      assert.deepEqual(await service.status(), []);
    } finally {
      rmSync(linkDir, { force: true, recursive: true });
      rmSync(realDir, { force: true, recursive: true });
    }
  });
}

test("a failed stage leaves no active root or state", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: () => {
        throw new Error("interrupted");
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await assert.rejects(() => service.install("github", digest), RE_INTERRUPTED);
    assert.deepEqual(await service.status(), []);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("an oversized materialized profile cannot be activated", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
        writeFileSync(join(root, "profile", "collection-profile.json"), "x".repeat(1024 * 1024 + 1));
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await assert.rejects(() => service.install("github", digest), RE_ONE_MIB);
    assert.deepEqual(await service.status(), []);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a failed active-state commit removes the newly published root", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const baseStore = createFileConnectorInstallStore(dataDir);
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: {
        ...baseStore,
        activate: () => {
          throw new Error("state commit failed");
        },
      },
    });
    await assert.rejects(() => service.install("github", digest), RE_STATE_COMMIT_FAILED);
    assert.equal(existsSync(join(dataDir, "connectors", "github", digest)), false);
    assert.deepEqual(await baseStore.listActive(), []);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a pre-existing digest root without active state is discarded before reinstall", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    mkdirSync(join(dataDir, "connectors", "github", digest), { recursive: true });
    let called = false;
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: (root) => {
        called = true;
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.install("github", digest);
    assert.equal(called, true);
    assert.equal((await service.status())[0]?.digest, digest);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("catalog high-water persists generated_at across service restarts", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const store = createFileConnectorInstallStore(dataDir);
  try {
    const first = createConnectorInstallService({
      catalogLoader: async () => ({ entries: [entry], generatedAt: "2026-09-16T12:00:00Z" }),
      dataDir,
      registerManifest: () => Promise.resolve(),
      store,
    });
    await first.catalog();
    assert.equal(await store.getCatalogHighWater(), "2026-09-16T12:00:00Z");
    const older = createConnectorInstallService({
      catalogLoader: async () => ({ entries: [entry], generatedAt: "2026-09-16T11:00:00Z" }),
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await assert.rejects(() => older.catalog(), RE_ROLLBACK);
    const equal = createConnectorInstallService({
      catalogLoader: async () => ({ entries: [entry], generatedAt: "2026-09-16T12:00:00Z" }),
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    assert.equal((await equal.catalog())[0]?.digest, digest);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("update refuses a catalog without an explicit latest target", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await assert.rejects(() => service.update("github"), RE_UPDATE_TARGET_MISSING);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("concurrent installs are serialized by the process-safe lock", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let enteredResolve: (() => void) | undefined;
  let releaseStage: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const stageReleased = new Promise<void>((resolve) => {
    releaseStage = resolve;
  });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry],
      dataDir,
      installArtifact: async (root) => {
        enteredResolve?.();
        await stageReleased;
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const first = service.install("github", digest);
    await entered;
    await assert.rejects(() => service.install("github", digest), RE_INSTALL_IN_PROGRESS);
    releaseStage?.();
    await first;
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("catalog remains readable while an install holds the install lock", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let enteredResolve: (() => void) | undefined;
  let releaseStage: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const stageReleased = new Promise<void>((resolve) => {
    releaseStage = resolve;
  });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => ({ entries: [entry], generatedAt: "2026-09-24T00:00:00.000Z" }),
      dataDir,
      installArtifact: async (root) => {
        enteredResolve?.();
        await stageReleased;
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const installing = service.install("github", digest);
    await entered;

    assert.equal((await service.catalog())[0]?.digest, digest);

    releaseStage?.();
    await installing;
  } finally {
    releaseStage?.();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("concurrent catalog reads share one in-flight refresh", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let enteredResolve: (() => void) | undefined;
  let releaseRefresh: (() => void) | undefined;
  let loadCount = 0;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const refreshReleased = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loadCount += 1;
        enteredResolve?.();
        await refreshReleased;
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const first = service.catalog();
    await entered;
    const second = service.catalog();

    releaseRefresh?.();
    const [firstEntries, secondEntries] = await Promise.all([first, second]);

    assert.equal(loadCount, 1);
    assert.deepEqual(secondEntries, firstEntries);
    assert.equal(firstEntries[0]?.digest, digest);
  } finally {
    releaseRefresh?.();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

// The service default. Tests move the mocked clock past it instead of overriding it.
const DEFAULT_CATALOG_TTL_MS = 5 * 60 * 1000;

test("catalog reads share one fetch and keep the verified copy until the TTL passes", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let loadCount = 0;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loadCount += 1;
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const concurrent = await Promise.all(Array.from({ length: 5 }, () => service.catalog()));
    assert.equal(loadCount, 1);
    assert.deepEqual(concurrent, [[entry], [entry], [entry], [entry], [entry]]);

    assert.deepEqual(await service.catalog(), [entry]);
    assert.equal(loadCount, 1);

    t.mock.timers.tick(DEFAULT_CATALOG_TTL_MS);
    assert.deepEqual(await service.catalog(), [entry]);
    assert.equal(loadCount, 2);
  } finally {
    t.mock.timers.reset();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a failed catalog refresh keeps serving the last verified copy", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let loadCount = 0;
  let unreachable = false;
  const consoleError = t.mock.method(console, "error", () => undefined);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loadCount += 1;
        if (unreachable) {
          throw new TypeError("fetch failed");
        }
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    assert.deepEqual(await service.catalog(), [entry]);

    unreachable = true;
    t.mock.timers.tick(DEFAULT_CATALOG_TTL_MS);
    assert.deepEqual(await service.catalog(), [entry]);
    assert.deepEqual(await service.catalog(), [entry]);
    // One failed fetch per quiet period, not one per render.
    assert.equal(loadCount, 2);
    assert.equal(consoleError.mock.callCount(), 1);
    assert.match(String(consoleError.mock.calls[0]?.arguments[0]), /catalog refresh failed; serving the last verified copy/);
  } finally {
    t.mock.timers.reset();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("concurrent readers of one failed refresh log once and keep the verified copy", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let loadCount = 0;
  let unreachable = false;
  let releaseFailure: (() => void) | undefined;
  const failureReleased = new Promise<void>((resolve) => {
    releaseFailure = resolve;
  });
  const consoleError = t.mock.method(console, "error", () => undefined);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loadCount += 1;
        if (!unreachable) {
          return [entry];
        }
        await failureReleased;
        throw new TypeError("fetch failed");
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    assert.deepEqual(await service.catalog(), [entry]);

    unreachable = true;
    t.mock.timers.tick(DEFAULT_CATALOG_TTL_MS);
    const readers = Array.from({ length: 5 }, () => service.catalog());
    const updateRejected = assert.rejects(service.update("github"), { message: "fetch failed" });
    releaseFailure?.();

    assert.deepEqual(await Promise.all(readers), [[entry], [entry], [entry], [entry], [entry]]);
    await updateRejected;
    assert.equal(loadCount, 3);
    assert.equal(consoleError.mock.callCount(), 1);
    assert.deepEqual(await service.catalog(), [entry]);
    assert.equal(loadCount, 3);
  } finally {
    t.mock.timers.reset();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("an unreachable catalog refresh keeps serving the verified copy", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let unreachable = false;
  t.mock.method(console, "error", () => undefined);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        if (unreachable) throw new TypeError("fetch failed");
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    assert.deepEqual(await service.catalog(), [entry]);
    unreachable = true;
    t.mock.timers.tick(DEFAULT_CATALOG_TTL_MS);
    assert.deepEqual(await service.catalog(), [entry]);
    assert.deepEqual(await service.catalog(), [entry]);
  } finally {
    t.mock.timers.reset();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a verification failure after the cache window rejects instead of serving the verified copy", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let tampered = false;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => (tampered ? [{ ...entry, connector_key: "impostor" }] : [entry]),
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.catalogView?.();
    tampered = true;
    t.mock.timers.tick(DEFAULT_CATALOG_TTL_MS);
    await assert.rejects(() => service.catalogView!(), /Catalog connector identity is invalid/);
    await assert.rejects(() => service.catalog(), /Catalog connector identity is invalid/);
  } finally {
    t.mock.timers.reset();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a view read inside the cache window preserves metadata without loading again", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let loads = 0;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loads += 1;
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const first = await service.catalogView?.();
    assert.equal(first?.fresh, true);
    assert.deepEqual(await service.catalogView?.(), first);
    assert.equal(loads, 1);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a verification failure during update drops the memory copy inside the cache window", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let tampered = false;
  let loads = 0;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loads += 1;
        return tampered ? [{ ...entry, connector_key: "impostor" }] : [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.catalogView?.();
    tampered = true;
    await assert.rejects(() => service.update("github"), /Catalog connector identity is invalid/);
    await assert.rejects(() => service.catalogView!(), /Catalog connector identity is invalid/);
    assert.equal(loads, 3);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a reach failure during update keeps the memory copy inside the cache window", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let online = true;
  let loads = 0;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loads += 1;
        if (!online) throw new TypeError("fetch failed");
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const first = await service.catalogView?.();
    online = false;
    await assert.rejects(() => service.update("github"), isRegistryUnreachable);
    assert.deepEqual(await service.catalogView?.(), first);
    assert.equal(loads, 2);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("install, update and manifest resolution refresh even during the read quiet period", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let online = true;
  let loads = 0;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loads += 1;
        if (!online) throw new TypeError("fetch failed");
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.catalogView?.();
    online = false;
    await assert.rejects(() => service.update("github"), isRegistryUnreachable);
    online = true;
    await assert.rejects(() => service.install("github", `sha256:${"f".repeat(64)}`), /not present/);
    await assert.rejects(() => service.update("github"), /no verified update target/);
    assert.equal(await service.resolveManifestFromCatalog?.("github"), null);
    assert.equal(loads, 5);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a catalog that fails verification is rejected and not cached", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let tampered = true;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => (tampered ? [{ ...entry, connector_key: "impostor" }] : [entry]),
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await assert.rejects(() => service.catalog(), { message: "Catalog connector identity is invalid." });

    tampered = false;
    assert.deepEqual(await service.catalog(), [entry]);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("install resolves its digest from a fresh catalog, not the cached copy", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const published = {
    ...entry,
    config_digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    digest: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    latest: true,
    version: "2.0.0",
  };
  let current = entry;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [current],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    assert.deepEqual(await service.catalog(), [entry]);

    current = published;
    const installed = await service.install("github", published.digest);
    assert.equal(installed.digest, published.digest);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("the default catalog TTL holds until the full window passes", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  let loadCount = 0;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loadCount += 1;
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.catalog();
    t.mock.timers.tick(DEFAULT_CATALOG_TTL_MS - 1);
    await service.catalog();
    assert.equal(loadCount, 1);
    t.mock.timers.tick(1);
    await service.catalog();
    assert.equal(loadCount, 2);
  } finally {
    t.mock.timers.reset();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a positive PDPP_CONNECTOR_CATALOG_TTL_MS replaces the default window", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const previous = process.env.PDPP_CONNECTOR_CATALOG_TTL_MS;
  let loadCount = 0;
  process.env.PDPP_CONNECTOR_CATALOG_TTL_MS = "1000";
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loadCount += 1;
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.catalog();
    t.mock.timers.tick(1000);
    await service.catalog();
    assert.equal(loadCount, 2);
  } finally {
    t.mock.timers.reset();
    if (previous === undefined) {
      delete process.env.PDPP_CONNECTOR_CATALOG_TTL_MS;
    } else {
      process.env.PDPP_CONNECTOR_CATALOG_TTL_MS = previous;
    }
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("an unusable PDPP_CONNECTOR_CATALOG_TTL_MS falls back to the default window", async (t) => {
  const previous = process.env.PDPP_CONNECTOR_CATALOG_TTL_MS;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    for (const unusable of ["0", "-5", "abc", "Infinity", ""]) {
      const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
      let loadCount = 0;
      process.env.PDPP_CONNECTOR_CATALOG_TTL_MS = unusable;
      try {
        const service = createConnectorInstallService({
          catalogLoader: async () => {
            loadCount += 1;
            return [entry];
          },
          dataDir,
          registerManifest: () => Promise.resolve(),
          store: createFileConnectorInstallStore(dataDir),
        });
        await service.catalog();
        t.mock.timers.tick(DEFAULT_CATALOG_TTL_MS - 1);
        await service.catalog();
        assert.equal(loadCount, 1, `TTL ${JSON.stringify(unusable)} must keep the default window`);
        t.mock.timers.tick(1);
        await service.catalog();
        assert.equal(loadCount, 2, `TTL ${JSON.stringify(unusable)} must still expire at the default window`);
      } finally {
        rmSync(dataDir, { force: true, recursive: true });
      }
    }
  } finally {
    t.mock.timers.reset();
    if (previous === undefined) {
      delete process.env.PDPP_CONNECTOR_CATALOG_TTL_MS;
    } else {
      process.env.PDPP_CONNECTOR_CATALOG_TTL_MS = previous;
    }
  }
});

test("install takes only the entry that names both the connector and the digest", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const otherDigest = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const other = { ...entry, connector_id: "gitlab", connector_key: "gitlab", digest: otherDigest };
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [entry, other],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    // Right connector, a digest only another connector publishes.
    await assert.rejects(service.install("github", otherDigest), {
      message: "Connector digest is not present in the verified catalog.",
    });
    // Right digest, a connector that does not publish it.
    await assert.rejects(service.install("gitlab", digest), {
      message: "Connector digest is not present in the verified catalog.",
    });
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("update and manifest resolution ignore other connectors' latest entries", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const otherDigest = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [
        { ...entry, latest: false },
        { ...entry, connector_id: "gitlab", connector_key: "gitlab", digest: otherDigest, latest: true },
      ],
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await assert.rejects(service.update("github"), { message: "Connector has no verified update target." });
    assert.equal(await service.resolveManifestFromCatalog?.("github"), null);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("PDPP_CONNECTOR_CATALOG_TTL_MS sets the default catalog TTL", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const previous = process.env.PDPP_CONNECTOR_CATALOG_TTL_MS;
  let loadCount = 0;
  process.env.PDPP_CONNECTOR_CATALOG_TTL_MS = "60000";
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => {
        loadCount += 1;
        return [entry];
      },
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.catalog();
    await service.catalog();
    assert.equal(loadCount, 1);
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_CONNECTOR_CATALOG_TTL_MS;
    } else {
      process.env.PDPP_CONNECTOR_CATALOG_TTL_MS = previous;
    }
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("the RI transport bounds signed config and profile blobs", async () => {
  const profileDigest = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
  let oversized = false;
  const limited = createConfigLimitedFetch((input) => {
    const url = String(input);
    if (url.includes("/manifests/")) {
      return Response.json({
        config: { digest: configDigest },
        layers: [{ digest: profileDigest, mediaType: "application/vnd.pdpp.connector.profile.v1+json" }],
      });
    }
    oversized = true;
    return new Response("x".repeat(1024 * 1024 + 1), {
      headers: { "content-length": String(1024 * 1024 + 1) },
    });
  });
  const manifest = await limited.fetchImpl(`https://ghcr.io/v2/pdp-connect/connector/github/manifests/${digest}`);
  assert.equal(manifest.ok, true);
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get("content-type"), "application/json");
  await manifest.arrayBuffer();
  await assert.rejects(
    () => limited.fetchImpl(`https://ghcr.io/v2/pdp-connect/connector/github/blobs/${configDigest}`),
    RE_ONE_MIB
  );
  assert.equal(oversized, true);
});

test("normalizes the pinned core collection-profiles layout before verification", () => {
  const root = mkdtempSync(join(tmpdir(), "pdpp-connector-install-layout-"));
  const verifiedSourceDeclaration = Buffer.from('{"source":"verified"}\n');
  try {
    writeFixture(join(root, "collection-profiles", "github"));
    mkdirSync(join(root, "collection-profiles", "github", "licenses"), { recursive: true });
    mkdirSync(join(root, "collection-profiles", "github", "assets"), { recursive: true });
    writeFileSync(join(root, "collection-profiles", "github", "source-declaration.json"), verifiedSourceDeclaration);
    writeFileSync(join(root, "collection-profiles", "github", "licenses", "NOTICE"), "notice");
    writeFileSync(join(root, "collection-profiles", "github", "assets", "icon.svg"), "<svg />");
    normalizeCoreInstallLayout(root, "github", verifiedSourceDeclaration);
    assert.equal(existsSync(join(root, "profile", "collection-profile.json")), true);
    assert.equal(existsSync(join(root, "dist", "collection-profile.mjs")), true);
    assert.deepEqual(readFileSync(join(root, "source-declaration.json")), verifiedSourceDeclaration);
    assert.equal(existsSync(join(root, "licenses", "NOTICE")), true);
    assert.equal(existsSync(join(root, "assets", "icon.svg")), true);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("normalization rejects a staged tree without the verified source declaration", () => {
  const root = mkdtempSync(join(tmpdir(), "pdpp-connector-install-layout-missing-declaration-"));
  try {
    writeFixture(join(root, "collection-profiles", "github"));
    assert.throws(
      () => normalizeCoreInstallLayout(root, "github", Buffer.from('{"source":"verified"}\n')),
      /incomplete collection-profile layout/
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("normalization rejects source declaration bytes different from installer-core verification", () => {
  const root = mkdtempSync(join(tmpdir(), "pdpp-connector-install-layout-mismatched-declaration-"));
  const verifiedSourceDeclaration = Buffer.from('{"source":"verified"}\n');
  try {
    writeFixture(join(root, "collection-profiles", "github"));
    writeFileSync(join(root, "collection-profiles", "github", "source-declaration.json"), '{"source":"changed"}\n');
    assert.throws(
      () => normalizeCoreInstallLayout(root, "github", verifiedSourceDeclaration),
      /does not match installer-core verification/
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("a failed update retains the previously active digest root", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const next = {
    ...entry,
    config_digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    digest: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    latest: true,
    version: "2.0.0",
  };
  let current = entry;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [current],
      dataDir,
      installArtifact: (root, candidate) => {
        if (candidate.digest === next.digest) {
          throw new Error("crashed while staging update");
        }
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const previous = await service.install("github", digest);
    current = next;
    await assert.rejects(() => service.update("github"), RE_UPDATE_FAILED);
    assert.equal((await service.status())[0]?.digest, previous.digest);
    assert.equal(
      await resolveActiveConnectorPath(createFileConnectorInstallStore(dataDir), "github"),
      join(previous.root, "dist", "collection-profile.mjs")
    );
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("selecting a retained digest root does not redownload or delete it", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const retained = entry;
  const next = {
    ...entry,
    config_digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    digest: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    latest: true,
    version: "2.0.0",
  };
  let current = retained;
  let rejectRetainedDownload = false;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [current],
      dataDir,
      installArtifact: (root, candidate) => {
        if (rejectRetainedDownload && candidate.digest === retained.digest) {
          throw new Error("retained digest must be reused without redownload");
        }
        writeFixture(root);
      },
      registerManifest: () => Promise.resolve(),
      store: createFileConnectorInstallStore(dataDir),
    });
    const first = await service.install("github", retained.digest);
    current = next;
    const second = await service.update("github");
    assert.equal(existsSync(join(first.root, "dist", "collection-profile.mjs")), true);
    assert.equal(second.digest, next.digest);

    current = retained;
    rejectRetainedDownload = true;
    const restored = await service.install("github", retained.digest);

    assert.equal(restored.digest, retained.digest);
    assert.equal(existsSync(join(first.root, "dist", "collection-profile.mjs")), true);
    assert.equal(
      await resolveActiveConnectorPath(createFileConnectorInstallStore(dataDir), "github"),
      join(first.root, "dist", "collection-profile.mjs")
    );
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a retained digest registration failure keeps the current active root", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const retained = entry;
  const next = {
    ...entry,
    config_digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    digest: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    latest: true,
    version: "2.0.0",
  };
  let current = retained;
  let registrationCount = 0;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [current],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => {
        registrationCount += 1;
        return registrationCount === 3 ? Promise.reject(new Error("manifest registration failed")) : Promise.resolve();
      },
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.install("github", retained.digest);
    current = next;
    const active = await service.update("github");
    current = retained;

    await assert.rejects(() => service.install("github", retained.digest), RE_REGISTRATION_FAILED);

    assert.equal((await service.status())[0]?.digest, active.digest);
    assert.equal(
      await resolveActiveConnectorPath(createFileConnectorInstallStore(dataDir), "github"),
      join(active.root, "dist", "collection-profile.mjs")
    );
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a post-publication registration failure restores the previous active root", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const next = {
    ...entry,
    config_digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    digest: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    latest: true,
    version: "2.0.0",
  };
  let current = entry;
  let registrationCount = 0;
  try {
    const service = createConnectorInstallService({
      catalogLoader: async () => [current],
      dataDir,
      installArtifact: (root) => {
        writeFixture(root);
      },
      registerManifest: () => {
        registrationCount += 1;
        return registrationCount === 2 ? Promise.reject(new Error("manifest registration failed")) : Promise.resolve();
      },
      store: createFileConnectorInstallStore(dataDir),
    });
    const previous = await service.install("github", digest);
    current = next;
    await assert.rejects(() => service.update("github"), RE_REGISTRATION_FAILED);
    assert.equal((await service.status())[0]?.digest, previous.digest);
    assert.equal(existsSync(join(dataDir, "connectors", "github", next.digest)), false);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function fixtureService(dataDir: string, extra: Partial<Parameters<typeof createConnectorInstallService>[0]> = {}) {
  return createConnectorInstallService({
    catalogLoader: async () => [entry],
    dataDir,
    installArtifact: (root) => {
      writeFixture(root);
    },
    registerManifest: () => Promise.resolve(),
    store: createFileConnectorInstallStore(dataDir),
    ...extra,
  });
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

/**
 * A child process that takes the install fence, prints one line per event,
 * and holds the fence until its stdin closes. With a gate directory it also
 * stops before and after any rename of the old `mkdir` lock path, printing
 * `PAUSED <point>` and waiting for the file `<gate>/<point>`. A lock that
 * reclaims by renaming the lock path aside thus shows its race window to
 * the test; a lock that never renames it never stops.
 */
const LOCK_CHILD_PROGRAM = `
  import fs, { existsSync, writeSync } from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { join } from "node:path";
  const dataDir = process.env.PDPP_LOCK_CHILD_DATA_DIR;
  const gateDir = process.env.PDPP_LOCK_CHILD_GATE_DIR;
  const say = (line) => writeSync(1, line + "\\n");
  if (gateDir) {
    const lockPath = join(dataDir, ".connector-install.lock");
    const realRename = fs.renameSync;
    const cell = new Int32Array(new SharedArrayBuffer(4));
    const stop = (point) => {
      say("PAUSED " + point);
      while (!existsSync(join(gateDir, point))) Atomics.wait(cell, 0, 0, 10);
    };
    fs.renameSync = (from, to) => {
      if (String(from) !== lockPath) return realRename(from, to);
      stop("before-rename");
      realRename(from, to);
      stop("after-rename");
    };
    syncBuiltinESMExports();
  }
  const { acquireDirectoryLock } = await import("./server/connector-install/directory-lock.ts");
  let lock;
  try {
    lock = acquireDirectoryLock(dataDir, ".connector-install.lock", "Another connector installation is in progress.");
  } catch (error) {
    say("BUSY " + error.message);
    process.exit(0);
  }
  say("ACQUIRED");
  process.stdin.resume();
  process.stdin.on("end", () => {
    lock.release();
    process.exit(0);
  });
`;

interface LockChild {
  readonly exited: Promise<void>;
  kill: () => Promise<void>;
  next: () => Promise<string>;
  readonly pid: number | undefined;
}

function spawnLockChild(dataDir: string, gateDir?: string): LockChild {
  return spawnChildProgram(LOCK_CHILD_PROGRAM, {
    PDPP_LOCK_CHILD_DATA_DIR: dataDir,
    ...(gateDir ? { PDPP_LOCK_CHILD_GATE_DIR: gateDir } : {}),
  });
}

/** A child that holds the github lifecycle lock on a shared SQLite file until its stdin closes. */
const LIFECYCLE_CHILD_PROGRAM = `
  import { writeSync } from "node:fs";
  import { initDb } from "./server/db.ts";
  import { withConnectorLifecycleLock } from "./server/connector-lifecycle-lock.ts";
  initDb(process.env.PDPP_LOCK_CHILD_DB);
  await withConnectorLifecycleLock(process.env.PDPP_LOCK_CHILD_DATA_DIR, "github", async () => {
    writeSync(1, "ACQUIRED\\n");
    process.stdin.resume();
    await new Promise((settle) => process.stdin.on("end", settle));
  });
  process.exit(0);
`;

/** A child program run under tsx from the reference-implementation root; it prints one line per event. */
function spawnChildProgram(program: string, env: Record<string, string>): LockChild {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", program], {
    cwd: resolve(import.meta.dirname, ".."),
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines: string[] = [];
  let buffered = "";
  let stderr = "";
  let wake: (() => void) | null = null;
  child.stdout.on("data", (chunk) => {
    buffered += String(chunk);
    const parts = buffered.split("\n");
    buffered = parts.pop() ?? "";
    lines.push(...parts);
    wake?.();
  });
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const exited = new Promise<void>((settle) => child.once("close", () => settle()));
  void exited.then(() => wake?.());
  return {
    exited,
    kill: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    },
    next: async () => {
      const deadline = Date.now() + 30_000;
      while (lines.length === 0) {
        assert.ok(child.exitCode === null, `lock child exited without output: ${stderr.slice(-2000)}`);
        assert.ok(Date.now() < deadline, `lock child printed nothing: ${stderr.slice(-2000)}`);
        await new Promise<void>((settle) => {
          wake = settle;
          setTimeout(settle, 100);
        });
      }
      return lines.shift() as string;
    },
    pid: child.pid,
  };
}

test("an install lock whose holder process died does not block", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const holder = spawnLockChild(dataDir);
  try {
    assert.equal(await holder.next(), "ACQUIRED");
    await holder.kill();
    assert.equal((await fixtureService(dataDir).install("github", digest)).digest, digest);
    assert.equal(installFenceIsFree(dataDir), true);
  } finally {
    await holder.kill();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("an older build's lock directory keeps the fence busy unless it is provably stale, and stays in place", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const legacyLockDir = join(dataDir, ".connector-install.lock");
  const writeLegacy = (records: { owner?: number; pid?: number }, ageMs = 0) => {
    rmSync(legacyLockDir, { force: true, recursive: true });
    mkdirSync(legacyLockDir);
    if (records.owner) writeFileSync(join(legacyLockDir, "owner"), `${String(records.owner)}\ntoken\n`);
    if (records.pid) writeFileSync(join(legacyLockDir, "pid"), `${String(records.pid)}\n`);
    const at = new Date(Date.now() - ageMs);
    utimesSync(legacyLockDir, at, at);
  };
  try {
    const exited = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(exited.status, 0);
    const busy = [
      ["a live older server", { owner: process.ppid }, 0],
      // This pid: a restarted container, or a live server in another container.
      ["this pid", { pid: process.pid }, 0],
      ["an owner record not written yet", {}, 0],
    ] as const;
    for (const [what, records, ageMs] of busy) {
      writeLegacy(records, ageMs);
      await assert.rejects(
        () => fixtureService(dataDir).install("github", digest),
        /Another connector installation is in progress\. An older build's lock directory .* is held/,
        what
      );
      assert.equal(existsSync(legacyLockDir), true, what);
    }
    const stale = [
      ["a dead owner", { owner: exited.pid }, 0],
      ["no owner record past the grace period", {}, 120_000],
    ] as const;
    for (const [what, records, ageMs] of stale) {
      writeLegacy(records, ageMs);
      assert.equal((await fixtureService(dataDir).install("github", digest)).digest, digest, what);
      assert.equal(existsSync(legacyLockDir), true, `${what}: the directory is left in place`);
    }
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a live lifecycle lock holder in another process excludes this one even when its row shows this pid", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const dbPath = join(dataDir, "pdpp.sqlite");
  initDb(dbPath);
  const holder = spawnChildProgram(LIFECYCLE_CHILD_PROGRAM, {
    PDPP_LOCK_CHILD_DATA_DIR: dataDir,
    PDPP_LOCK_CHILD_DB: dbPath,
  });
  try {
    assert.equal(await holder.next(), "ACQUIRED");
    // Two containers, each with the server as pid 1: the holder's row shows our own pid.
    getDb().prepare("UPDATE connector_lifecycle_locks SET owner_pid = ?").run(process.pid);
    let entered = false;
    assert.throws(
      () =>
        withConnectorLifecycleLockSync(dataDir, "github", () => {
          entered = true;
        }),
      /Connector lifecycle operation is busy/
    );
    const waiting = new AbortController();
    const waiter = withConnectorLifecycleLock(
      dataDir,
      "github",
      async () => {
        entered = true;
      },
      { signal: waiting.signal }
    );
    await delay(200);
    waiting.abort(new Error("test gave up"));
    await assert.rejects(waiter, /test gave up/);
    assert.equal(entered, false);

    await holder.kill();
    withConnectorLifecycleLockSync(dataDir, "github", () => {
      entered = true;
    });
    assert.equal(entered, true, "the lock is free once the holder process is gone");
  } finally {
    await holder.kill();
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a live holder in another process keeps the install fence until it exits", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const holder = spawnLockChild(dataDir);
  try {
    assert.equal(await holder.next(), "ACQUIRED");
    await assert.rejects(
      () => fixtureService(dataDir).install("github", digest),
      new RegExp(`Another connector installation is in progress\\. Held by pid ${String(holder.pid)} since `)
    );
    await holder.kill();
    assert.equal((await fixtureService(dataDir).install("github", digest)).digest, digest);
  } finally {
    await holder.kill();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("three processes that find a crashed holder's lock never hold the install fence at once", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const gateDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-gate-"));
  const children: LockChild[] = [];
  const start = (gate?: string) => {
    const child = spawnLockChild(dataDir, gate);
    children.push(child);
    return child;
  };
  try {
    const crashed = start();
    assert.equal(await crashed.next(), "ACQUIRED");
    await crashed.kill();

    // B finds the dead holder's lock. If its way to take over is to move the
    // lock path aside, B stops right there, after it judged the lock stale.
    const b = start(gateDir);
    let bState = await b.next();
    // A finds the same dead holder's lock while B is stopped.
    const a = start();
    const aState = await a.next();
    if (bState === "PAUSED before-rename") {
      // B moves the lock path aside and stops again before it checks the owner.
      writeFileSync(join(gateDir, "before-rename"), "");
      bState = await b.next();
    }
    // C arrives while the lock path may be missing.
    const c = start();
    const cState = await c.next();

    const states = { A: aState, B: bState, C: cState };
    const holders = Object.entries(states)
      .filter(([, state]) => state === "ACQUIRED")
      .map(([name]) => name);
    assert.equal(holders.length, 1, `holders at the same time: ${holders.join(", ")}; ${JSON.stringify(states)}`);
  } finally {
    await Promise.all(children.map((child) => child.kill()));
    rmSync(gateDir, { force: true, recursive: true });
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a lifecycle lock row that an earlier start of this process left does not block an install", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  initDb(join(dataDir, "pdpp.sqlite"));
  try {
    // Creates the lock table.
    await withConnectorLifecycleLock(dataDir, "github", async () => undefined);
    // A crash, then a container restart: the new process has the old pid.
    getDb()
      .prepare("INSERT INTO connector_lifecycle_locks(connector_id, owner_token, owner_pid) VALUES(?, ?, ?)")
      .run("github", "token-from-before-the-restart", process.pid);
    const installed = await fixtureService(dataDir, { installTimeoutMs: 5000 }).install("github", digest);
    assert.equal(installed.digest, digest);
    assert.equal(
      getDb().prepare("SELECT count(*) AS n FROM connector_lifecycle_locks").get<{ n: number }>()?.n,
      0,
      "the stale row is gone and the install released its own"
    );
  } finally {
    // Lets a waiter that never reclaims finish instead of polling forever.
    getDb()?.prepare("DELETE FROM connector_lifecycle_locks").run();
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a live older build's lifecycle lock row keeps the lock busy and stays in place; a provably stale one does not", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  initDb(join(dataDir, "pdpp.sqlite"));
  const olderBuildRow = (pid: number | undefined) => {
    getDb().prepare("DELETE FROM connector_lifecycle_locks").run();
    getDb()
      .prepare("INSERT INTO connector_lifecycle_locks(connector_id, owner_token, owner_pid) VALUES(?, ?, ?)")
      .run("github", "older-build-operation", pid);
  };
  const rowToken = () =>
    getDb().prepare("SELECT owner_token FROM connector_lifecycle_locks").get<{ owner_token: string }>()?.owner_token;
  try {
    // Creates the lock table.
    withConnectorLifecycleLockSync(dataDir, "github", () => undefined);
    // An older build locks by this row alone and takes no OS lock.
    olderBuildRow(process.ppid);
    assert.throws(() => withConnectorLifecycleLockSync(dataDir, "github", () => undefined), /lifecycle operation is busy/);
    assert.equal(rowToken(), "older-build-operation", "the live older build keeps its row");

    const exited = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(exited.status, 0);
    // A dead pid, and this pid after a container restart, are stale here.
    for (const pid of [exited.pid, process.pid]) {
      olderBuildRow(pid);
      let entered = false;
      withConnectorLifecycleLockSync(dataDir, "github", () => {
        entered = true;
      });
      assert.equal(entered, true, `a row with pid ${String(pid)} does not block`);
      assert.equal(rowToken(), undefined, "the lock released its own row");
    }
  } finally {
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("Add refuses a release superseded while a different install holds the lifecycle lock", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-add-install-"));
  const firstDir = join(dataDir, "release-a");
  const secondDir = join(dataDir, "release-b");
  const store = createFileConnectorInstallStore(secondDir);
  const nextDigest = `sha256:${"8".repeat(64)}`;
  let catalog = [
    { ...entry, latest: true },
    { ...entry, digest: nextDigest, latest: false },
  ];
  const downloadingB = deferred();
  const publishB = deferred();
  const first = fixtureService(firstDir, { catalogLoader: async () => catalog, store });
  const second = fixtureService(secondDir, {
    catalogLoader: async () => catalog,
    installArtifact: async (root) => {
      downloadingB.resolve();
      await publishB.promise;
      writeFixture(root);
    },
    store,
  });
  // Both installs share the real lifecycle lock and active record. Give them
  // separate directory fences so the test can reach the lifecycle queue.
  initDb(join(dataDir, "pdpp.sqlite"));
  let installingB: Promise<unknown> | undefined;
  let installingA: Promise<unknown> | undefined;
  try {
    await first.catalog();
    installingB = second.install("github", nextDigest);
    await Promise.race([downloadingB.promise, installingB]);
    installingA = first.install("github", digest, "add");
    const refused = assert.rejects(installingA, { code: "connector_add_release_changed" });
    void refused.catch(() => undefined);
    await waitFor(() => !installFenceIsFree(firstDir));
    catalog = catalog.map((release) => ({ ...release, latest: release.digest === nextDigest }));
    publishB.resolve();
    await installingB;
    await refused;
    assert.equal((await second.status())[0]?.digest, nextDigest);
    assert.equal(existsSync(join(firstDir, "connectors", "github", digest)), false);
    assert.ok(installFenceIsFree(firstDir));
    withConnectorLifecycleLockSync(firstDir, "github", () => undefined);
  } finally {
    publishB.resolve();
    await Promise.allSettled([installingA, installingB]);
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("Add refreshes again when a catalog read started before it acquired the lifecycle lock", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-add-install-"));
  const store = createFileConnectorInstallStore(dataDir);
  const catalogReadStarted = deferred();
  const releaseCatalogRead = deferred();
  const installReachedLock = deferred();
  let reads = 0;
  const service = fixtureService(dataDir, {
    catalogLoader: async () => {
      if (++reads === 1) {
        catalogReadStarted.resolve();
        await releaseCatalogRead.promise;
        return [{ ...entry, latest: true }];
      }
      return [{ ...entry, digest: `sha256:${"8".repeat(64)}`, latest: true }];
    },
    store: {
      ...store,
      getActive: (connectorId) => {
        installReachedLock.resolve();
        return store.getActive(connectorId);
      },
    },
  });
  const reading = service.catalog();
  let installing: Promise<unknown> | undefined;
  try {
    await Promise.race([catalogReadStarted.promise, reading]);
    installing = service.install("github", digest, "add");
    const refused = assert.rejects(installing, { code: "connector_add_release_changed" });
    void refused.catch(() => undefined);
    await Promise.race([installReachedLock.promise, installing]);
    releaseCatalogRead.resolve();
    assert.equal((await reading)[0]?.digest, digest);
    await refused;
    assert.equal(await store.getActive("github"), null);
    assert.equal(existsSync(join(dataDir, "connectors", "github", digest)), false);
    assert.ok(installFenceIsFree(dataDir));
  } finally {
    releaseCatalogRead.resolve();
    await Promise.allSettled([reading, installing]);
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("Add succeeds on an already active, verified latest release without reinstalling it", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-add-install-"));
  let downloads = 0;
  let activations = 0;
  const store = createFileConnectorInstallStore(dataDir);
  try {
    const service = fixtureService(dataDir, {
      catalogLoader: async () => [{ ...entry, latest: true }],
      installArtifact: (root) => {
        downloads++;
        writeFixture(root);
      },
      store: {
        ...store,
        activate: async (record) => {
          activations++;
          await store.activate(record);
        },
      },
    });
    const first = await service.install("github", digest, "add");
    assert.deepEqual(await service.install("github", digest, "add"), first);
    assert.deepEqual({ downloads, activations }, { downloads: 1, activations: 1 });
    assert.ok(installFenceIsFree(dataDir));
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a deadline while an install waits for the lifecycle lock releases the install fence", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  initDb(join(dataDir, "pdpp.sqlite"));
  const entered = deferred();
  const holderDone = deferred();
  let holding: Promise<void> | undefined;
  try {
    holding = withConnectorLifecycleLock(dataDir, "github", async () => {
      entered.resolve();
      await holderDone.promise;
    });
    await entered.promise;
    let staged = false;
    const service = fixtureService(dataDir, {
      installArtifact: (root) => {
        staged = true;
        writeFixture(root);
      },
      installTimeoutMs: 100,
    });
    await assert.rejects(service.install("github", digest), ConnectorInstallTimeoutError);
    await waitFor(() => installFenceIsFree(dataDir), 2000);
    assert.equal(staged, false, "the install never started its work");
    assert.equal(
      getDb().prepare("SELECT count(*) AS n FROM connector_lifecycle_locks").get<{ n: number }>()?.n,
      1,
      "the live holder keeps its lifecycle lock"
    );

    holderDone.resolve();
    await holding;
    assert.equal((await fixtureService(dataDir).install("github", digest)).digest, digest);
  } finally {
    holderDone.resolve();
    await holding;
    closeDb();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a stuck install fails at its deadline, keeps the fence until it stops, and never activates", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const entered = deferred();
  const stuck = deferred();
  let observedSignal: AbortSignal | undefined;
  try {
    const service = fixtureService(dataDir, {
      installArtifact: async (root, _entry, signal) => {
        observedSignal = signal;
        entered.resolve();
        await stuck.promise;
        writeFixture(root);
      },
      installTimeoutMs: 50,
    });
    const installing = service.install("github", digest);
    await entered.promise;
    await assert.rejects(installing, (error: unknown) => {
      assert.ok(error instanceof ConnectorInstallTimeoutError);
      assert.equal(error.code, "connector_install_timeout");
      return true;
    });
    assert.equal(observedSignal?.aborted, true);
    // The stuck work still owns the fence, and the busy error says why.
    await assert.rejects(() => fixtureService(dataDir).install("github", digest), RE_INSTALL_PAST_DEADLINE);

    stuck.resolve();
    await waitFor(() => installFenceIsFree(dataDir));
    assert.deepEqual(await service.status(), []);
    assert.equal((await fixtureService(dataDir).install("github", digest)).digest, digest);
  } finally {
    stuck.resolve();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

function writeVersionedFixture(root: string, version: string): void {
  mkdirSync(join(root, "profile"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify({ connector_id: "github", version }));
  writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
  writeFileSync(join(root, "provenance.json"), "{}\n");
}

for (const path of ["first install", "update"] as const) {
  test(`a deadline after manifest persistence keeps artifact and catalog manifest in agreement (${path})`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
    const next = {
      ...entry,
      config_digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      digest: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      latest: true,
      version: "2.0.0",
    };
    let current = entry;
    // The registry row registerConnector commits on its own connection.
    let catalogManifestVersion: unknown = null;
    let holdAfterPersist = false;
    const persisted = deferred();
    const resume = deferred();
    try {
      const service = fixtureService(dataDir, {
        catalogLoader: async () => [current],
        installArtifact: (root, target) => {
          writeVersionedFixture(root, target.version ?? "0.0.0");
        },
        installTimeoutMs: 50,
        registerManifest: async (manifest) => {
          catalogManifestVersion = manifest.version;
          if (holdAfterPersist) {
            persisted.resolve();
            await resume.promise;
          }
        },
      });
      if (path === "update") {
        await service.install("github", digest);
        current = next;
      }
      holdAfterPersist = true;
      const pending = path === "update" ? service.update("github") : service.install("github", digest);
      await persisted.promise;
      await assert.rejects(pending, ConnectorInstallTimeoutError);
      resume.resolve();
      await waitFor(() => installFenceIsFree(dataDir));

      const active = (await service.status())[0];
      assert.equal(active?.manifest.version, catalogManifestVersion);
      assert.equal(active?.digest, path === "update" ? next.digest : digest);
    } finally {
      resume.resolve();
      rmSync(dataDir, { force: true, recursive: true });
    }
  });
}

const NEWER_DIGEST = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
/** The catalog lists a retained older signed version and the current approved one. */
const twoVersions: ConnectorCatalogEntry[] = [
  { ...entry, version: "1.0.0" },
  {
    ...entry,
    config_digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    digest: NEWER_DIGEST,
    latest: true,
    version: "2.0.0",
  },
];

function twoVersionService(dataDir: string) {
  return fixtureService(dataDir, {
    catalogLoader: async () => twoVersions,
    installArtifact: (root, target) => {
      writeVersionedFixture(root, target.version ?? "0.0.0");
    },
  });
}

test("a queued non-admin update cannot replace a newer installed version", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const lockHeld = deferred();
  const releaseLock = deferred();
  const updatePicked = deferred();
  const newer = twoVersions[1];
  assert.ok(newer);
  let current = newer;
  let observeUpdate = false;
  try {
    const service = fixtureService(dataDir, {
      catalogLoader: async () => {
        const selected = current;
        if (observeUpdate) updatePicked.resolve();
        return [selected];
      },
      installArtifact: (root, target) => {
        writeVersionedFixture(root, target.version ?? "0.0.0");
      },
    });
    await service.install("github", NEWER_DIGEST);
    const holding = withConnectorLifecycleLock(dataDir, "github", async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });
    await lockHeld.promise;
    current = { ...entry, latest: true };
    observeUpdate = true;
    const updating = service.update("github", { currentVersionOnly: true });
    const rejected = assert.rejects(updating, { code: "connector_version_not_current" });
    await updatePicked.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    current = newer;
    releaseLock.resolve();
    await holding;
    await rejected;
    assert.equal((await service.status())[0]?.digest, NEWER_DIGEST);
  } finally {
    releaseLock.resolve();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a member's same-version install changes nothing and leaves the owner's update policy as it was", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = twoVersionService(dataDir);
    await service.install("github", NEWER_DIGEST);
    const state = service.autoUpdateState;
    assert.ok(state, "the service keeps update policy state");
    const blocked = { at: "2026-12-01T00:00:00.000Z", reason: "admin_hold" };
    await state.mutate("github", (current) => ({ ...current, blocked, previous: undefined }));
    const member = { currentVersionOnly: true, keepActiveVersion: true };
    for (const mode of ["pinned", "add"] as const) {
      assert.equal((await service.install("github", NEWER_DIGEST, mode, member)).digest, NEWER_DIGEST);
      assert.deepEqual((await state.connector("github")).blocked, blocked, `a member's ${mode} install of the same version keeps the hold`);
    }
    // Control: the admin's own install of the same version is the owner's decision and does lift the hold.
    await service.install("github", NEWER_DIGEST, "pinned");
    assert.equal((await state.connector("github")).blocked, undefined);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("an update stops inside the install lock when the person may no longer make it, even after a slow preparation", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    let admin = true;
    let preparing = false;
    const service = fixtureService(dataDir, {
      catalogLoader: async () => {
        // The demotion lands while the update prepares: the catalog read comes before the lock and the change.
        if (preparing) admin = false;
        return twoVersions;
      },
      installArtifact: (root, target) => {
        writeVersionedFixture(root, target.version ?? "0.0.0");
      },
    });
    await service.install("github", digest);
    preparing = true;
    await assert.rejects(
      service.update("github", { mayChange: async () => admin }),
      { code: "connector_change_not_allowed" }
    );
    assert.equal((await service.status())[0]?.digest, digest, "the package did not change");
    assert.equal(existsSync(join(dataDir, "connectors", "github", NEWER_DIGEST)), false, "the newer version was not installed");
    preparing = false;
    admin = true;
    assert.equal((await service.update("github", { mayChange: async () => admin })).digest, NEWER_DIGEST, "control: still allowed, it updates");
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a person who is not an admin cannot install an older catalog version over the current one", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = twoVersionService(dataDir);
    assert.equal((await service.install("github", NEWER_DIGEST, "pinned", { currentVersionOnly: true })).digest, NEWER_DIGEST);
    await assert.rejects(
      service.install("github", digest, "pinned", { currentVersionOnly: true }),
      { code: "connector_version_not_current" }
    );
    assert.equal((await service.status())[0]?.digest, NEWER_DIGEST, "the active version stays on the newer one");
    assert.equal(existsSync(join(dataDir, "connectors", "github", digest)), false, "the older version was not fetched");
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a person who is not an admin cannot install an older catalog version on a fresh install either", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = twoVersionService(dataDir);
    await assert.rejects(
      service.install("github", digest, "pinned", { currentVersionOnly: true }),
      { code: "connector_version_not_current" }
    );
    assert.deepEqual(await service.status(), []);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("an admin can still install an older catalog version over the current one", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  try {
    const service = twoVersionService(dataDir);
    await service.install("github", NEWER_DIGEST);
    assert.equal((await service.install("github", digest)).digest, digest);
    assert.equal((await service.status())[0]?.digest, digest);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("derived-state repair runs after the install returns and its locks are released", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const repairEntered = deferred();
  const repairRelease = deferred();
  const repairErrors: unknown[] = [];
  try {
    const service = fixtureService(dataDir, {
      onDerivedRepairError: (_connectorId, error) => {
        repairErrors.push(error);
      },
      repairManifestDerivedState: async () => {
        repairEntered.resolve();
        await repairRelease.promise;
        throw new Error("derived repair failed");
      },
    });
    const installed = await service.install("github", digest);
    await repairEntered.promise;
    assert.equal(installFenceIsFree(dataDir), true);
    // The fence is free while the O(records) repair runs.
    assert.equal((await fixtureService(dataDir).install("github", digest)).digest, digest);

    repairRelease.resolve();
    await waitFor(() => repairErrors.length === 1);
    assert.match(String(repairErrors[0]), RE_DERIVED_REPAIR_FAILED);
    // A failed repair is reported; it does not roll back the activation.
    assert.equal((await service.status())[0]?.digest, installed.digest);
  } finally {
    repairRelease.resolve();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("repairs after installs of different connectors run one at a time, in install order", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const ids = ["github", "notion", "spotify"];
  const catalog = ids.map((id) => ({ ...entry, connector_id: id, connector_key: id }));
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  let running = 0;
  let mostRunning = 0;
  try {
    const service = fixtureService(dataDir, {
      catalogLoader: async () => catalog,
      installArtifact: (root, target) => {
        const id = target.connector_id;
        mkdirSync(join(root, "profile"), { recursive: true });
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify({ connector_id: id, version: "1.0.0" }));
        writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
        writeFileSync(join(root, "provenance.json"), "{}\n");
      },
      repairManifestDerivedState: async (manifest) => {
        const id = String(manifest.connector_id);
        started.push(id);
        running += 1;
        mostRunning = Math.max(mostRunning, running);
        const release = deferred();
        releases.set(id, release.resolve);
        await release.promise;
        running -= 1;
      },
    });
    // The installs return before their repairs, as in "Update all".
    for (const id of ids) {
      await service.install(id, digest);
    }
    await waitFor(() => started.length === 1);
    await delay(50);
    assert.deepEqual(started, ["github"], "the second repair waits for the first");

    releases.get("github")?.();
    await waitFor(() => started.length === 2);
    await delay(50);
    assert.deepEqual(started, ["github", "notion"]);

    releases.get("notion")?.();
    await waitFor(() => started.length === 3);
    releases.get("spotify")?.();
    await waitFor(() => running === 0);
    assert.deepEqual(started, ids);
    assert.equal(mostRunning, 1);
  } finally {
    for (const release of releases.values()) release();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a repair that fails does not stop the next connector's repair", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const ids = ["github", "notion"];
  const catalog = ids.map((id) => ({ ...entry, connector_id: id, connector_key: id }));
  const ran: string[] = [];
  const reported: string[] = [];
  try {
    const service = fixtureService(dataDir, {
      catalogLoader: async () => catalog,
      installArtifact: (root, target) => {
        const id = target.connector_id;
        mkdirSync(join(root, "profile"), { recursive: true });
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify({ connector_id: id, version: "1.0.0" }));
        writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
        writeFileSync(join(root, "provenance.json"), "{}\n");
      },
      onDerivedRepairError: (connectorId) => {
        reported.push(connectorId);
        throw new Error("the reporter itself failed");
      },
      repairManifestDerivedState: async (manifest) => {
        ran.push(String(manifest.connector_id));
        throw new Error("derived repair failed");
      },
    });
    for (const id of ids) {
      await service.install(id, digest);
    }
    await waitFor(() => ran.length === 2);
    assert.deepEqual(ran, ids);
    assert.deepEqual(reported, ids);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

function writeProfileInstaller(version: string) {
  return (root: string, target: { connector_id: string; version?: string }) => {
    mkdirSync(join(root, "profile"), { recursive: true });
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(
      join(root, "profile", "collection-profile.json"),
      JSON.stringify({ connector_id: target.connector_id, version: target.version ?? version })
    );
    writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
    writeFileSync(join(root, "provenance.json"), "{}\n");
  };
}

// A repair at the bound is told to stop, but one already inside a database statement cannot be cancelled from here
// and may hold locks until the statement ends. The next connector's repair waits for the real end, not the timer.
test("a repair stopped at its bound is waited for: the next connector's repair starts only after it has finished", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const ids = ["github", "notion"];
  const catalog = ids.map((id) => ({ ...entry, connector_id: id, connector_key: id }));
  const signals = new Map<string, AbortSignal>();
  const startedAt = new Map<string, number>();
  const aborted = new Map<string, boolean>();
  const finished = new Map<string, boolean>();
  const reported: { connectorId: string; error: unknown }[] = [];
  const insideStatement = deferred();
  const BOUND_MS = 150;
  try {
    const service = fixtureService(dataDir, {
      catalogLoader: async () => catalog,
      derivedRepairTimeoutMs: BOUND_MS,
      installArtifact: writeProfileInstaller("1.0.0"),
      onDerivedRepairError: (connectorId, error) => reported.push({ connectorId, error }),
      repairManifestDerivedState: async (manifest, signal) => {
        const id = String(manifest.connector_id);
        startedAt.set(id, Date.now());
        if (signal) signals.set(id, signal);
        aborted.set(id, signals.get("github")?.aborted === true);
        finished.set(`${id}-before-next`, finished.get("github") === true);
        if (id === "github") {
          // Already inside a database statement: it ignores the abort until the statement returns.
          await insideStatement.promise;
          finished.set("github", true);
          signal?.throwIfAborted();
        }
        return id;
      },
    });
    for (const id of ids) {
      await service.install(id, digest);
    }
    await waitFor(() => signals.get("github")?.aborted === true);
    await delay(40);
    assert.equal(startedAt.has("notion"), false, "the next repair does not start while the stopped one is still running");
    insideStatement.resolve();
    await waitFor(() => startedAt.has("notion"));
    assert.equal(finished.get("notion-before-next"), true, "it starts after the stopped repair has finished");
    assert.equal(aborted.get("notion"), true, "the stopped repair had been told to stop");
    await waitFor(() => reported.length === 1);
    assert.equal(reported[0]?.connectorId, "github");
    assert.equal((reported[0]?.error as { code?: string } | undefined)?.code, "connector_derived_repair_timeout");
  } finally {
    insideStatement.resolve();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

// A repair callback that never acknowledges the abort is an operator fault, reported once at its own bound as such, not as
// a stop. The chain still waits for it (storage may be held); nothing the caller does waits on the chain.
test("a repair that never acknowledges its stop is reported as an operator fault, not as stopped, and the next repair keeps waiting", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const ids = ["github", "notion"];
  const catalog = ids.map((id) => ({ ...entry, connector_id: id, connector_key: id }));
  const started: string[] = [];
  const reported: { connectorId: string; error: unknown }[] = [];
  const hung = deferred();
  try {
    const service = fixtureService(dataDir, {
      catalogLoader: async () => catalog,
      derivedRepairSettleBoundMs: 60,
      derivedRepairTimeoutMs: 60,
      installArtifact: writeProfileInstaller("1.0.0"),
      onDerivedRepairError: (connectorId, error) => reported.push({ connectorId, error }),
      repairManifestDerivedState: async (manifest) => {
        const id = String(manifest.connector_id);
        started.push(id);
        if (id === "github") {
          // Ignores the abort signal altogether.
          await hung.promise;
        }
        return id;
      },
    });
    for (const id of ids) {
      // Installing and updating never wait on the blocked repair chain.
      await service.install(id, digest);
    }
    await waitFor(() => reported.length === 1);
    assert.equal(reported[0]?.connectorId, "github");
    assert.equal((reported[0]?.error as { code?: string } | undefined)?.code, "connector_derived_repair_stuck");
    assert.deepEqual(started, ["github"], "the next repair still waits: the hung one may hold storage");
    hung.resolve();
    await waitFor(() => started.length === 2);
    await delay(40);
    assert.equal(reported.length, 1, "once it ends it is not also reported as stopped");
  } finally {
    hung.resolve();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a reporter that throws while a repair is stuck does not crash the process or block installs", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => {
    uncaught.push(error);
  };
  const reporterCalls: string[] = [];
  const hung = deferred();
  const loggedErrors: unknown[][] = [];
  const realConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };
  process.on("uncaughtException", onUncaught);
  try {
    const service = fixtureService(dataDir, {
      derivedRepairSettleBoundMs: 40,
      derivedRepairTimeoutMs: 40,
      installArtifact: writeProfileInstaller("1.0.0"),
      onDerivedRepairError: (connectorId) => {
        reporterCalls.push(connectorId);
        throw new Error("reporter is down");
      },
      repairManifestDerivedState: async () => {
        // Ignores the abort signal altogether, so the stuck report fires from its timer.
        await hung.promise;
      },
    });
    await service.install("github", digest);
    await waitFor(() => reporterCalls.length === 1);
    await delay(30);
    assert.deepEqual(uncaught, [], "a throwing reporter must not become an uncaught exception");
    assert.ok(
      loggedErrors.some((args) => String(args[0]).includes("Reporting the derived-state repair of github failed")),
      "the reporter failure is logged"
    );
  } finally {
    hung.resolve();
    process.off("uncaughtException", onUncaught);
    console.error = realConsoleError;
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a reporter that rejects while a repair is stuck does not crash the process or break the chain", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => {
    uncaught.push(error);
  };
  const reporterCalls: string[] = [];
  const started: string[] = [];
  const hung = deferred();
  const loggedErrors: unknown[][] = [];
  const realConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUncaught);
  try {
    const ids = ["github", "notion"];
    const service = fixtureService(dataDir, {
      catalogLoader: async () => ids.map((id) => ({ ...entry, connector_id: id, connector_key: id })),
      derivedRepairSettleBoundMs: 40,
      derivedRepairTimeoutMs: 40,
      installArtifact: writeProfileInstaller("1.0.0"),
      // An async reporter fits the `void` type but rejects after the call returns.
      onDerivedRepairError: async (connectorId) => {
        reporterCalls.push(connectorId);
        throw new Error("reporter is down");
      },
      repairManifestDerivedState: async (manifest) => {
        const id = String(manifest.connector_id);
        started.push(id);
        if (id === "github") await hung.promise;
      },
    });
    for (const id of ids) await service.install(id, digest);
    await waitFor(() => reporterCalls.length === 1);
    await delay(30);
    assert.deepEqual(uncaught, [], "a rejecting reporter must not become an unhandled rejection or uncaught exception");
    assert.ok(
      loggedErrors.some((args) => String(args[0]).includes("Reporting the derived-state repair of github failed")),
      "the reporter failure is logged"
    );
    // The stuck repair ends: a later repair still runs, and its own failure path also survives a rejecting reporter.
    hung.resolve();
    await waitFor(() => started.includes("notion"));
  } finally {
    hung.resolve();
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUncaught);
    console.error = realConsoleError;
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("sequential updates of the same connector keep their repair order", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const first = `sha256:${"c".repeat(64)}`;
  const second = `sha256:${"d".repeat(64)}`;
  const catalog = [
    { ...entry, digest: first, version: "1.0.0" },
    { ...entry, digest: second, version: "1.1.0" },
  ];
  const order: string[] = [];
  const release = deferred();
  try {
    const service = fixtureService(dataDir, {
      catalogLoader: async () => catalog,
      installArtifact: writeProfileInstaller("1.0.0"),
      repairManifestDerivedState: async (manifest) => {
        order.push(String(manifest.version));
        if (order.length === 1) await release.promise;
      },
    });
    await service.install("github", first);
    await service.install("github", second);
    await waitFor(() => order.length === 1);
    await delay(50);
    assert.deepEqual(order, ["1.0.0"], "the update's repair waits for the earlier version's");
    release.resolve();
    await waitFor(() => order.length === 2);
    assert.deepEqual(order, ["1.0.0", "1.1.0"]);
  } finally {
    release.resolve();
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a reporter that throws is logged before it is swallowed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-connector-install-"));
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    const service = fixtureService(dataDir, {
      installArtifact: writeProfileInstaller("1.0.0"),
      onDerivedRepairError: () => {
        throw new Error("the reporter itself failed");
      },
      repairManifestDerivedState: async () => {
        throw new Error("derived repair failed");
      },
    });
    await service.install("github", digest);
    await waitFor(() => logged.some((line) => line.includes("the reporter itself failed")));
  } finally {
    console.error = original;
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("owner connector-install routes register both guards and reject missing install fields", async () => {
  type RegisteredHandler = (
    req: { body?: Record<string, unknown> },
    res: {
      json: (value: unknown) => unknown;
      status: (value: number) => unknown;
    }
  ) => Promise<void>;
  const routes = new Map<string, RegisteredHandler>();
  const registrations = new Map<string, unknown[]>();
  const app = {
    get(path: string, ...args: unknown[]) {
      registrations.set(`GET ${path}`, args);
      routes.set(`GET ${path}`, args.at(-1) as RegisteredHandler);
      return this;
    },
    post(path: string, ...args: unknown[]) {
      registrations.set(`POST ${path}`, args);
      routes.set(`POST ${path}`, args.at(-1) as RegisteredHandler);
      return this;
    },
  };
  const tokenGuard = () => undefined;
  const ownerGuard = () => undefined;
  const adminGuard = () => undefined;
  const personGuard = () => undefined;
  mountOwnerConnectorInstall(app as never, {
    readinessResolver: unusedReadinessResolver,
    handleError: () => assert.fail("unexpected error"),
    pdppError: (_res, statusCode, code, message, param) => {
      status = statusCode;
      body = { code, message, param };
    },
    requireAdmin: adminGuard,
    requirePerson: personGuard,
    callerIsAdmin: async () => true,
    requireOwner: ownerGuard,
    requireToken: tokenGuard,
    service: {
      inspectSelected: async () => ({ status: "none" }),
      catalog: async () => [],
      install: async () => assert.fail("should not install"),
      uninstall: async () => assert.fail("should not uninstall"),
      status: async () => [],
      update: async () => assert.fail("should not update"),
    },
  });
  assert.equal(registrations.size, 16, "the complete owner connector-install route set is registered");
  for (const [route, handlers] of registrations) {
    if (route.startsWith("POST ")) {
      assert.equal(handlers.length, 2, `${route} registers one session guard and handler`);
      // Install takes only verified catalog artifacts: any signed-in person.
      // Update, update batches, uninstall and developer-local sources stay with an admin.
      const person =
        route === "POST /v1/owner/connector-install/install" ||
        route === "POST /v1/owner/connector-install/install-for-add";
      assert.equal(handlers[0], person ? personGuard : adminGuard, `${route} requires ${person ? "a signed-in person" : "an admin session"}`);
    } else if (route === "GET /v1/owner/connector-install/update-batch") {
      assert.equal(handlers.length, 2, `${route} registers one session guard and handler`);
      assert.equal(handlers[0], adminGuard, `${route} requires an admin session`);
    } else if (route === "GET /v1/owner/connector-install/local-sources") {
      // The listing names server folders and artifact paths: an admin's own session, not a token kind.
      assert.equal(handlers.length, 2, `${route} registers one session guard and handler`);
      assert.equal(handlers[0], adminGuard, `${route} requires an admin session`);
    } else {
      assert.equal(handlers.length, 3, `${route} registers two guards and one handler`);
      assert.equal(handlers[0], tokenGuard, `${route} requires an owner token`);
      assert.equal(handlers[1], ownerGuard, `${route} requires owner authorization`);
    }
  }
  let status = 200;
  let body: unknown;
  await routes.get("POST /v1/owner/connector-install/install")?.(
    { body: {} },
    {
      json(value: unknown) {
        body = value;
        return this;
      },
      status(value: number) {
        status = value;
        return this;
      },
    }
  );
  assert.equal(status, 400);
  assert.deepEqual(body, { code: "invalid_request", message: "connector_id is required", param: "connector_id" });
});

for (const tier of ["supported", "preview", "development"] as const) {
  test(`the Add install route enforces the current digest and the ${tier} tier`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pdpp-add-install-"));
    const oldDigest = `sha256:${"8".repeat(64)}`;
    let downloads = 0;
    try {
      const service = createConnectorInstallService({
        catalogLoader: async () => [
          { ...entry, digest: oldDigest, latest: false, version: "0.9.0" },
          { ...entry, latest: true, tier },
        ],
        dataDir,
        installArtifact: (root) => {
          downloads += 1;
          writeFixture(root);
        },
        registerManifest: async () => undefined,
        store: createFileConnectorInstallStore(dataDir),
      });
      type Route = (req: { body: object }, res: { json: () => void; status: (code: number) => unknown }) => Promise<void>;
      const posts = new Map<string, Route>();
      let status = 0;
      let errorCode: string | undefined;
      mountOwnerConnectorInstall({
        get() {},
        post(path: string, ...args: unknown[]) { posts.set(path, args.at(-1) as Route); },
      } as never, {
        handleError: (_res, error) => { throw error; },
        pdppError: (_res, httpStatus, code) => { status = httpStatus; errorCode = code; },
        readinessResolver: unusedReadinessResolver,
        callerIsAdmin: async () => true, requireAdmin: () => undefined, requirePerson: () => undefined, requireOwner: () => undefined,
        requireToken: () => undefined,
        service,
      });
      const install = posts.get("/v1/owner/connector-install/install-for-add");
      assert.ok(install);
      const res = {
        json() {},
        status(code: number) { status = code; return this; },
      };
      await install({ body: { connector_id: "github", digest: oldDigest } }, res);
      assert.deepEqual({ status, errorCode, downloads }, { status: 409, errorCode: "connector_add_release_changed", downloads: 0 });
      errorCode = undefined;
      await install({ body: { connector_id: "github", digest } }, res);
      if (tier === "development") {
        assert.deepEqual({ status, errorCode, downloads }, { status: 409, errorCode: "connector_add_not_offered", downloads: 0 });
        assert.deepEqual(await service.status(), []);
        const installPinned = posts.get("/v1/owner/connector-install/install");
        assert.ok(installPinned);
        await installPinned({ body: { connector_id: "github", digest } }, res);
        assert.equal(status, 201);
        assert.equal((await service.status())[0]?.digest, digest);
      } else {
        assert.deepEqual({ status, errorCode, downloads }, { status: 201, errorCode: undefined, downloads: 1 });
        assert.equal((await service.status())[0]?.digest, digest);
      }
    } finally {
      rmSync(dataDir, { force: true, recursive: true });
    }
  });
}

test("owner uninstall route calls the service and returns the completed action", async () => {
  type RegisteredHandler = (
    req: { body?: Record<string, unknown> },
    res: { json: (body: unknown) => unknown; status: (code: number) => unknown }
  ) => Promise<void>;
  let handler: RegisteredHandler | undefined;
  let calledWith: string | undefined;
  const app = {
    get() {
      return this;
    },
    post(path: string, ...args: unknown[]) {
      if (path.endsWith("/uninstall")) handler = args.at(-1) as RegisteredHandler;
      return this;
    },
  };
  mountOwnerConnectorInstall(app as never, {
    readinessResolver: unusedReadinessResolver,
    handleError: (_res, error) => assert.fail(String(error)),
    pdppError: (_res, status, code) => assert.fail(`${status} ${code}`),
    requireAdmin: () => undefined,
    requirePerson: () => undefined,
    callerIsAdmin: async () => true,
    requireOwner: () => undefined,
    requireToken: () => undefined,
    service: {
      inspectSelected: async () => ({ status: "none" }),
      catalog: async () => [],
      install: async () => assert.fail("unexpected install"),
      uninstall: async (connectorId) => {
        calledWith = connectorId;
      },
      status: async () => [],
      update: async () => assert.fail("unexpected update"),
    },
  });
  let body: unknown;
  assert.ok(handler);
  await handler(
    { body: { connector_key: "github" } },
    {
      json(value) {
        body = value;
        return this;
      },
      status() {
        return this;
      },
    }
  );
  assert.equal(calledWith, "github");
  assert.deepEqual(body, { data: { connector_key: "github", uninstalled: true }, object: "connector_uninstall" });
});

test("owner update route reports an implementation change only after the update succeeds", async () => {
  type RegisteredHandler = (
    req: { body?: Record<string, unknown> },
    res: { json: (body: unknown) => unknown; status: (code: number) => unknown }
  ) => Promise<void>;
  let handler: RegisteredHandler | undefined;
  let changes = 0;
  let failNext = false;
  const app = {
    get() {
      return this;
    },
    post(path: string, ...args: unknown[]) {
      if (path.endsWith("/update")) handler = args.at(-1) as RegisteredHandler;
      return this;
    },
  };
  mountOwnerConnectorInstall(app as never, {
    readinessResolver: unusedReadinessResolver,
    handleError: () => undefined,
    onImplementationChanged: () => {
      changes += 1;
    },
    pdppError: (_res, status, code) => assert.fail(`${status} ${code}`),
    requireAdmin: () => undefined,
    requirePerson: () => undefined,
    callerIsAdmin: async () => true,
    requireOwner: () => undefined,
    requireToken: () => undefined,
    service: {
      inspectSelected: async () => ({ status: "none" }),
      catalog: async () => [],
      install: async () => assert.fail("unexpected install"),
      status: async () => [],
      uninstall: async () => assert.fail("unexpected uninstall"),
      update: async (connectorId) => {
        if (failNext) throw new Error("no verified update target");
        return { connectorId, digest } as never;
      },
    },
  });
  const res = {
    json() {
      return this;
    },
    status() {
      return this;
    },
  };
  assert.ok(handler);
  await handler({ body: { connector_id: "chase" } }, res);
  assert.equal(changes, 1, "a successful update invalidates cached summaries");
  failNext = true;
  await handler({ body: { connector_id: "chase" } }, res);
  assert.equal(changes, 1, "a failed update leaves the cached summaries alone");
});

test("owner uninstall route forwards an in-use refusal", async () => {
  type RegisteredHandler = (
    req: { body?: Record<string, unknown> },
    res: { json: (body: unknown) => unknown; status: (code: number) => unknown }
  ) => Promise<void>;
  let handler: RegisteredHandler | undefined;
  let seenError: unknown;
  const refusal = Object.assign(new Error("Connector in use."), { code: "connector_in_use" });
  const app = {
    get() {
      return this;
    },
    post(path: string, ...args: unknown[]) {
      if (path.endsWith("/uninstall")) handler = args.at(-1) as RegisteredHandler;
      return this;
    },
  };
  mountOwnerConnectorInstall(app as never, {
    readinessResolver: unusedReadinessResolver,
    handleError: (_res, error) => {
      seenError = error;
    },
    pdppError: (_res, status, code) => assert.fail(`${status} ${code}`),
    requireAdmin: () => undefined,
    requirePerson: () => undefined,
    callerIsAdmin: async () => true,
    requireOwner: () => undefined,
    requireToken: () => undefined,
    service: {
      inspectSelected: async () => ({ status: "none" }),
      catalog: async () => [],
      install: async () => assert.fail("unexpected install"),
      uninstall: async () => {
        throw refusal;
      },
      status: async () => [],
      update: async () => assert.fail("unexpected update"),
    },
  });
  assert.ok(handler);
  await handler(
    { body: { connector_key: "github" } },
    {
      json() {
        return this;
      },
      status() {
        return this;
      },
    }
  );
  assert.equal(seenError, refusal);
});

test("owner catalog route returns the verified catalog projection", async () => {
  type RegisteredHandler = (req: Record<string, never>, res: { json: (value: unknown) => unknown }) => Promise<void>;
  const routes = new Map<string, RegisteredHandler>();
  const app = {
    get(path: string, ...args: unknown[]) {
      routes.set(`GET ${path}`, args.at(-1) as RegisteredHandler);
      return this;
    },
    post() {
      return this;
    },
  };
  mountOwnerConnectorInstall(app as never, {
    readinessResolver: unusedReadinessResolver,
    handleError: () => assert.fail("unexpected error"),
    pdppError: () => assert.fail("unexpected error"),
    requireAdmin: () => undefined,
    requirePerson: () => undefined,
    callerIsAdmin: async () => true,
    requireOwner: () => undefined,
    requireToken: () => undefined,
    setupAvailability: () => ({ browser: false, credential_storage: true }),
    service: {
      inspectSelected: async () => ({ status: "none" }),
      catalog: async () => [
        {
          ...entry,
          display_name: "GitHub",
          latest: true,
          published_at: "2026-09-16T12:00:00Z",
          setup_modality: "oauth",
        },
      ],
      install: async () => assert.fail("should not install"),
      uninstall: async () => assert.fail("should not uninstall"),
      status: async () => [],
      update: async () => assert.fail("should not update"),
    },
  });
  let body: unknown;
  await routes.get("GET /v1/owner/connector-install/catalog")?.(
    {},
    {
      json(value: unknown) {
        body = value;
        return this;
      },
    }
  );
  assert.deepEqual(body, {
    data: [
      {
        bindings: { browser: "optional" },
        connector_id: "github",
        connector_key: "github",
        digest,
        display_name: "GitHub",
        latest: true,
        published_at: "2026-09-16T12:00:00Z",
        setup_modality: "oauth",
        tier: "supported",
        version: "1.0.0",
      },
    ],
    fresh: true,
    object: "connector_install_catalog",
    setup_availability: { browser: false, credential_storage: true },
  });
});

test("the catalog route says whether the list is fresh and when it was fetched", async () => {
  type RegisteredHandler = (req: object, res: { json: (value: unknown) => unknown }) => Promise<void>;
  const routes = new Map<string, RegisteredHandler>();
  const app = {
    get(path: string, ...args: unknown[]) {
      routes.set(`GET ${path}`, args.at(-1) as RegisteredHandler);
      return this;
    },
    post() {
      return this;
    },
  };
  mountOwnerConnectorInstall(app as never, {
    readinessResolver: unusedReadinessResolver,
    handleError: () => assert.fail("unexpected error"),
    pdppError: () => assert.fail("unexpected error"),
    callerIsAdmin: async () => true, requireAdmin: () => undefined, requirePerson: () => undefined, requireOwner: () => undefined,
    requireToken: () => undefined,
    service: {
      inspectSelected: async () => ({ status: "none" }),
      catalog: async () => assert.fail("the view is read instead"),
      catalogView: async () => ({ entries: [entry], fetchedAt: "2026-11-20T10:00:00.000Z", fresh: false }),
      install: async () => assert.fail("should not install"),
      uninstall: async () => assert.fail("should not uninstall"),
      status: async () => [],
      update: async () => assert.fail("should not update"),
    },
  });
  let body: { fetched_at?: string; fresh?: boolean } | undefined;
  await routes.get("GET /v1/owner/connector-install/catalog")?.(
    {},
    {
      json(value: unknown) {
        body = value as typeof body;
        return this;
      },
    }
  );
  assert.equal(body?.fresh, false);
  assert.equal(body?.fetched_at, "2026-11-20T10:00:00.000Z");
});

test("an install or update that cannot reach the registry says so in plain words", async () => {
  type Handler = (req: { body?: Record<string, unknown> }, res: { json: (v: unknown) => unknown; status: (v: number) => unknown }) => Promise<void>;
  const posts = new Map<string, Handler>();
  const gets = new Map<string, Handler>();
  const app = {
    get(path: string, ...args: unknown[]) {
      gets.set(path, args.at(-1) as Handler);
      return this;
    },
    post(path: string, ...args: unknown[]) {
      posts.set(path, args.at(-1) as Handler);
      return this;
    },
  };
  const offline = Object.assign(new Error("Failed to fetch ghcr.io/x: fetch failed"), {
    name: "OciRegistryError",
    reason: "unverifiable",
  });
  const sent: Array<{ status: number; code: string; message: string }> = [];
  mountOwnerConnectorInstall(app as never, {
    readinessResolver: unusedReadinessResolver,
    handleError: () => assert.fail("an unreachable registry is not a generic failure"),
    pdppError: (_res: unknown, status: number, code: string, message: string) => {
      sent.push({ code, message, status });
    },
    callerIsAdmin: async () => true,
    requireAdmin: () => undefined,
    requirePerson: () => undefined,
    requireOwner: () => undefined,
    requireToken: () => undefined,
    service: {
      inspectSelected: async () => ({ status: "none" }),
      catalog: async () => {
        throw offline;
      },
      install: async () => {
        throw offline;
      },
      uninstall: async () => assert.fail("should not uninstall"),
      status: async () => [],
      update: async () => {
        throw offline;
      },
    },
  } as never);
  const res = { json: () => undefined, status: () => res };
  await posts.get("/v1/owner/connector-install/install")?.({ body: { connector_id: "github", digest } }, res);
  await posts.get("/v1/owner/connector-install/update")?.({ body: { connector_id: "github" } }, res);
  await gets.get("/v1/owner/connector-install/catalog")?.({ body: {} }, res);
  assert.deepEqual(
    sent.map((item) => [item.status, item.code]),
    [[503, "registry_unreachable"], [503, "registry_unreachable"], [503, "registry_unreachable"]]
  );
  assert.equal(
    sent[0]?.message,
    "Adding this service needs an internet connection. Try again when this computer is online."
  );
  assert.doesNotMatch(sent[0]?.message ?? "", /ghcr|fetch failed|OCI/);
});

function offlineCatalogService(
  dataDir: string,
  loader: (context?: { bounded: boolean }) => Promise<readonly ConnectorCatalogEntry[] | ConnectorCatalogSnapshot>,
  extra: { catalogFallbackWaitMs?: number; catalogRetryQuietMs?: number } = {}
) {
  return createConnectorInstallService({
    catalogTtlMs: 0,
    catalogLoader: loader,
    dataDir,
    registerManifest: () => Promise.resolve(),
    store: createFileConnectorInstallStore(dataDir),
    ...extra,
  });
}

test("a kept catalog is served as not fresh when the registry cannot be reached", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-offline-"));
  try {
    let online = true;
    const contexts: Array<{ bounded: boolean } | undefined> = [];
    const service = offlineCatalogService(dataDir, async (context) => {
      contexts.push(context);
      if (!online) throw new TypeError("fetch failed");
      return { entries: [entry], generatedAt: "2026-11-01T00:00:00Z" };
    });
    const first = await service.catalogView?.();
    assert.equal(first?.fresh, true);
    assert.equal(contexts[0]?.bounded, true);
    online = false;
    const second = await service.catalogView?.();
    assert.equal(second?.fresh, false);
    assert.equal(second?.fetchedAt, first?.fetchedAt);
    assert.deepEqual(second?.entries, [entry]);
    assert.equal(contexts[1]?.bounded, true);
    assert.deepEqual(await service.catalog(), [entry]);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a kept catalog cannot authorize install, update or manifest resolution", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-offline-"));
  try {
    let online = true;
    let installs = 0;
    let activations = 0;
    const service = createConnectorInstallService({
      catalogTtlMs: 0,
      dataDir,
      store: createFileConnectorInstallStore(dataDir),
      catalogLoader: async () => {
        if (!online) throw new TypeError("fetch failed");
        return [entry];
      },
      installArtifact: async () => { installs += 1; throw new Error("install reached"); },
      registerManifest: async () => { activations += 1; },
    });
    await service.catalogView?.();
    online = false;
    assert.equal((await service.catalogView?.())?.fresh, false);
    await assert.rejects(() => service.install(entry.connector_id, entry.digest), isRegistryUnreachable);
    await assert.rejects(() => service.update(entry.connector_id), isRegistryUnreachable);
    await assert.rejects(() => service.resolveManifestFromCatalog!(entry.connector_id), isRegistryUnreachable);
    assert.equal(installs, 0);
    assert.equal(activations, 0);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a pinned-core reach failure falls back, a pinned-core verification failure does not", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-offline-"));
  try {
    let failure: Error | null = null;
    const service = offlineCatalogService(dataDir, async () => {
      if (failure) throw failure;
      return { entries: [entry], generatedAt: "2026-11-01T00:00:00Z" };
    }, { catalogRetryQuietMs: 0 });
    await service.catalogView?.();
    const registryError = (message: string, reason: string) =>
      Object.assign(new Error(message), { name: "OciRegistryError", reason });
    failure = registryError("Failed to fetch ghcr.io/x: fetch failed", "unverifiable");
    assert.equal((await service.catalogView?.())?.fresh, false);
    for (const reason of ["tampered", "misidentified", "unsigned", "stale-catalog", "invalid-catalog"]) {
      failure = registryError("rejected", reason);
      await assert.rejects(() => service.catalogView?.() ?? Promise.resolve(), /rejected/);
    }
    failure = new Error("Catalog rollback refused by high-water mark.");
    await assert.rejects(() => service.catalogView?.() ?? Promise.resolve(), RE_ROLLBACK);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("with no kept catalog an unreachable registry fails after a bounded catalog read", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-offline-"));
  try {
    const contexts: Array<{ bounded: boolean } | undefined> = [];
    const service = offlineCatalogService(dataDir, async (context) => {
      contexts.push(context);
      throw new TypeError("fetch failed");
    });
    await assert.rejects(() => service.catalogView?.() ?? Promise.resolve(), /fetch failed/);
    assert.equal(contexts[0]?.bounded, true);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a registry that does not answer in time falls back to the kept catalog", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-offline-"));
  try {
    let hang = false;
    const service = offlineCatalogService(
      dataDir,
      async () => (hang ? new Promise(() => undefined) : { entries: [entry], generatedAt: "2026-11-01T00:00:00Z" }),
      { catalogFallbackWaitMs: 30 }
    );
    await service.catalogView?.();
    hang = true;
    assert.equal((await service.catalogView?.())?.fresh, false);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("after a failed refresh the kept catalog is served at once until the quiet period ends", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-offline-"));
  try {
    let online = true;
    let calls = 0;
    const loader = async () => {
      calls += 1;
      if (!online) throw new TypeError("fetch failed");
      return { entries: [entry], generatedAt: "2026-11-01T00:00:00Z" };
    };
    const quiet = offlineCatalogService(dataDir, loader, { catalogRetryQuietMs: 60_000 });
    await quiet.catalogView?.();
    online = false;
    assert.equal((await quiet.catalogView?.())?.fresh, false);
    assert.equal((await quiet.catalogView?.())?.fresh, false);
    assert.equal(calls, 2, "a second read inside the quiet period must not contact the registry");
    online = true;
    const retrying = offlineCatalogService(dataDir, loader, { catalogRetryQuietMs: 0 });
    online = false;
    await retrying.catalogView?.();
    online = true;
    assert.equal((await retrying.catalogView?.())?.fresh, true);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a kept catalog older than the high-water mark is never served", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-offline-"));
  try {
    const store = createFileConnectorInstallStore(dataDir);
    let online = true;
    const service = createConnectorInstallService({
      catalogTtlMs: 0,
      catalogLoader: async () => {
        if (!online) throw new TypeError("fetch failed");
        return { entries: [entry], generatedAt: "2026-11-01T00:00:00Z" };
      },
      catalogRetryQuietMs: 60_000,
      dataDir,
      registerManifest: () => Promise.resolve(),
      store,
    });
    await service.catalogView?.();
    online = false;
    assert.equal((await service.catalogView?.())?.fresh, false);
    // A newer catalog was accepted elsewhere (shared store) or the process stopped
    // between recording the mark and keeping the list: the kept list is now a rollback.
    await store.setCatalogHighWater("2026-11-02T00:00:00Z");
    await assert.rejects(() => service.catalogView?.() ?? Promise.resolve(), /fetch failed/);
    const restarted = offlineCatalogService(dataDir, async () => {
      throw new TypeError("fetch failed");
    });
    await assert.rejects(() => restarted.catalogView?.() ?? Promise.resolve(), /fetch failed/);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a kept catalog preserves the rollback floor when its high-water write fails", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-mark-failure-"));
  try {
    const store = createFileConnectorInstallStore(dataDir);
    const markA = "2026-11-01T00:00:00Z";
    const markB = "2026-11-03T00:00:00Z";
    const replacement = { ...entry, version: "1.1.0", digest: `sha256:${"c".repeat(64)}` };
    let next: ConnectorCatalogSnapshot | Error = { entries: [entry], generatedAt: markA };
    let failMark = false;
    const service = createConnectorInstallService({
      catalogTtlMs: 0,
      catalogLoader: async () => {
        if (next instanceof Error) throw next;
        return next;
      },
      catalogRetryQuietMs: 0,
      dataDir,
      registerManifest: () => Promise.resolve(),
      store: {
        ...store,
        async setCatalogHighWater(value) {
          if (failMark) {
            failMark = false;
            throw new Error("mark write failed");
          }
          await store.setCatalogHighWater(value);
        },
      },
    });
    await service.catalog();
    next = { entries: [replacement], generatedAt: markB };
    failMark = true;
    await assert.rejects(() => service.catalog(), /mark write failed/);
    assert.equal(await store.getCatalogHighWater(), markA);
    next = new TypeError("fetch failed");
    const offline = await service.catalogView?.();
    assert.equal(offline?.fresh, false);
    assert.deepEqual(offline?.entries, [replacement]);
    next = { entries: [entry], generatedAt: "2026-11-02T00:00:00Z" };
    await assert.rejects(() => service.catalog(), RE_ROLLBACK);
    assert.equal(await store.getCatalogHighWater(), markA);
    for (const generatedAt of [markB, "2026-11-04T00:00:00Z"]) {
      next = { entries: [replacement], generatedAt };
      assert.equal((await service.catalogView?.())?.fresh, true);
      assert.equal(await store.getCatalogHighWater(), generatedAt);
    }
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("an undated catalog cannot replace a dated rollback floor or kept snapshot", async () => {
  for (const undated of [[entry], { entries: [entry] }]) {
    const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-undated-floor-"));
    try {
      const store = createFileConnectorInstallStore(dataDir);
      const mark = "2026-11-03T00:00:00Z";
      let next: readonly ConnectorCatalogEntry[] | ConnectorCatalogSnapshot = { entries: [entry], generatedAt: mark };
      const service = createConnectorInstallService({
        catalogTtlMs: 0,
        catalogLoader: async () => next,
        dataDir,
        registerManifest: () => Promise.resolve(),
        store,
      });
      await service.catalog();
      const snapshotPath = join(dataDir, "connector-catalog-snapshot.json");
      const kept = readFileSync(snapshotPath, "utf8");
      next = undated;
      await assert.rejects(() => service.catalog(), RE_ROLLBACK);
      assert.equal(await store.getCatalogHighWater(), mark);
      assert.equal(readFileSync(snapshotPath, "utf8"), kept);
      next = { entries: [entry], generatedAt: "2026-11-02T00:00:00Z" };
      await assert.rejects(() => service.catalog(), RE_ROLLBACK);
      assert.equal(await store.getCatalogHighWater(), mark);
      assert.equal(readFileSync(snapshotPath, "utf8"), kept);
    } finally {
      rmSync(dataDir, { force: true, recursive: true });
    }
  }
});

test("an invalid kept file or timestamp cannot raise the refresh rollback floor", async () => {
  for (const invalid of [
    { entries: [entry], generated_at: "not a date" },
    { entries: [{ ...entry, digest: "invalid" }], generated_at: "2026-11-03T00:00:00Z" },
  ]) {
    const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-invalid-floor-"));
    try {
      const store = createFileConnectorInstallStore(dataDir);
      await store.setCatalogHighWater("2026-11-01T00:00:00Z");
      writeFileSync(join(dataDir, "connector-catalog-snapshot.json"), JSON.stringify({
        ...invalid,
        fetched_at: "2026-11-03T00:00:00Z",
        schema: 1,
      }));
      const service = createConnectorInstallService({
        catalogTtlMs: 0,
        catalogLoader: async () => ({ entries: [entry], generatedAt: "2026-11-02T00:00:00Z" }),
        dataDir,
        registerManifest: () => Promise.resolve(),
        store,
      });
      assert.equal((await service.catalogView?.())?.fresh, true);
      assert.equal(await store.getCatalogHighWater(), "2026-11-02T00:00:00Z");
    } finally {
      rmSync(dataDir, { force: true, recursive: true });
    }
  }
});

test("a kept catalog never lowers the high-water mark and a fresh fetch replaces it", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-offline-"));
  try {
    const store = createFileConnectorInstallStore(dataDir);
    let next: ConnectorCatalogSnapshot | Error = { entries: [entry], generatedAt: "2026-11-02T00:00:00Z" };
    const service = createConnectorInstallService({
      catalogTtlMs: 0,
      catalogLoader: async () => {
        if (next instanceof Error) throw next;
        return next;
      },
      catalogRetryQuietMs: 0,
      dataDir,
      registerManifest: () => Promise.resolve(),
      store,
    });
    await service.catalogView?.();
    assert.equal(await store.getCatalogHighWater(), "2026-11-02T00:00:00Z");
    next = new TypeError("fetch failed");
    await service.catalogView?.();
    assert.equal(await store.getCatalogHighWater(), "2026-11-02T00:00:00Z");
    next = { entries: [entry], generatedAt: "2026-11-01T00:00:00Z" };
    await assert.rejects(() => service.catalogView?.() ?? Promise.resolve(), RE_ROLLBACK);
    assert.equal(await store.getCatalogHighWater(), "2026-11-02T00:00:00Z");
    const replacement = { ...entry, version: "1.1.0", digest: `sha256:${"c".repeat(64)}` };
    next = { entries: [replacement], generatedAt: "2026-11-03T00:00:00Z" };
    assert.equal((await service.catalogView?.())?.fresh, true);
    next = new TypeError("fetch failed");
    assert.deepEqual((await service.catalogView?.())?.entries, [replacement]);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});


for (const concurrentRead of [false, true]) {
  test(`fresh-required install retries a slow kept-catalog read (concurrent=${concurrentRead})`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pdpp-fresh-install-"));
    try {
      let slow = false;
      let boundedStarted!: () => void;
      const started = new Promise<void>((resolve) => { boundedStarted = resolve; });
      const contexts: boolean[] = [];
      const service = createConnectorInstallService({
        catalogTtlMs: 0, catalogFallbackWaitMs: 10, dataDir,
        store: createFileConnectorInstallStore(dataDir),
        catalogLoader: async (context) => {
          contexts.push(context!.bounded);
          if (slow && context!.bounded) {
            boundedStarted();
            return await new Promise<never>(() => {});
          }
          return [entry];
        },
        installArtifact: (root) => { writeFixture(root); },
        registerManifest: async () => {},
      });
      await service.catalogView!();
      slow = true;
      const read = concurrentRead ? service.catalogView!() : null;
      if (concurrentRead) await started;
      const installed = await service.install(entry.connector_id, entry.digest);
      await read;
      assert.equal(installed.digest, entry.digest);
      assert.deepEqual(contexts, concurrentRead ? [true, true, false] : [true, false]);
    } finally { rmSync(dataDir, { force: true, recursive: true }); }
  });
}

test("restore transitions notify list readers while another restore remains pending", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-restore-list-"));
  let releaseFirst: () => void = () => {};
  let releaseSecond: () => void = () => {};
  let firstStarted: () => void = () => {};
  let secondStarted: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const firstReady = new Promise<void>((resolve) => { firstStarted = resolve; });
  const secondReady = new Promise<void>((resolve) => { secondStarted = resolve; });
  const first = { ...entry, latest: true };
  const second = { ...first, connector_id: "second", connector_key: "second" };
  const snapshots: boolean[][] = [];
  const service = createConnectorInstallService({
    dataDir, store: createFileConnectorInstallStore(dataDir),
    catalogLoader: async () => [first, second],
    registerManifest: async () => {},
    installArtifact: async (_root, selected) => {
      if (selected.connector_id === "github") { firstStarted(); await firstGate; }
      else { secondStarted(); await secondGate; }
      throw Error("offline");
    },
  });
  try {
    const work = service.reconcileMissingInstalls!(["github", "second"], () => {}, undefined, () => {
      snapshots.push([!!service.isConnectorRestorePending?.("github"), !!service.isConnectorRestorePending?.("second")]);
    });
    try {
      await firstReady;
      assert.deepEqual(snapshots.at(-1), [true, true]);
      releaseFirst();
      await secondReady;
      assert.deepEqual(snapshots.at(-1), [false, true]);
    } finally {
      releaseFirst(); releaseSecond(); await work;
    }
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("the catalog route retains an offline result after it is delivered", async (t) => {
  type Handler = (req: { query?: Record<string, unknown> }, res: { status: (value: number) => unknown; json: (value: unknown) => unknown }) => Promise<void>;
  const routes = new Map<string, Handler>();
  const app = { get(path: string, ...args: unknown[]) { routes.set(path, args.at(-1) as Handler); return this; }, post() { return this; } };
  let rejectRead!: (error: Error) => void;
  const read = new Promise<ConnectorCatalogView>((_, reject) => { rejectRead = reject; });
  let releases = 0;
  let retained = false;
  let status = 200;
  mountOwnerConnectorInstall(app as never, {
    readinessResolver: unusedReadinessResolver,
    requireOwner: () => undefined,
    requireToken: () => undefined,
    handleError: () => assert.fail("unexpected error"),
    pdppError: (_res: unknown, code: number) => { status = code; },
    service: {
      catalogView: (options: { retainUntilObserved?: boolean }) => { retained = options.retainUntilObserved === true; return read; },
      releaseCatalogView: (released: Promise<ConnectorCatalogView>) => { assert.equal(released, read); releases += 1; },
    },
  } as never);
  const res = { status(value: number) { status = value; return res; }, json() { return res; } };
  const handler = routes.get("/v1/owner/connector-install/catalog");
  assert.ok(handler);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = handler({ query: { bounded: "1" } }, res);
  t.mock.timers.tick(5000);
  await first;
  assert.equal(status, 202);
  assert.equal(retained, true);
  assert.equal(releases, 0);
  rejectRead(Object.assign(new Error("offline"), { name: "OciRegistryError", reason: "unverifiable" }));
  await handler({ query: { bounded: "1" } }, res);
  assert.equal(status, 503);
  assert.equal(releases, 0);
});

test("a successful background catalog replaces a held offline result", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-held-"));
  let finish!: (entries: readonly ConnectorCatalogEntry[]) => void;
  const service = createConnectorInstallService({ dataDir, store: createFileConnectorInstallStore(dataDir), catalogTtlMs: 60_000, registerManifest: async () => undefined, catalogLoader: () => new Promise(done => { finish = done; }) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.ok(service.resolveManifestFromCatalog);
    assert.ok(service.catalogView);
    const background = service.resolveManifestFromCatalog("github");
    await new Promise(done => setImmediate(done));
    const held = service.catalogView({ retainUntilObserved: true });
    const rejected = assert.rejects(held, isRegistryUnreachable);
    t.mock.timers.tick(10_000);
    await rejected;
    finish([]);
    await background;
    assert.equal((await service.catalogView({ retainUntilObserved: true })).fresh, true);
    assert.equal((await service.catalogView({ retainUntilObserved: true })).fresh, true);
  } finally { rmSync(dataDir, { force: true, recursive: true }); }
});

test("an offline catalog result stays for thirty seconds or until an explicit retry", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-hold-"));
  let starts = 0;
  const service = offlineCatalogService(dataDir, () => { starts += 1; return Promise.reject(new TypeError("fetch failed")); });
  assert.ok(service.catalogView);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  try {
    await assert.rejects(service.catalogView({ retainUntilObserved: true }), isRegistryUnreachable);
    t.mock.timers.tick(29_999);
    await assert.rejects(service.catalogView({ retainUntilObserved: true }), isRegistryUnreachable);
    assert.equal(starts, 1);
    t.mock.timers.tick(1);
    await assert.rejects(service.catalogView({ retainUntilObserved: true }), isRegistryUnreachable);
    assert.equal(starts, 2);
    await assert.rejects(service.catalogView({ retainUntilObserved: true, retryToken: "retry-one" }), isRegistryUnreachable);
    assert.equal(starts, 3);
    await assert.rejects(service.catalogView({ retainUntilObserved: true, retryToken: "retry-one" }), isRegistryUnreachable);
    assert.equal(starts, 3);
  } finally { rmSync(dataDir, { force: true, recursive: true }); }
});

test("with the switch on, a release in development is offered where this installation provides what it requires", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-add-development-"));
  const saved = { container: process.env.PDPP_FORCE_CONTAINER, data: process.env.PDPP_DATA_DIR, home: process.env.HOME };
  process.env.PDPP_DATA_DIR = dataDir;
  process.env.PDPP_FORCE_CONTAINER = "1";
  // The switch is saved in the account's home: never read or write the real one.
  process.env.HOME = dataDir;
  const required = { required: true };
  const release = (bindings: Record<string, unknown>, setup_modality: string | null = null) => ({ bindings, setup_modality, tier: "development" });
  try {
    for (const [supplied, row] of [
      [true, release({ browser: required, network: required })],
      [true, release({ filesystem: required, network: { required: false } }, "manual_or_upload")],
      [false, release({ filesystem: required })],
      [false, release({ desktop_session: required })],
      [false, release({ "invented.example/thing": required })],
      [false, release({ invented: required })],
    ] as const) {
      assert.equal(installationSupplies(row), supplied, JSON.stringify(row.bindings));
    }
    process.env.PDPP_FORCE_CONTAINER = "0";
    if (!existsSync("/.dockerenv")) assert.equal(installationSupplies(release({ filesystem: required })), true);

    const service = createConnectorInstallService({
      catalogLoader: async () => [{ ...entry, bindings: { network: required }, latest: true, tier: "development" }],
      dataDir,
      installArtifact: (root) => writeFixture(root),
      registerManifest: async () => undefined,
      store: createFileConnectorInstallStore(dataDir),
    });
    type Route = (req: { body?: object; query?: object }, res: { json: (value: unknown) => void; status: (code: number) => unknown }) => Promise<void>;
    const routes = new Map<string, Route>();
    let answer: { data?: { runs_here?: boolean }[] } = {};
    let status = 0;
    const app = { get: (path: string, ...args: unknown[]) => { routes.set(path, args.at(-1) as Route); }, post: (path: string, ...args: unknown[]) => { routes.set(path, args.at(-1) as Route); } };
    mountOwnerConnectorInstall(app as never, {
      handleError: (_res, error) => { throw error; },
      pdppError: (_res, httpStatus) => { status = httpStatus; },
      readinessResolver: unusedReadinessResolver,
      callerIsAdmin: async () => true, requireAdmin: () => undefined, requirePerson: () => undefined, requireOwner: () => undefined,
      requireToken: () => undefined,
      service,
    });
    const res = { json: (value: unknown) => { answer = value as typeof answer; }, status(code: number) { status = code; return this; } };
    const listed = async () => {
      const path = [...routes.keys()].find((key) => key.endsWith("/connector-install/catalog"));
      assert.ok(path, [...routes.keys()].join(" "));
      await routes.get(path)?.({ query: {} }, res);
      return answer.data?.[0]?.runs_here;
    };
    const add = async () => {
      status = 0;
      await routes.get("/v1/owner/connector-install/install-for-add")?.({ body: { connector_id: "github", digest } }, res);
      return status;
    };
    assert.equal(await listed(), undefined, "switch off: nothing changes");
    assert.equal(await add(), 409);
    await createEarlyFeatureStore().save({ enabled: true, feature: "developmentSources" });
    assert.equal(await listed(), true);
    assert.equal(await add(), 201);
  } finally {
    for (const [name, value] of [["PDPP_FORCE_CONTAINER", saved.container], ["PDPP_DATA_DIR", saved.data], ["HOME", saved.home]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dataDir, { force: true, recursive: true });
  }
});
