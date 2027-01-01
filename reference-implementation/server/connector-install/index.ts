// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Verified OCI connector installation.
 *
 * Artifact identity lives here, never in connector_instances.source_binding_json:
 * that field identifies an owner's connection, while this module identifies the
 * executable bytes shared by all connections for a connector.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { declaredRecordIdentityGeneration } from "../record-identity-generation.ts";
import { crashPoint } from "../crash-point.ts";
import { withoutAppReadScope } from "../app-read-scope.ts";
import { currentConnectorInstallId } from "../connector-id-rename-migration.ts";
import { assertCurrentStorageGeneration, currentStorageGeneration } from "../storage-generation.ts";
import { canonicalConnectorKey } from "../connector-key.ts";
import { BindingDeclarationError, parseManifestJsonText } from "../../runtime/binding-declarations.ts";
import { deepFreezeJson, snapshotSourceDeclaration } from "../source-declaration.ts";
import {
  assertConnectorLifecycleAvailable,
  clearConnectorLifecycleUninstalled,
  isConnectorLifecycleUninstalled,
  markConnectorLifecycleUninstalled,
  migrateConnectorLifecycleUninstallMarkers,
  withConnectorLifecycleLock,
} from "../connector-lifecycle-lock.ts";
import {
  assertNoSymlinkBelowDataDir,
  deleteConnectorUninstallJournal,
  listConnectorUninstallJournalIds,
  reconcileConnectorUninstallJournal,
  writeConnectorUninstallJournal,
  type ConnectorUninstallRootMove,
} from "../connector-uninstall-journal.ts";
import { leaveAddedStreamsOff } from "./manifest-registration.ts";
import { ConnectorInstanceAdmissionError } from "../connector-instance-write-coordinator.ts";
import { ConfigStaleWriteError } from "../stores/connector-instance-config-store.ts";
import { classifyUpdate, type UpdateVerdict } from "./update-classifier.ts";
import { ADD_RELEASE_CHANGED, ADD_RELEASE_NOT_OFFERED, holdAppliesTo, isAddInstallTarget, UPDATE_RELEASE_CHANGED } from "./add-install-policy.ts";
import { developmentOffer } from "./development-offer.ts";
import {
  AutoUpdateStateUnreadableError,
  createAutoUpdateStateStore,
  heldUpdate,
  isSkippedDigest,
  type AutoUpdateStateStore,
  type ConnectorAutoUpdateState,
  type SwapIntent,
} from "./auto-update-state.ts";
import { acquireDirectoryLock, type DirectoryLock } from "./directory-lock.ts";
import {
  checkConfinedFile,
  createFileLocalConnectorSourceStore,
  inspectActiveLocalConnectorSource,
  type LocalConnectorSourceRecord,
  type LocalConnectorSourceStore,
  readConfinedFile,
} from "./local-source.ts";
import { ConnectorDownloadRefused, type DownloadRefusalCode, downloadOperation, registryFetch } from "./registry-fetch.ts";
import { nowIso } from "../utc-timestamp.ts";

const CORE_MODULE = "@opendatalabs/data-connectors-tools/installer-core";
const MAX_CONFIG_BYTES = 1024 * 1024;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const CONNECTOR_ID = /^[a-z0-9][a-z0-9-]*$/;
const SOURCE_DECLARATION_PATH = "source-declaration.json";
const MANIFEST_REQUEST = /\/manifests\/(sha256:[0-9a-f]{64})$/;
const BLOB_REQUEST = /\/blobs\/(sha256:[0-9a-f]{64})$/;

export interface ConnectorInstallRecord {
  readonly activatedAt: string;
  readonly bindings: Readonly<Record<string, unknown>>;
  readonly configDigest: string;
  readonly connectorId: string;
  readonly digest: string;
  readonly entrypointPath: string;
  readonly entrypointSha256: string;
  readonly manifest: Record<string, unknown>;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly provenancePath: string;
  readonly provenanceSha256: string;
  /**
   * Digest of the verified `source-declaration.json` sidecar. Absent on legacy records: those keep their
   * retained registry identity, and their sidecar bytes are never read as trusted.
   */
  readonly sourceDeclarationSha256?: string;
  readonly registry: "ghcr.io";
  readonly repository: string;
  readonly root: string;
  readonly tier: string | null;
  readonly version: string | null;
}

export interface ConnectorCatalogEntry {
  readonly bindings?: Readonly<Record<string, unknown>>;
  readonly catalog_connector_id?: string;
  readonly config_digest?: string;
  /** The safe operational key used by the RI route and install path. */
  readonly connector_id: string;
  readonly connector_key: string;
  readonly digest: string;
  readonly display_name?: string;
  readonly latest?: boolean;
  readonly published_at?: string;
  readonly setup_modality?: string | null;
  readonly tier?: string;
  readonly version?: string;
}

export interface ConnectorCatalogSnapshot {
  readonly entries: readonly ConnectorCatalogEntry[];
  readonly generatedAt?: string;
}

/** The same published target used by the owner install action. */
export function connectorCatalogInstallTarget(
  entries: readonly ConnectorCatalogEntry[],
  connectorId: string
): ConnectorCatalogEntry | undefined {
  return entries.find((entry) => entry.connector_id === connectorId && entry.latest === true);
}

/** The catalog as served: `fresh` is false when it is the kept copy of an earlier verified fetch. */
export interface ConnectorCatalogView {
  readonly entries: readonly ConnectorCatalogEntry[];
  readonly fetchedAt: string | null;
  readonly fresh: boolean;
  /** Why the last refresh was stopped, when one of the download checks stopped it. */
  readonly refused?: DownloadRefusalCode;
}

/**
 * How long one refresh may take before a kept catalog is served instead.
 * Comparable clients fall back after one failed attempt of 5-60 s, 30 s typical
 * (Home Assistant, HACS, Homebrew, apt, dnf); divan/software-supply-chain/
 * when-a-remote-add-on-registry-is-unreachable-shipping-clients-keep-the-last-good-local-catalog-...
 * Limits a refresh when a kept catalog exists; installs keep the full retry ladder.
 */
export const CATALOG_FALLBACK_WAIT_MS = 12_000;
const CATALOG_OFFER_WAIT_MS = 10_000;
const CATALOG_FAILURE_HOLD_MS = 30_000;

/**
 * After a refresh fails to reach the registry, serve the kept catalog at once
 * for this long instead of waiting again on every read (the clients above
 * refresh on a schedule, not on every page view).
 */
export const CATALOG_RETRY_QUIET_MS = 60_000;

const CATALOG_SNAPSHOT_FILE = "connector-catalog-snapshot.json";

interface InstallerCore {
  DEFAULT_OCI_SIGSTORE_CERTIFICATE_IDENTITY: string;
  fetchCatalog: (options: Record<string, unknown>) => Promise<unknown>;
  fetchResolvedArtifact: (
    source: null,
    entry: Record<string, unknown>,
    options: Record<string, unknown>
  ) => Promise<unknown>;
  installFromLock: (options: Record<string, unknown> & { source: null }) => Promise<unknown>;
}

export interface ConnectorInstallStore {
  activate: (record: ConnectorInstallRecord) => Promise<void>;
  readonly dataDir?: string;
  deactivate: (connectorId: string) => Promise<void>;
  deactivateAndRemoveActivation?: (connectorId: string) => Promise<void>;
  getActive: (connectorId: string) => Promise<ConnectorInstallRecord | null>;
  getCatalogHighWater: () => Promise<string | null>;
  listActive: () => Promise<readonly ConnectorInstallRecord[]>;
  setCatalogHighWater: (value: string) => Promise<void>;
}

export async function reconcileConnectorUninstalls(
  dataDir: string,
  store: ConnectorInstallStore,
  removeActivation: (connectorId: string) => Promise<void>
): Promise<void> {
  migrateConnectorLifecycleUninstallMarkers(dataDir);
  for (const connectorId of listConnectorUninstallJournalIds(dataDir)) {
    await withConnectorLifecycleLock(dataDir, connectorId, async () => {
      const result = await reconcileConnectorUninstallJournal(dataDir, connectorId, {
        clearUninstalledMarker: (id) => clearConnectorLifecycleUninstalled(dataDir, id),
        cleanupActivation: async (id) => {
          await store.deactivate(id);
          await removeActivation(id);
        },
        getActive: (id) => store.getActive(id),
        restoreActive: (record) => store.activate(record),
      });
      if (result.status === "cleaned") {
        return;
      }
      if (!(await store.getActive(connectorId))) {
        await store.deactivate(connectorId);
        await removeActivation(connectorId);
      } else {
        clearConnectorLifecycleUninstalled(dataDir, connectorId);
      }
    });
  }
}

export type ActiveConnectorInspection =
  | { readonly status: "none" }
  | {
      readonly status: "active";
      readonly record: ConnectorInstallRecord;
      readonly path: string;
    }
  | { readonly status: "invalid"; readonly reason: string };

/** A durable, file-local store. PDPP_DATA_DIR is a persistent volume in production. */
export function createFileConnectorInstallStore(
  dataDir = process.env.PDPP_DATA_DIR || join(process.cwd(), "data")
): ConnectorInstallStore {
  const statePath = join(dataDir, "connector-install-state.json");
  const read = (): Record<string, ConnectorInstallRecord> => {
    if (!existsSync(statePath)) {
      return {};
    }
    const value: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    return value && typeof value === "object" ? (value as Record<string, ConnectorInstallRecord>) : {};
  };
  return {
    activate(record) {
      mkdirSync(dataDir, { recursive: true });
      const next = { ...read(), [record.connectorId]: record };
      const temp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      renameSync(temp, statePath);
      return Promise.resolve();
    },
    dataDir,
    deactivate(connectorId) {
      if (!existsSync(statePath)) {
        return Promise.resolve();
      }
      mkdirSync(dataDir, { recursive: true });
      const next = { ...read() };
      delete next[connectorId];
      const temp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      renameSync(temp, statePath);
      return Promise.resolve();
    },
    getActive(connectorId) {
      return Promise.resolve(read()[connectorId] ?? null);
    },
    getCatalogHighWater() {
      const path = join(dataDir, "connector-install-catalog-high-water");
      return Promise.resolve(existsSync(path) ? readFileSync(path, "utf8").trim() || null : null);
    },
    listActive() {
      return Promise.resolve(Object.values(read()).sort((a, b) => a.connectorId.localeCompare(b.connectorId)));
    },
    setCatalogHighWater(value) {
      mkdirSync(dataDir, { recursive: true });
      const path = join(dataDir, "connector-install-catalog-high-water");
      const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temp, `${value}\n`, { mode: 0o600 });
      renameSync(temp, path);
      return Promise.resolve();
    },
  };
}

interface InstallRow {
  readonly record_json: string;
}
interface HighWaterRow {
  readonly catalog_high_water: string | null;
}

/** The production durable store. Startup schemas create these same tables. */
export function createConnectorInstallStore(): ConnectorInstallStore {
  const preloadDir = process.env.PDPP_CONNECTOR_PRELOAD_DIR?.trim();
  if (preloadDir) {
    return createFileConnectorInstallStore(preloadDir);
  }
  const dataDir = process.env.PDPP_DATA_DIR || join(process.cwd(), "data");
  const sqlite = async () => {
    const db = await import("../../lib/db.ts");
    db.execDynamicSqlAcknowledged(
      "CREATE TABLE IF NOT EXISTS connector_installs (connector_id TEXT PRIMARY KEY, record_json TEXT NOT NULL, updated_at TEXT NOT NULL)"
    );
    db.execDynamicSqlAcknowledged(
      "CREATE TABLE IF NOT EXISTS connector_install_catalog_state (id INTEGER PRIMARY KEY CHECK (id = 1), catalog_high_water TEXT NOT NULL)"
    );
    return db;
  };
  const postgres = () => import("../postgres-storage.ts");
  const parse = (row: InstallRow | undefined): ConnectorInstallRecord | null =>
    row ? (JSON.parse(row.record_json) as ConnectorInstallRecord) : null;
  return {
    async activate(record) {
      const value = JSON.stringify(record);
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        await pg.postgresQuery(
          "INSERT INTO connector_installs(connector_id, record_json, updated_at) VALUES ($1, $2, $3) ON CONFLICT(connector_id) DO UPDATE SET record_json = EXCLUDED.record_json, updated_at = EXCLUDED.updated_at",
          [record.connectorId, value, nowIso()]
        );
        return;
      }
      (await sqlite()).execDynamicSqlAcknowledged(
        `INSERT INTO connector_installs(connector_id, record_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(connector_id) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at`,
        [record.connectorId, value, nowIso()]
      );
    },
    dataDir,
    async deactivate(connectorId) {
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        await pg.postgresQuery("DELETE FROM connector_installs WHERE connector_id = $1", [connectorId]);
        return;
      }
      (await sqlite()).execDynamicSqlAcknowledged("DELETE FROM connector_installs WHERE connector_id = ?", [
        connectorId,
      ]);
    },
    async deactivateAndRemoveActivation(connectorId) {
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        await pg.withPostgresTransaction(async (client) => {
          await client.query("DELETE FROM connector_installs WHERE connector_id = $1", [connectorId]);
          await client.query("DELETE FROM connector_activations WHERE connector_id = $1", [connectorId]);
        });
        return;
      }
      const db = await sqlite();
      db.writeTransaction(() => {
        db.execDynamicSqlAcknowledged("DELETE FROM connector_installs WHERE connector_id = ?", [connectorId]);
        db.execDynamicSqlAcknowledged("DELETE FROM connector_activations WHERE connector_id = ?", [connectorId]);
      });
    },
    async getActive(connectorId) {
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        return parse(
          (
            await pg.postgresQuery<InstallRow>("SELECT record_json FROM connector_installs WHERE connector_id = $1", [
              connectorId,
            ])
          ).rows[0]
        );
      }
      const db = await sqlite();
      return parse(
        [
          ...db.iterateDynamicSqlAcknowledged<InstallRow>(
            "SELECT record_json FROM connector_installs WHERE connector_id = ?",
            [connectorId]
          ),
        ].at(0)
      );
    },
    async getCatalogHighWater() {
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        return (
          (
            await pg.postgresQuery<HighWaterRow>(
              "SELECT catalog_high_water FROM connector_install_catalog_state WHERE id = 1"
            )
          ).rows[0]?.catalog_high_water ?? null
        );
      }
      const db = await sqlite();
      return (
        [
          ...db.iterateDynamicSqlAcknowledged<HighWaterRow>(
            "SELECT catalog_high_water FROM connector_install_catalog_state WHERE id = 1"
          ),
        ].at(0)?.catalog_high_water ?? null
      );
    },
    async listActive() {
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        return (
          await pg.postgresQuery<InstallRow>("SELECT record_json FROM connector_installs ORDER BY connector_id")
        ).rows
          .map(parse)
          .filter((row): row is ConnectorInstallRecord => row !== null);
      }
      // Read-only: owner summary GETs list installs and must stay write-free,
      // so this path never runs the CREATE TABLE in `sqlite()`. A missing
      // table means nothing was ever installed.
      const db = await import("../../lib/db.ts");
      const tableExists =
        [
          ...db.iterateDynamicSqlAcknowledged<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'connector_installs'"
          ),
        ].length > 0;
      if (!tableExists) {
        return [];
      }
      return [
        ...db.iterateDynamicSqlAcknowledged<InstallRow>(
          "SELECT record_json FROM connector_installs ORDER BY connector_id"
        ),
      ]
        .map(parse)
        .filter((row): row is ConnectorInstallRecord => row !== null);
    },
    async setCatalogHighWater(value) {
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        await pg.postgresQuery(
          "INSERT INTO connector_install_catalog_state(id, catalog_high_water) VALUES (1, $1) ON CONFLICT(id) DO UPDATE SET catalog_high_water = EXCLUDED.catalog_high_water",
          [value]
        );
        return;
      }
      (await sqlite()).execDynamicSqlAcknowledged(
        "INSERT INTO connector_install_catalog_state(id, catalog_high_water) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET catalog_high_water = excluded.catalog_high_water",
        [value]
      );
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalManifestKey(manifest: Record<string, unknown>): string | null {
  const connectorKey = manifest.connector_key;
  const connectorId = manifest.connector_id;
  let raw: string | null = null;
  if (typeof connectorKey === "string") {
    raw = connectorKey;
  } else if (typeof connectorId === "string") {
    raw = connectorId;
  }
  return raw ? (canonicalConnectorKey(raw) ?? raw) : null;
}

/**
 * The folder that holds one installed release. Every place that builds or compares this path asks here.
 *
 * It is named after the digest, `sha256:<hex>`. Windows refuses a colon in a name, so there it is `sha256-<hex>`.
 * Other systems keep the colon: a stored install is accepted only at this exact path.
 */
export function installedReleaseRoot(
  dataDir: string,
  connectorId: string,
  digest: string,
  platform: NodeJS.Platform = process.platform
): string {
  return resolve(dataDir, "connectors", connectorId, platform === "win32" ? digest.replace(":", "-") : digest);
}

function removePublishedRootSafely(root: string, dataDir: string, connectorId: string, digest: string): void {
  const expectedRoot = installedReleaseRoot(dataDir, connectorId, digest);
  if (resolve(root) !== expectedRoot) {
    return;
  }
  try {
    assertNoSymlinkBelowDataDir(dataDir, root);
    rmSync(root, { force: true, recursive: true });
  } catch {
    // Never follow a path that became symlinked while compensating a failed install.
  }
}

function assertStoredRecordMetadata(active: ConnectorInstallRecord): void {
  if (
    !(CONNECTOR_ID.test(active.connectorId) && DIGEST.test(active.digest) && DIGEST.test(active.configDigest)) ||
    active.registry !== "ghcr.io" ||
    active.repository !== `pdp-connect/connector/${active.connectorId}` ||
    active.manifestPath !== "profile/collection-profile.json" ||
    active.entrypointPath !== "dist/collection-profile.mjs" ||
    active.provenancePath !== "provenance.json" ||
    (active.sourceDeclarationSha256 !== undefined && !DIGEST.test(active.sourceDeclarationSha256))
  ) {
    throw new Error("Active connector record is invalid.");
  }
}

function readVerifiedStoredFile(root: string, path: string, expected: string, maxBytes?: number): Buffer {
  const file = confinedFile(root, path);
  const refusal = "Active connector bytes failed integrity verification.";
  if (!(file && DIGEST.test(expected))) throw new Error(refusal);
  const bytes = maxBytes === undefined ? readFileSync(file)
    : readConfinedFile(checkConfinedFile(root, path, "Active connector metadata"), maxBytes, refusal);
  if (sha256(bytes) !== expected) {
    throw new Error(refusal);
  }
  return bytes;
}

function acquireInstallLock(dataDir: string): DirectoryLock {
  return acquireDirectoryLock(dataDir, ".connector-install.lock", "Another connector installation is in progress.");
}

function acquireCatalogStateLock(dataDir: string): () => void {
  return acquireDirectoryLock(dataDir, ".connector-catalog.lock", "Another connector catalog refresh is in progress.")
    .release;
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function confinedFile(root: string, path: string): string | null {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    return null;
  }
  try {
    const realRoot = realpathSync(root);
    const candidate = resolve(realRoot, path);
    if (candidate !== realRoot && !candidate.startsWith(`${realRoot}/`)) {
      if (sep === "/" || !candidate.startsWith(`${realRoot}${sep}`)) {
        throw new Error("Path escapes its root.");
      }
    }
    let current = realRoot;
    for (const part of path.split("/")) {
      current = join(current, part);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        return null;
      }
      if (current !== candidate && !stat.isDirectory()) {
        return null;
      }
    }
    if (!lstatSync(candidate).isFile()) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export async function inspectActiveConnector(
  store: ConnectorInstallStore,
  connectorId: string
): Promise<ActiveConnectorInspection> {
  let active: ConnectorInstallRecord | null;
  try {
    active = await store.getActive(connectorId);
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : String(error),
      status: "invalid",
    };
  }
  if (!active) {
    return { status: "none" };
  }
  return verifyActiveConnector(store, connectorId, active);
}

function verifyActiveConnector(
  store: ConnectorInstallStore,
  connectorId: string,
  active: ConnectorInstallRecord
): ActiveConnectorInspection {
  if (active.connectorId !== connectorId) {
    return { reason: "active connector id mismatch", status: "invalid" };
  }
  try {
    const verified = verifyStoredRecord(active.root, active, store.dataDir);
    const path = confinedFile(verified.root, verified.entrypointPath);
    if (!path) {
      return { reason: "active entrypoint path is invalid", status: "invalid" };
    }
    return { path, record: verified, status: "active" };
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : String(error),
      status: "invalid",
    };
  }
}

interface RememberedManifest {
  readonly manifest: Record<string, unknown>;
  /** The whole saved record as it was before the check, so a field that is added later counts too. */
  readonly record: string;
}

/** One entry for each connector and data folder. It outlives the stores, which are made for each request. */
const rememberedManifests = new Map<string, RememberedManifest>();

/**
 * The manifest of the active install for a page or a search, or null when there is none that verifies. The first call
 * makes the full check of `inspectActiveConnector`; later calls read the saved record and use what that check found as
 * long as the record is the same, without reading the files again.
 *
 * The saved digests fix the content of the manifest, so the answer is right for the record even if a file changed since.
 * It does NOT say that the files are still right: whatever starts a connector, or prepares its start, must use
 * `inspectActiveConnector`. The manifest is shared by all callers and frozen.
 */
export async function readActiveConnectorManifest(
  store: ConnectorInstallStore,
  connectorId: string
): Promise<Record<string, unknown> | null> {
  const key = JSON.stringify([connectorId, connectorDataDir(store.dataDir)]);
  let active: ConnectorInstallRecord | null;
  try {
    active = await store.getActive(connectorId);
  } catch {
    return null;
  }
  if (!active) {
    rememberedManifests.delete(key);
    return null;
  }
  const record = JSON.stringify(active);
  const remembered = rememberedManifests.get(key);
  if (remembered?.record === record) {
    return remembered.manifest;
  }
  rememberedManifests.delete(key);
  const inspected = verifyActiveConnector(store, connectorId, active);
  if (inspected.status !== "active") {
    return null;
  }
  const manifest = deepFreezeJson(inspected.record.manifest);
  rememberedManifests.set(key, { manifest, record });
  return manifest;
}

const connectorDataDir = (dataDir?: string): string =>
  resolve(dataDir ?? process.env.PDPP_DATA_DIR ?? join(process.cwd(), "data"));

/**
 * Every active install whose recorded bytes still verify, in store order.
 * A record that fails verification is reported, never returned, so a caller
 * that discovers profiles by manifest cannot read an unverified one.
 */
export async function listVerifiedActiveConnectors(store: ConnectorInstallStore): Promise<{
  readonly invalid: readonly {
    readonly connectorId: string;
    readonly reason: string;
  }[];
  readonly verified: readonly ConnectorInstallRecord[];
}> {
  const invalid: { connectorId: string; reason: string }[] = [];
  const verified: ConnectorInstallRecord[] = [];
  for (const record of await store.listActive()) {
    // biome-ignore lint/performance/noAwaitInLoops: Sequential keeps store order and bounds concurrent file hashing.
    const inspected = await inspectActiveConnector(store, record.connectorId);
    if (inspected.status === "active") {
      verified.push(inspected.record);
    } else if (inspected.status === "invalid") {
      invalid.push({
        connectorId: record.connectorId,
        reason: inspected.reason,
      });
    }
  }
  return { invalid, verified };
}

/**
 * The artifact a run would execute for this connector: a selected
 * developer-local source first (an invalid one blocks, there is no fallback),
 * then the installed active version, as the run path chooses between those two.
 * The run path has a third fallback, the built-in seed connectors; they are not
 * browser-bound connectors, so this inspection does not consider them. Both
 * kinds are re-verified against their recorded bytes. A store that throws is
 * not handled here: the caller decides what "could not inspect" means.
 */
export type SelectedConnectorArtifact =
  | { readonly status: "none" }
  | {
      readonly status: "active";
      readonly source: "installed" | "developer_local";
      readonly version: string | null;
      readonly digest: string | null;
      readonly manifest: Record<string, unknown>;
    }
  | { readonly status: "invalid"; readonly source: "installed" | "developer_local"; readonly reason: string };

export async function inspectSelectedConnectorArtifact(
  store: ConnectorInstallStore,
  localStore: LocalConnectorSourceStore,
  connectorId: string
): Promise<SelectedConnectorArtifact> {
  const local = await inspectActiveLocalConnectorSource(localStore, connectorId);
  if (local.status === "invalid") {
    return { reason: local.reason, source: "developer_local", status: "invalid" };
  }
  if (local.status === "active") {
    return {
      digest: local.record.entrypointSha256,
      manifest: local.record.manifest,
      source: "developer_local",
      status: "active",
      version: local.record.version,
    };
  }
  const installed = await inspectActiveConnector(store, connectorId);
  if (installed.status === "invalid") {
    return { reason: installed.reason, source: "installed", status: "invalid" };
  }
  if (installed.status === "active") {
    return {
      digest: installed.record.digest,
      manifest: installed.record.manifest,
      source: "installed",
      status: "active",
      version: installed.record.version,
    };
  }
  return { status: "none" };
}

/** Returns a runnable installed entrypoint only after every recorded byte check passes. */
export async function resolveActiveConnectorPath(
  store: ConnectorInstallStore,
  connectorId: string
): Promise<string | null> {
  const dataDir = store.dataDir;
  if (!dataDir) {
    const inspected = await inspectActiveConnector(store, connectorId);
    return inspected.status === "active" ? inspected.path : null;
  }
  return await withConnectorLifecycleLock(dataDir, connectorId, async () => {
    assertConnectorLifecycleAvailable(dataDir, connectorId);
    const inspected = await inspectActiveConnector(store, connectorId);
    return inspected.status === "active" ? inspected.path : null;
  });
}

/**
 * Parses a Collection Profile from the text on disk. A repeated object key is rejected, as on the HTTP and
 * local-source paths: `JSON.parse` alone keeps the last value and the repeat is gone before registration. The
 * error names no key or path, because the profile text is not trusted and an install error reaches the owner.
 */
function parseProfileText(text: string): unknown {
  try {
    return parseManifestJsonText(text);
  } catch (error) {
    if (error instanceof BindingDeclarationError) {
      throw new Error("Connector profile repeats an object key.", { cause: error });
    }
    throw new Error("Connector profile is not valid JSON.", { cause: error });
  }
}

function verifyStoredRecord(root: string, active: ConnectorInstallRecord, dataDir?: string): ConnectorInstallRecord {
  assertStoredRecordMetadata(active);
  const normalizedRoot = resolve(root);
  const expectedRoot = installedReleaseRoot(connectorDataDir(dataDir), active.connectorId, active.digest);
  if (normalizedRoot !== expectedRoot || resolve(active.root) !== normalizedRoot) {
    throw new Error("Active connector root is outside the connector data directory.");
  }
  assertNoSymlinkBelowDataDir(connectorDataDir(dataDir), normalizedRoot);
  const manifestBytes = readVerifiedStoredFile(
    normalizedRoot, active.manifestPath, active.manifestSha256, MAX_CONFIG_BYTES
  );
  readVerifiedStoredFile(normalizedRoot, active.entrypointPath, active.entrypointSha256);
  readVerifiedStoredFile(normalizedRoot, active.provenancePath, active.provenanceSha256);
  const manifest = parseProfileText(manifestBytes.toString("utf8")) as Record<string, unknown>;
  const manifestKey = canonicalManifestKey(manifest);
  if (manifestKey !== active.connectorId) {
    throw new Error("Active connector manifest identity does not match its record.");
  }
  return {
    ...active,
    manifest: withVerifiedSourceDeclaration(normalizedRoot, active.sourceDeclarationSha256, manifest),
    root: normalizedRoot,
  };
}

/**
 * Binds the verified Core source declaration to the profile manifest that registration reads. Only a
 * record that carries the sidecar digest may supply it, so a legacy record (no digest) keeps its
 * retained registry identity and its sidecar bytes are never trusted.
 */
function withVerifiedSourceDeclaration(
  root: string,
  declarationSha256: string | undefined,
  manifest: Record<string, unknown>
): Record<string, unknown> {
  if (declarationSha256 === undefined) {
    return manifest;
  }
  const file = confinedFile(root, SOURCE_DECLARATION_PATH);
  if (!file) {
    throw new Error("Active source declaration bytes failed integrity verification.");
  }
  const bytes = readConfinedFile(
    checkConfinedFile(root, SOURCE_DECLARATION_PATH, "Active source declaration"),
    MAX_CONFIG_BYTES, "Active source declaration bytes failed integrity verification."
  );
  if (sha256(bytes) !== declarationSha256) {
    throw new Error("Active source declaration bytes failed integrity verification.");
  }
  return withSourceDeclaration(manifest, bytes);
}

/** The profile manifest as this server holds it, bound to the declaration bytes its artifact carries. */
function withSourceDeclaration(manifest: Record<string, unknown>, bytes: Uint8Array): Record<string, unknown> {
  const declaration = snapshotSourceDeclaration(JSON.parse(Buffer.from(bytes).toString("utf8")));
  if (manifest.source_declaration !== undefined && !isDeepStrictEqual(manifest.source_declaration, declaration)) {
    throw new Error(
      "Connector profile embeds a source declaration that conflicts with the verified source declaration."
    );
  }
  return { ...manifest, source_declaration: declaration };
}

/**
 * The sidecar digest when a source declaration file is present; undefined only when it is genuinely absent
 * (ENOENT). Any other inspection error propagates: an unreadable sidecar is not a legacy root.
 */
function sourceDeclarationDigestOf(root: string): string | undefined {
  const path = join(root, SOURCE_DECLARATION_PATH);
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const file = confinedFile(root, SOURCE_DECLARATION_PATH);
  if (!file) {
    throw new Error("Verified source declaration is invalid.");
  }
  const bytes = readConfinedFile(
    checkConfinedFile(root, SOURCE_DECLARATION_PATH, "Verified source declaration"),
    MAX_CONFIG_BYTES, "Verified source declaration is invalid."
  );
  return sha256(bytes);
}

function assertCatalogEntry(entry: ConnectorCatalogEntry, connectorId: string, digest?: string): void {
  if (
    !(CONNECTOR_ID.test(connectorId) && CONNECTOR_ID.test(entry.connector_key)) ||
    entry.connector_id !== connectorId ||
    entry.connector_key !== connectorId
  ) {
    throw new Error("Catalog connector identity is invalid.");
  }
  if (
    entry.digest !== digest ||
    !DIGEST.test(entry.digest) ||
    (entry.config_digest !== undefined && !DIGEST.test(entry.config_digest))
  ) {
    throw new Error("Requested connector digest is not a verified catalog target.");
  }
}

/**
 * A pinned install must carry exactly the sidecar its installer core verified. Absence and any other digest are
 * refusals; no pinned digest means a legacy install, which accepts no sidecar check here.
 */
function assertPinnedSourceDeclaration(observed: string | undefined, pinned: string | undefined): void {
  if (pinned === undefined) {
    return;
  }
  if (!DIGEST.test(pinned)) {
    throw new Error("Pinned source declaration digest is invalid.");
  }
  if (observed === undefined) {
    throw new Error("Verified source declaration is missing for a pinned install.");
  }
  if (observed !== pinned) {
    throw new Error("Verified source declaration does not match installer-core verification.");
  }
}

/**
 * Reads a root into an install record. `pinnedSourceDeclarationSha256` is the digest the pinned installer core
 * verified: the sidecar must then exist and match it, and the record takes that digest as its authority. Without
 * it (legacy installers), the sidecar is optional and its digest is observed from the staged bytes.
 */
function readVerifiedRecord(
  root: string,
  entry: ConnectorCatalogEntry,
  pinnedSourceDeclarationSha256?: string
): ConnectorInstallRecord {
  const manifestPath = "profile/collection-profile.json";
  const entrypointPath = "dist/collection-profile.mjs";
  const provenancePath = "provenance.json";
  const configPath = confinedFile(root, "config.json");
  if (configPath && lstatSync(configPath).size > MAX_CONFIG_BYTES) {
    throw new Error("Connector OCI config exceeds the 1 MiB RI limit.");
  }
  const manifestFile = confinedFile(root, manifestPath);
  const entrypointFile = confinedFile(root, entrypointPath);
  const provenanceFile = confinedFile(root, provenancePath);
  if (!(manifestFile && entrypointFile && provenanceFile)) {
    throw new Error("Verified connector layout is incomplete.");
  }
  const manifestBytes = readConfinedFile(
    checkConfinedFile(root, manifestPath, "Connector profile"),
    MAX_CONFIG_BYTES, "Connector profile exceeds the 1 MiB RI limit."
  );
  const manifest: unknown = parseProfileText(manifestBytes.toString("utf8"));
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Connector profile is invalid.");
  }
  const manifestRecord = manifest as Record<string, unknown>;
  const manifestKey = canonicalManifestKey(manifestRecord);
  const observedSourceDeclarationSha256 = sourceDeclarationDigestOf(root);
  assertPinnedSourceDeclaration(observedSourceDeclarationSha256, pinnedSourceDeclarationSha256);
  const sourceDeclarationSha256 = pinnedSourceDeclarationSha256 ?? observedSourceDeclarationSha256;
  if (manifestKey !== entry.connector_key) {
    throw new Error("Connector profile identity does not match the catalog target.");
  }
  const configDigest = entry.config_digest;
  if (typeof configDigest !== "string" || !DIGEST.test(configDigest)) {
    throw new Error("Verified OCI artifact did not expose a config digest.");
  }
  return {
    activatedAt: new Date().toISOString(),
    bindings: entry.bindings ?? {},
    configDigest,
    connectorId: entry.connector_id,
    digest: entry.digest,
    entrypointPath,
    entrypointSha256: sha256(readFileSync(entrypointFile)),
    // The installed form, as `verifyStoredRecord` and `catalogManifest` give it: admission compares these two.
    manifest: withVerifiedSourceDeclaration(root, sourceDeclarationSha256, manifestRecord),
    manifestPath,
    manifestSha256: sha256(manifestBytes),
    provenancePath,
    provenanceSha256: sha256(readFileSync(provenanceFile)),
    ...(sourceDeclarationSha256 === undefined ? {} : { sourceDeclarationSha256 }),
    registry: "ghcr.io",
    repository: `pdp-connect/connector/${entry.connector_key}`,
    root,
    tier: entry.tier ?? null,
    version: entry.version ?? null,
  };
}

/** What registration may trust about an installed manifest. */
export interface InstalledManifestProvenance {
  /** The manifest's `source_declaration` is the sidecar the pinned installer core verified. */
  readonly sourceDeclarationVerified: boolean;
}

export type RegisterInstalledManifest = (
  manifest: Record<string, unknown>,
  provenance: InstalledManifestProvenance,
  options?: { skipIfAlreadyRegistered?: boolean }
) => Promise<unknown>;

function installedManifestProvenance(record: ConnectorInstallRecord): InstalledManifestProvenance {
  return { sourceDeclarationVerified: record.sourceDeclarationSha256 !== undefined };
}

async function reuseExistingInstall(
  root: string,
  entry: ConnectorCatalogEntry,
  existing: ConnectorInstallRecord | null,
  previousActive: ConnectorInstallRecord | null,
  dataDir: string,
  registerManifest: RegisterInstalledManifest,
  store: ConnectorInstallStore,
  signal: AbortSignal,
  admission?: Admission
): Promise<ConnectorInstallRecord> {
  if (existing) {
    if (
      existing.digest !== entry.digest ||
      (entry.config_digest !== undefined && existing.configDigest !== entry.config_digest) ||
      resolve(existing.root) !== resolve(root)
    ) {
      throw new Error("Connector digest root already exists without a matching active record.");
    }
  }
  const reusable = existing ?? { ...readVerifiedRecord(root, entry), root };
  const verified = verifyStoredRecord(root, reusable, dataDir);
  signal.throwIfAborted();
  await admission?.before(verified);
  await (admission ? admission.activate(() => store.activate(verified)) : store.activate(verified));
  crashPoint("connector-install:after-activate");
  try {
    // Last abort point. registerManifest commits the registry manifest on its
    // own connection; rolling back the activation after that would leave the
    // two disagreeing, so a deadline during or after it lets the install finish.
    signal.throwIfAborted();
    await registerManifest(verified.manifest, installedManifestProvenance(verified));
    crashPoint("connector-install:after-register");
  } catch (error) {
    if (previousActive) {
      await store.activate(previousActive);
    } else {
      await store.deactivate(entry.connector_id);
    }
    throw error;
  }
  return verified;
}

/**
 * A pinned installer reports the config digest it verified and the digest of the source-declaration bytes it
 * verified. The staged install must then carry exactly those bytes; a missing or different sidecar is refused.
 */
interface PinnedInstallResult {
  readonly configDigest: string;
  readonly sourceDeclarationSha256: string;
}

type InstallArtifactResult =
  | string
  | PinnedInstallResult
  // biome-ignore lint/suspicious/noConfusingVoidType: Test fixtures may use synchronous installers.
  | void;

/** Legacy installers report a config digest string or nothing; the sidecar digest is then optional. */
export type InstallArtifact = (
  root: string,
  entry: ConnectorCatalogEntry,
  signal: AbortSignal
) => Promise<InstallArtifactResult> | InstallArtifactResult;

function installResultOf(result: InstallArtifactResult): {
  readonly configDigest?: string;
  readonly sourceDeclarationSha256?: string;
} {
  if (typeof result === "string") {
    return { configDigest: result };
  }
  return result ? { configDigest: result.configDigest, sourceDeclarationSha256: result.sourceDeclarationSha256 } : {};
}

async function installStagedEntry(options: {
  readonly connectorId: string;
  readonly dataDir: string;
  readonly entry: ConnectorCatalogEntry;
  readonly existing: ConnectorInstallRecord | null;
  readonly installArtifact: InstallArtifact;
  readonly registerManifest: RegisterInstalledManifest;
  readonly root: string;
  readonly signal: AbortSignal;
  readonly store: ConnectorInstallStore;
  readonly admission?: Admission | undefined;
}): Promise<ConnectorInstallRecord> {
  const transaction = mkdtempSync(join(dirname(options.root), `.${options.entry.digest.replace(":", "-")}-install-`));
  const staged = join(transaction, "next");
  const orphan = join(transaction, "orphan");
  let published = false;
  let succeeded = false;
  try {
    const installed = installResultOf(await options.installArtifact(staged, options.entry, options.signal));
    options.signal.throwIfAborted();
    const verifiedEntry = installed.configDigest
      ? { ...options.entry, config_digest: installed.configDigest }
      : options.entry;
    assertCatalogEntry(verifiedEntry, options.connectorId, options.entry.digest);
    const record = readVerifiedRecord(staged, verifiedEntry, installed.sourceDeclarationSha256);
    // The verified bytes are known and nothing is published yet: the last place to refuse them cheaply.
    await options.admission?.before(record);
    if (existsSync(options.root)) {
      // The install locks are held and no active record points here. A
      // stopped install or a rollback can leave this root behind, and a later
      // rollback may need it. Replace it only after freshly verifying the
      // catalog-pinned download, and put it back when this install fails.
      assertNoSymlinkBelowDataDir(connectorDataDir(options.dataDir), options.root);
      renameSync(options.root, orphan);
    }
    renameSync(staged, options.root);
    published = true;
    const active = { ...record, root: options.root };
    const verifiedActive = verifyStoredRecord(options.root, active, options.dataDir);
    await (options.admission ? options.admission.activate(() => options.store.activate(verifiedActive)) : options.store.activate(verifiedActive));
    crashPoint("connector-install:after-activate");
    // Last abort point: see reuseExistingInstall.
    options.signal.throwIfAborted();
    await options.registerManifest(verifiedActive.manifest, installedManifestProvenance(verifiedActive));
    crashPoint("connector-install:after-register");
    succeeded = true;
    return verifiedActive;
  } catch (error) {
    if (published) {
      if (options.existing) {
        await options.store.activate(options.existing);
      } else {
        await options.store.deactivate(options.connectorId);
      }
      removePublishedRootSafely(options.root, options.dataDir, options.connectorId, options.entry.digest);
    }
    if (existsSync(orphan) && !existsSync(options.root)) {
      try {
        renameSync(orphan, options.root);
      } catch {
        // It stays in the transaction folder.
      }
    }
    throw error;
  } finally {
    // After a failure, an earlier folder that is not back in its place may be the only good copy: a person can still move it.
    if (succeeded || !existsSync(orphan)) {
      rmSync(transaction, { force: true, recursive: true });
    }
  }
}

/**
 * `currentVersionOnly` limits an install to the catalog's current approved target, the one `update` picks.
 * An install without it may choose any version the verified catalog still lists, which is also the
 * deliberate rollback path, so the caller must be an admin.
 */
export interface ConnectorInstallOptions {
  readonly currentVersionOnly?: boolean;
  /**
   * Refuses to replace an active package with a different version. A first install and a same-version install pass.
   * Replacing the package everyone uses is an update, which is for an admin; decided under the install lock.
   */
  readonly keepActiveVersion?: boolean;
  /**
   * Asked inside the install lock, just before the package changes (after the catalog and the lock are ready, which can
   * take a long time). Answers whether the person who asked may still make this change. A no ends the install with
   * `connector_change_not_allowed`, changing nothing.
   */
  readonly mayChange?: () => Promise<boolean>;
  /**
   * The release the person was shown when they asked to update. `update` resolves the target from a fresh
   * catalog, so without this a withdrawn or superseded release could install a different version than shown.
   */
  readonly expectDigest?: string;
}

export class ConnectorChangeNotAllowedError extends Error {
  readonly code = "connector_change_not_allowed";
  constructor() {
    super("The person who asked for this change may no longer make it.");
    this.name = "ConnectorChangeNotAllowedError";
  }
}

/** What `installEntry` takes: the caller's limits plus, for an unattended swap, the facts it was planned on. */
type InstallEntryOptions = ConnectorInstallOptions & {
  /** Bulk or open-ended update: the exact staged release must be one the classifier would install without review. */
  readonly reviewFirst?: boolean;
  /** An update replaces an install that exists: with none under the lock (it was removed), nothing is installed. */
  readonly requireInstalled?: boolean;
  /** A queued Update all row: with a sync admitted or running for the connector, nothing is installed (as for an unattended swap). */
  readonly fenceSync?: boolean;
  readonly unattended?: UnattendedSwap;
};

/**
 * What the installer asks of the exact staged bytes under the install fence: `before` right before the package changes,
 * and `activate` around the activation itself.
 */
interface Admission {
  readonly activate: <T>(activate: () => Promise<T>) => Promise<T>;
  readonly before: (staged: ConnectorInstallRecord) => Promise<void>;
}

type ReconciledInstall =
  | { readonly connectorId: string; readonly digest: string; readonly status: "installed" }
  | { readonly connectorId: string; readonly digest: string; readonly status: "failed"; readonly error: unknown };

/**
 * An update refused because the current target is not the release the person saw (a newer one, or none: the shown
 * release was withdrawn). Nothing was installed.
 */
export class ConnectorUpdateReleaseChangedError extends Error {
  readonly code = UPDATE_RELEASE_CHANGED;

  constructor() {
    super("The newest version of this service changed after this page loaded. Nothing was updated. Reload the page to see the current version.");
    this.name = "ConnectorUpdateReleaseChangedError";
  }
}

export class ConnectorAddInstallRefusal extends Error {
  readonly code: typeof ADD_RELEASE_CHANGED | typeof ADD_RELEASE_NOT_OFFERED;

  constructor(code: ConnectorAddInstallRefusal["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "ConnectorAddInstallRefusal";
  }
}

export interface ConnectorInstallService {
  catalog: () => Promise<readonly ConnectorCatalogEntry[]>;
  /** Like `catalog`, plus whether the list is fresh and when it was fetched. */
  catalogView?: (options?: { retainUntilObserved?: boolean; retryToken?: string }) => Promise<ConnectorCatalogView>;
  displayCatalogView?: (options?: { retainUntilObserved?: boolean; retryToken?: string }) => Promise<ConnectorCatalogView>;
  releaseCatalogView?: (read: Promise<ConnectorCatalogView>) => void;
  /** Last verified catalog for read-only projections. Does not refresh it. */
  peekVerifiedCatalog?: () => ConnectorCatalogView | null;
  /** Whether reconciliation has admitted an automatic restore for this connector. */
  isConnectorRestorePending?: (connectorId: string) => boolean;
  /** Whether an update or rollback of this connector was begun and not settled (a stop left its record). A launch waits for the start-up settlement. */
  hasPendingSwap?: (connectorId: string) => Promise<boolean>;
  reconcileMissingInstalls?: (
    connectorIds: readonly string[],
    report: (result: ReconciledInstall) => void,
    signal?: AbortSignal,
    onPendingChange?: () => void
  ) => Promise<void>;
  install: (
    connectorId: string,
    digest: string,
    mode?: "add" | "pinned",
    options?: ConnectorInstallOptions
  ) => Promise<ConnectorInstallRecord>;
  /** The signed manifest of the catalog's latest release, or of the release with `digest` when one is named. */
  resolveManifestFromCatalog?: (connectorId: string, digest?: string) => Promise<Record<string, unknown> | null>;
  inspectSelected: (connectorId: string) => Promise<SelectedConnectorArtifact>;
  /** Ids of active installs, read from the store without verifying their bytes. */
  installedConnectorIds?: () => Promise<readonly string[]>;
  addLocalSource?: (sourcePath: string) => Promise<LocalConnectorSourceRecord>;
  listLocalSources?: () => Promise<readonly LocalConnectorSourceRecord[]>;
  reloadLocalSource?: (sourceId: string) => Promise<LocalConnectorSourceRecord>;
  removeLocalSource?: (sourceId: string) => Promise<void>;
  selectLocalSource?: (connectorKey: string, sourceId: string | null) => Promise<void>;
  status: () => Promise<readonly ConnectorInstallRecord[]>;
  /**
   * Installs the catalog's latest. With `expectDigest`, refuses (before any download) when the catalog's latest is a
   * different release than the one the caller classified.
   */
  update: (
    connectorId: string,
    options?: ConnectorInstallOptions & {
      readonly bulk?: boolean;
      readonly expectDigest?: string;
      /** The staged release must be one the classifier would install on its own. Implied by `bulk`; set for an update that names no digest. */
      readonly reviewFirst?: boolean;
      readonly unattended?: UnattendedSwap;
    }
  ) => Promise<ConnectorInstallRecord>;
  /** Automatic-update state: the owner's switch, the previous-install history row, the swap in flight, held and skipped updates. */
  readonly autoUpdateState?: AutoUpdateStateStore;
  /**
   * Goes back to the install the last unattended swap kept in `autoUpdateState` (digest, install root, manifest). It
   * reuses the install path (`reuseExistingInstall`) behind the same locks and re-runs the derived repair. Under the
   * lifecycle lock it refuses unless the active digest is `fromDigest` (the one being verified) and no sync is running.
   * Works once per replacement: the history row is spent.
   */
  rollbackToPrevious?: (connectorId: string, fromDigest: string) => Promise<ConnectorInstallRecord>;
  /**
   * Settles a swap a stopped process left half done (intent with no phase) and fails closed on state it cannot place.
   * Run before the updater's first round and at the start of every round.
   */
  reconcileAutoUpdate?: () => Promise<void | ReadonlySet<string>>;
  uninstall: (connectorKey: string) => Promise<void>;
}

/** The facts an unattended swap was planned on. The swap is refused, under the lifecycle lock, when any of them is stale. */
export interface UnattendedSwap {
  /** The digest that was installed when the update was planned. The swap is a compare-and-swap against it. */
  readonly fromDigest: string;
  /**
   * Per source: did the sync before the swap succeed, as the updater saw it. When the service can read the runs
   * (`previousSyncs`), it reads them again inside the fence and uses that, not this.
   */
  readonly previousSucceeded: Readonly<Record<string, boolean>>;
  /** The signed manifest the updater classified. The staged install must carry exactly these bytes, checked before it is activated. */
  readonly approvedManifest: Readonly<Record<string, unknown>>;
}

/** Why an unattended swap was not started. The updater tries again in a later round (or, for `blocked`, never). */
export type UnattendedSwapRefusal =
  "attempt_limit" | "blocked" | "manifest_changed" | "pending" | "skipped" | "stale" | "switch_off" | "sync_running";

/** An update names a data source that is not installed (removed after the offer or the batch was made). Update never installs from nothing; Add does. */
export class ConnectorSyncRunningError extends Error {
  readonly code = "connector_update_sync_running";
  constructor() {
    super("A sync of this data source is running. Nothing was updated; try again when it ends.");
    this.name = "ConnectorSyncRunningError";
  }
}

export class ConnectorNotInstalledError extends Error {
  readonly code = "connector_update_not_installed";
  constructor() {
    super("This data source is not installed. Add it again to install it.");
    this.name = "ConnectorNotInstalledError";
  }
}

/** A release that asks for the person's review (changed sign-in, access or kinds) was about to install without it. */
export class ConnectorUpdateNeedsReviewError extends ConnectorUpdateReleaseChangedError {
  constructor() {
    super();
    this.message = "This update asks for something new, so it waits for your review. Nothing was updated.";
    this.name = "ConnectorUpdateNeedsReviewError";
  }
}

/** Why a connector is blocked after an interrupted update that could not be finished. The next reconcile tries again. */
const RECOVERY_BLOCK_REASON = "could not recover the interrupted update";

export class UnattendedSwapRefusedError extends Error {
  readonly code = "auto_update_swap_refused";
  readonly why: UnattendedSwapRefusal;
  constructor(why: UnattendedSwapRefusal) {
    super(`Unattended update not started: ${why}.`);
    this.name = "UnattendedSwapRefusedError";
    this.why = why;
  }
}

export class SkippedReleaseError extends Error {
  readonly code = "connector_release_skipped";
  constructor() {
    super("This release stopped a sync before and is not installed again.");
    this.name = "SkippedReleaseError";
  }
}

/** Guard ordinary swaps before work and again under the lifecycle lock. Unknown decisions are not permission. */
export async function assertInstallDigestNotSkipped(
  state: Pick<AutoUpdateStateStore, "connector">, connectorId: string, digest: string,
): Promise<void> {
  if (isSkippedDigest(await state.connector(connectorId), digest)) throw new SkippedReleaseError();
}

export function createConnectorInstallService(options: {
  /** Per source: did its newest settled sync succeed. Read again inside the fence that starts an unattended swap. */
  readonly previousSyncs?: (connectorId: string) => Promise<Readonly<Record<string, boolean>>>;
  /** Whether any source of the connector has a sync admitted or running. An unattended swap asks under the lifecycle lock. */
  readonly hasActiveRun?: (connectorId: string) => Promise<boolean>;
  readonly dataDir?: string;
  readonly store?: ConnectorInstallStore;
  readonly catalogLoader?: (context?: {
    /** True for bounded catalog views: make one attempt and give up fast. */
    readonly bounded: boolean;
  }) => Promise<readonly ConnectorCatalogEntry[] | ConnectorCatalogSnapshot>;
  /** Test seam for the in-memory catalog read window. */
  readonly catalogTtlMs?: number;
  /** Test seam for CATALOG_FALLBACK_WAIT_MS. */
  readonly catalogFallbackWaitMs?: number;
  /** Test seam for CATALOG_RETRY_QUIET_MS. */
  readonly catalogRetryQuietMs?: number;
  /** Test seam; production always delegates OCI verification to the pinned core. */
  readonly installArtifact?: InstallArtifact;
  /** Test seam; production fetches and verifies the latest artifact's manifest through the pinned core. */
  readonly fetchCatalogManifest?: (entry: ConnectorCatalogEntry) => Promise<unknown>;
  readonly localSourceStore?: LocalConnectorSourceStore;
  /** Runs inside the install locks, so it must be bounded: persist the manifest, nothing O(records). */
  readonly registerManifest: RegisterInstalledManifest;
  /**
   * Repairs state derived from the connector's existing records. It is
   * O(records), so it runs after the install locks are released and the
   * install has returned. A failure is reported, not rolled back.
   */
  readonly repairManifestDerivedState?: (manifest: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  /** May be sync or async; either way a throw or a rejection is logged and never escapes (see {@link callRepairReporter}). */
  readonly onDerivedRepairError?: (connectorId: string, error: unknown) => unknown;
  /**
   * Wall-clock bound for one connector's repair. At the bound the repair is stopped (its signal aborts, so it
   * issues no further write) and the next connector's repair starts; the repair's durable rows stay queued and
   * the maintenance sweep retries them.
   */
  readonly derivedRepairTimeoutMs?: number;
  /**
   * After a repair is told to stop, how long to wait for it to settle before reporting it as an operator fault
   * (`connector_derived_repair_stuck`). The next connector's repair keeps waiting until it really settles.
   */
  readonly derivedRepairSettleBoundMs?: number;
  /** Wall-clock bound for one install or update, lock waits included. */
  readonly installTimeoutMs?: number;
  readonly assertUninstallAllowed?: (connectorId: string) => Promise<void>;
  readonly removeActivation?: (connectorId: string) => Promise<void>;
}): ConnectorInstallService {
  const dataDir =
    options.dataDir ||
    process.env.PDPP_CONNECTOR_PRELOAD_DIR ||
    process.env.PDPP_DATA_DIR ||
    join(process.cwd(), "data");
  const store =
    options.store ||
    (process.env.PDPP_CONNECTOR_PRELOAD_DIR ? createFileConnectorInstallStore(dataDir) : createConnectorInstallStore());
  // Local sources are owner state, read by the run path from PDPP_DATA_DIR, not
  // preloaded install state: do not follow PDPP_CONNECTOR_PRELOAD_DIR here.
  const localSourceStore = options.localSourceStore || createFileLocalConnectorSourceStore(options.dataDir);
  const autoUpdateState = createAutoUpdateStateStore(dataDir, Boolean(process.env.PDPP_CONNECTOR_PRELOAD_DIR) || Boolean(options.store));
  const pendingRestores = new Map<string, { signal: AbortSignal | undefined }>();
  let catalogRefresh: Promise<ConnectorCatalogView> | undefined;
  let catalogViewRefresh: Promise<ConnectorCatalogView> | undefined;
  let catalogViewRetained = false;
  let catalogViewFailedAt: number | undefined;
  let catalogViewRetryToken: string | undefined;
  let catalogViewFallback: ConnectorCatalogView | undefined;
  let verifiedCatalog: { view: ConnectorCatalogView; refreshAt: number } | undefined;
  let displayCatalog: { generation: number; view: ConnectorCatalogView; refreshAt: number } | undefined;
  let displayWarmup: Promise<void> | undefined;
  let displayRefresh: Promise<void> | undefined;
  let nextDisplayAttempt = 0;
  const catalogTtlMs = options.catalogTtlMs ?? connectorCatalogTtlMs();
  const snapshotPath = join(dataDir, CATALOG_SNAPSHOT_FILE);
  const fallbackWaitMs = options.catalogFallbackWaitMs ?? CATALOG_FALLBACK_WAIT_MS;
  const retryQuietMs = options.catalogRetryQuietMs ?? CATALOG_RETRY_QUIET_MS;
  let quietUntil = 0;
  let registryReachFailure: unknown;
  const keptView = ({ entries, fetchedAt }: Pick<ConnectorCatalogView, "entries" | "fetchedAt">): ConnectorCatalogView => ({
    entries,
    fetchedAt,
    fresh: false,
    ...(registryReachFailure instanceof ConnectorDownloadRefused ? { refused: registryReachFailure.code } : {}),
  });
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: One catalog read owns the rollback floor, freshness and fallback decisions.
  const loadCatalog = async (requireFresh: boolean, bounded = false, signal?: AbortSignal): Promise<ConnectorCatalogView> => {
    const generation = currentStorageGeneration();
    const release = acquireCatalogStateLock(dataDir);
    try {
      const previousHighWater = await store.getCatalogHighWater();
      signal?.throwIfAborted();
      const keptSnapshot = readCatalogSnapshotFile(dataDir);
      // The snapshot can advance before its mark write succeeds. Once kept,
      // its verified timestamp must also prevent a subsequent registry rollback.
      const rollbackFloor =
        keptSnapshot?.generatedAt &&
        Number.isFinite(Date.parse(keptSnapshot.generatedAt)) &&
        (!previousHighWater ||
          !Number.isFinite(Date.parse(previousHighWater)) ||
          Date.parse(keptSnapshot.generatedAt) > Date.parse(previousHighWater))
          ? keptSnapshot.generatedAt
          : previousHighWater;
      const kept = keptWithinHighWater(keptSnapshot, previousHighWater);
      if (bounded && !requireFresh && kept) {
        catalogViewFallback = keptView(kept);
      }
      if (!requireFresh && kept && Date.now() < quietUntil) {
        return keptView(kept);
      }
      let loaded: readonly ConnectorCatalogEntry[] | ConnectorCatalogSnapshot;
      const waitMs = bounded || (kept && !requireFresh) ? fallbackWaitMs : null;
      try {
        const read = (isBounded: boolean, deadlineSignal?: AbortSignal) => options.catalogLoader
          ? options.catalogLoader({ bounded: isBounded })
          : loadCatalogFromPinnedCore(rollbackFloor, isBounded, bounded && !requireFresh ? CATALOG_OFFER_WAIT_MS : waitMs, deadlineSignal);
        if (bounded && !requireFresh && signal) {
          signal.throwIfAborted();
          loaded = await Promise.race([
            read(true, signal),
            new Promise<never>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
          ]);
        } else {
          loaded = await withinCatalogWait(read, waitMs);
        }
      } catch (error) {
        // Only "could not reach the registry" and a refused connection fall back: nothing new was read, and the kept
        // list was verified when it was. A verification failure (signature, rollback, shape) must still fail.
        if (!requireFresh && kept && (isRegistryUnreachable(error) || error instanceof ConnectorDownloadRefused)) {
          registryReachFailure = error;
          quietUntil = Date.now() + retryQuietMs;
          console.error(
            "[connector-install] Connector catalog refresh failed; serving the last verified copy.",
            error
          );
          return keptView(kept);
        }
        throw error;
      }
      const snapshot: ConnectorCatalogSnapshot = Array.isArray(loaded)
        ? { entries: loaded as readonly ConnectorCatalogEntry[] }
        : (loaded as ConnectorCatalogSnapshot);
      if (!Array.isArray(snapshot.entries)) {
        throw new Error("Verified connector catalog has an invalid entry list.");
      }
      for (const entry of snapshot.entries) {
        assertCatalogEntry(entry, entry.connector_id, entry.digest);
      }
      const highWater =
        snapshot.generatedAt ??
        snapshot.entries
          .map((entry) => entry.digest)
          .sort()
          .join(",");
      if (snapshot.generatedAt && !Number.isFinite(Date.parse(snapshot.generatedAt))) {
        throw new Error("Verified connector catalog has an invalid generated_at timestamp.");
      }
      if (
        rollbackFloor &&
        Number.isFinite(Date.parse(rollbackFloor)) &&
        (!snapshot.generatedAt || Date.parse(snapshot.generatedAt) < Date.parse(rollbackFloor))
      ) {
        throw new Error("Catalog rollback refused by high-water mark.");
      }
      // Keep the list before raising the mark: a stop between the two leaves a
      // kept list at least as new as the mark, never older.
      const fetchedAt = new Date().toISOString();
      signal?.throwIfAborted();
      assertCurrentStorageGeneration(generation);
      writeCatalogSnapshotFile(snapshotPath, {
        entries: snapshot.entries,
        fetchedAt,
        ...(snapshot.generatedAt ? { generatedAt: snapshot.generatedAt } : {}),
      });
      await store.setCatalogHighWater(highWater);
      return { entries: snapshot.entries, fetchedAt, fresh: true };
    } finally {
      release();
    }
  };
  const refreshCatalog = async (requireFresh = false, bounded = false, signal?: AbortSignal): Promise<ConnectorCatalogView> => {
    const generation = currentStorageGeneration();
    // Every reader shares the refresh and the warmup, so an app that leaves must not end them.
    const refresh = catalogRefresh ?? withoutAppReadScope(() => loadCatalog(requireFresh, bounded, signal)).then(
      (view) => {
        if (view.fresh) {
          verifiedCatalog = { view, refreshAt: Date.now() + catalogTtlMs };
          if (currentStorageGeneration() === generation) displayCatalog = { generation, ...verifiedCatalog };
          if (catalogViewFailedAt !== undefined) {
            catalogViewRefresh = undefined;
            catalogViewRetained = false;
            catalogViewFailedAt = undefined;
          }
          quietUntil = 0;
          registryReachFailure = undefined;
        }
        return view;
      },
      (error: unknown) => {
        // Verification failures must remain visible even within the read window.
        if (isRegistryUnreachable(error) || error instanceof ConnectorDownloadRefused) {
          registryReachFailure = error;
        } else {
          registryReachFailure = undefined;
          verifiedCatalog = undefined;
          quietUntil = 0;
        }
        throw error;
      }
    );
    catalogRefresh = refresh;
    try {
      return await refresh;
    } finally {
      if (catalogRefresh === refresh) {
        catalogRefresh = undefined;
      }
    }
  };
  const catalogView = ({ retainUntilObserved = false, retryToken }: { retainUntilObserved?: boolean; retryToken?: string } = {}): Promise<ConnectorCatalogView> => {
    const newRetry = retryToken !== undefined && retryToken !== catalogViewRetryToken;
    if (retryToken !== undefined) { catalogViewRetryToken = retryToken; }
    if (catalogViewFailedAt !== undefined && (newRetry || Date.now() - catalogViewFailedAt >= CATALOG_FAILURE_HOLD_MS)) {
      catalogViewRefresh = undefined;
      catalogViewRetained = false;
      catalogViewFailedAt = undefined;
    }
    // Add a source reads on every render; a verified memory hit needs no lock or fetch.
    if (!catalogViewRefresh && verifiedCatalog && Date.now() < verifiedCatalog.refreshAt) {
      return Promise.resolve(verifiedCatalog.view);
    }
    if (retainUntilObserved) { catalogViewRetained = true; }
    if (!catalogViewRefresh) {
      catalogViewFallback = undefined;
      const read = withinCatalogWait(
        (_bounded, signal) => refreshCatalog(false, true, signal),
        Math.min(fallbackWaitMs, CATALOG_OFFER_WAIT_MS),
        () => catalogViewFallback,
      );
      catalogViewRefresh = read;
      const clearUnretained = () => {
        if (!catalogViewRetained && catalogViewRefresh === read) { catalogViewRefresh = undefined; }
      };
      // biome-ignore lint/complexity/noVoid: cleanup handles both outcomes without creating an unhandled rejection.
      void read.then(clearUnretained, () => {
        if (catalogViewRetained && catalogViewRefresh === read) {
          catalogViewFailedAt = Date.now();
        } else {
          clearUnretained();
        }
      });
    }
    return catalogViewRefresh;
  };
  // Source pages may display an already-verified offer while it refreshes.
  // Install/update/manifest resolution never uses this presentation snapshot.
  const displayCatalogView = async (options?: { retainUntilObserved?: boolean; retryToken?: string }): Promise<ConnectorCatalogView> => {
    const generation = currentStorageGeneration();
    if (displayCatalog?.generation !== generation) {
      displayWarmup ??= withoutAppReadScope(async () => {
        const mark = await store.getCatalogHighWater();
        const kept = keptWithinHighWater(readCatalogSnapshotFile(dataDir), mark);
        if (kept && currentStorageGeneration() === generation && displayCatalog?.generation !== generation) {
          displayCatalog = {
            generation,
            view: { entries: kept.entries, fetchedAt: kept.fetchedAt, fresh: false },
            refreshAt: 0,
          };
        }
      }).finally(() => { displayWarmup = undefined; });
      await displayWarmup;
    }
    const cached = displayCatalog;
    // No prior validated catalog: keep the original wait/errors and retry token.
    if (cached?.generation !== generation || currentStorageGeneration() !== generation) return catalogView(options);
    const now = Date.now();
    if (now < cached.refreshAt) return cached.view;
    if (!displayRefresh && now >= nextDisplayAttempt) {
      nextDisplayAttempt = now + CATALOG_FAILURE_HOLD_MS;
      const retryToken = options?.retryToken;
      displayRefresh = catalogView(retryToken === undefined ? undefined : { retryToken }).then(
        () => undefined,
        () => undefined,
      ).finally(() => { displayRefresh = undefined; });
    }
    return keptView(cached.view);
  };
  const releaseCatalogView = (read: Promise<ConnectorCatalogView>): void => {
    if (catalogViewRefresh === read) {
      catalogViewRetained = false;
      catalogViewRefresh = undefined;
      catalogViewFailedAt = undefined;
    }
  };
  const catalog = async (): Promise<readonly ConnectorCatalogEntry[]> => (await catalogView()).entries;
  const freshCatalog = async (lockedInstallSignal?: AbortSignal): Promise<readonly ConnectorCatalogEntry[]> => {
    if (lockedInstallSignal) {
      // A refresh already in flight may have fetched its catalog before the
      // Add request acquired the lifecycle lock.
      await catalogRefresh?.catch(() => undefined);
      lockedInstallSignal.throwIfAborted();
    }
    let view = await refreshCatalog(true, false, lockedInstallSignal);
    if (!view.fresh) view = await refreshCatalog(true, false, lockedInstallSignal);
    if (!view.fresh) throw registryReachFailure;
    return view.entries;
  };
  const addInstallEntry = async (connectorId: string, digest: string, signal: AbortSignal): Promise<ConnectorCatalogEntry> => {
    const latest = connectorCatalogInstallTarget(await freshCatalog(signal), connectorId);
    if (latest && latest.digest !== digest) {
      throw new ConnectorAddInstallRefusal(ADD_RELEASE_CHANGED, "A newer version of this service is available.");
    }
    if (!latest || !isAddInstallTarget({ ...latest, runs_here: (await developmentOffer())(latest) })) {
      throw new ConnectorAddInstallRefusal(ADD_RELEASE_NOT_OFFERED, "This service is no longer available to add.");
    }
    assertCatalogEntry(latest, connectorId, digest);
    return latest;
  };
  /** Writes the hold the classifier found, so the owner's pages show a release that asks for review. */
  const recordHold = async (
    connectorId: string,
    existing: ConnectorInstallRecord,
    staged: ConnectorInstallRecord,
    verdict: Extract<UpdateVerdict, { action: "hold" }>
  ): Promise<void> => {
    await autoUpdateState.mutate(connectorId, (state) => ({
      ...state,
      held: heldUpdate(new Date().toISOString(), { fromDigest: existing.digest, toDigest: staged.digest }, staged.version, verdict),
    })).catch(() => undefined);
  };
  /**
   * What the install fence asks of the exact bytes it is about to activate. Facts read before the fence (the manifest
   * the updater classified, whether a release needs review, whether the person may still change the package, the
   * owner's switch) are read again here, right before the package changes.
   */
  const swapAdmission = (
    connectorId: string,
    existing: ConnectorInstallRecord | null,
    installOptions: InstallEntryOptions,
    plan: UnattendedSwap | undefined
  ): Admission | undefined => {
    if (!(plan || installOptions.reviewFirst || installOptions.mayChange || existing)) return undefined;
    return {
      activate: async (activate) => {
        if (!plan) return await activate();
        const admitted = await autoUpdateState.admitWhileEnabled(activate);
        if (!admitted.admitted) throw new UnattendedSwapRefusedError("switch_off");
        return admitted.value;
      },
      before: async (staged) => {
        if (plan && !isDeepStrictEqual(staged.manifest, plan.approvedManifest)) throw new UnattendedSwapRefusedError("manifest_changed");
        if (installOptions.reviewFirst && existing && existing.digest !== staged.digest) {
          const verdict = classifyUpdate(existing.manifest, staged.manifest);
          if (verdict.action === "hold") {
            await recordHold(connectorId, existing, staged, verdict);
            throw new ConnectorUpdateNeedsReviewError();
          }
        }
        if (installOptions.mayChange && !(await installOptions.mayChange())) throw new ConnectorChangeNotAllowedError();
        // A sync still running on the old package would save records under the old names after the change is dated.
        // The fence is the one "Update all" uses: this runs under the lifecycle lock, which a launch also takes.
        if (
          existing &&
          declaredRecordIdentityGeneration(existing.manifest) !== declaredRecordIdentityGeneration(staged.manifest) &&
          (await options.hasActiveRun?.(connectorId))
        ) {
          throw new ConnectorSyncRunningError();
        }
        // Written before the swap, under the lock a sync also takes, so no run sees the new stream switched on.
        if (existing) await leaveAddedStreamsOff(connectorId, existing.manifest, staged.manifest);
      },
    };
  };
  const installEntryCore = async (
    connectorId: string,
    entry: ConnectorCatalogEntry,
    existing: ConnectorInstallRecord | null,
    signal: AbortSignal,
    admission?: Admission
  ): Promise<ConnectorInstallRecord> => {
      const root = installedReleaseRoot(dataDir, connectorId, entry.digest);
      if (existsSync(root)) {
        if (existing && existing.digest === entry.digest && resolve(existing.root) === resolve(root)) {
          const inspected = await inspectActiveConnector(store, connectorId);
          if (inspected.status === "active") {
          return await reuseExistingInstall(
            root,
            entry,
            existing,
            existing,
            dataDir,
            options.registerManifest,
            store,
            signal,
            admission
          );
          }
          removePublishedRootSafely(root, dataDir, connectorId, entry.digest);
          if (existsSync(root)) {
            throw new Error("Connector digest root already exists without a matching active record.");
          }
        } else if (existing && entry.config_digest !== undefined) {
          return await reuseExistingInstall(
            root,
            entry,
            null,
            existing,
            dataDir,
            options.registerManifest,
            store,
            signal,
            admission
          );
        }
      }
      const connectorsDir = join(dataDir, "connectors");
      assertNoSymlinkBelowDataDir(dataDir, connectorsDir);
      mkdirSync(connectorsDir, { recursive: true });
      const connectorDir = join(connectorsDir, connectorId);
      assertNoSymlinkBelowDataDir(dataDir, connectorDir);
      mkdirSync(connectorDir, { recursive: true });
      assertNoSymlinkBelowDataDir(dataDir, connectorDir);
      return await installStagedEntry({
        connectorId,
        dataDir,
        entry,
        existing,
        installArtifact: options.installArtifact ?? installPinnedArtifact,
        registerManifest: options.registerManifest,
        root,
        signal,
        store,
        admission,
      });
  };
  const installTimeoutMs = options.installTimeoutMs ?? connectorInstallTimeoutMs();
  // One repair at a time across all connectors, in the order installs finished
  // (so a newer install of a connector also queues behind its older one). Each
  // repair reads the connector's whole record set. "Update all" finishes its
  // installs back to back; letting their repairs overlap would put up to one
  // repair per connector on the shared write slots next to the owner's syncs.
  const derivedRepairTimeoutMs = options.derivedRepairTimeoutMs ?? DERIVED_REPAIR_TIMEOUT_MS;
  const derivedRepairSettleBoundMs = options.derivedRepairSettleBoundMs ?? DERIVED_REPAIR_SETTLE_BOUND_MS;
  let derivedRepairTail: Promise<void> = Promise.resolve();
  const scheduleDerivedRepair = (record: ConnectorInstallRecord): void => {
    const repair = options.repairManifestDerivedState;
    if (!repair) {
      return;
    }
    const report = options.onDerivedRepairError ?? reportDerivedRepairError;
    derivedRepairTail = derivedRepairTail
      .then(() =>
        runBoundedRepair(record.connectorId, (signal) => repair(record.manifest, signal), derivedRepairTimeoutMs, {
          onStuck: (error) => callRepairReporter(record.connectorId, report, error),
          settleBoundMs: derivedRepairSettleBoundMs,
        })
      )
      .then(
        () => undefined,
        (error: unknown) => {
          callRepairReporter(record.connectorId, report, error);
        }
      );
  };
  /**
   * Manual, pinned, add and restore installs. Keeps the replaced install as the previous-install history row and dates
   * the new one. A manual install ends any verification in flight (its evidence belongs to another digest) and lifts a
   * block: the owner decided.
   */
  const recordManualInstall = async (replaced: ConnectorInstallRecord | null, installed: ConnectorInstallRecord): Promise<void> => {
    try {
      await autoUpdateState.mutate(installed.connectorId, (state) => ({
        ...state,
        ...(state.held && state.held.digest === installed.digest ? { held: undefined } : {}),
        blocked: undefined,
        // An install of the failed version, or a newer one, succeeded.
        failedAttempt: undefined,
        intent: undefined,
        maybeCause: undefined,
        phase: undefined,
        ...(replaced && replaced.digest !== installed.digest ? { previous: replaced } : {}),
        updatedAt: new Date().toISOString(),
        updatedVersion: installed.version,
      }));
    } catch {
      // The install itself is done. Without a history row an automatic update cannot be rolled back, so it is not offered.
    }
  };
  /**
   * Under the lifecycle lock, before an unattended swap: re-checks every fact the plan rested on and writes the
   * write-ahead intent (with the attempt count) in one compare-and-swap. A sync launch takes the same lock and compares
   * the install it admitted, so a run admitted before this point is seen here and a run admitted after it is refused
   * at launch.
   */
  const startUnattendedSwap = async (
    connectorId: string,
    existing: ConnectorInstallRecord | null,
    entry: ConnectorCatalogEntry,
    plan: UnattendedSwap
  ): Promise<SwapIntent> => {
    if (!existing || existing.digest !== plan.fromDigest) throw new UnattendedSwapRefusedError("stale");
    if (!(await autoUpdateState.enabled())) throw new UnattendedSwapRefusedError("switch_off");
    const { state, version } = await autoUpdateState.read(connectorId).catch((error: unknown) => {
      if (error instanceof AutoUpdateStateUnreadableError) {
        console.warn(`[connector-install] Unattended update of ${connectorId} refused: update state unreadable.`);
      }
      throw error;
    });
    if (state.blocked) throw new UnattendedSwapRefusedError("blocked");
    if (state.intent || state.phase) throw new UnattendedSwapRefusedError("pending");
    if (isSkippedDigest(state, entry.digest)) throw new UnattendedSwapRefusedError("skipped");
    const attempt = state.attempts?.[entry.digest];
    if (attempt && (attempt.count >= 2 || (attempt.count >= 1 && attempt.awaitingOldSuccess))) {
      throw new UnattendedSwapRefusedError("attempt_limit");
    }
    if (await options.hasActiveRun?.(connectorId)) throw new UnattendedSwapRefusedError("sync_running");
    // No sync is running and a launch takes this lock, so what the runs say now is what the swap is judged on: a run
    // that started and failed on the old version after the updater looked is part of the evidence.
    const previousSucceeded = options.previousSyncs ? await options.previousSyncs(connectorId) : plan.previousSucceeded;
    const intent: SwapIntent = {
      fromDigest: existing.digest,
      kind: "auto",
      previousSucceeded,
      replaced: existing,
      startedAt: new Date().toISOString(),
      toDigest: entry.digest,
      toVersion: entry.version ?? null,
    };
    const written = await autoUpdateState.compareAndWrite(connectorId, version, {
      ...state,
      attempts: { ...state.attempts, [entry.digest]: { ...attempt, awaitingOldSuccess: false, count: (attempt?.count ?? 0) + 1 } },
      intent,
    });
    if (!written) throw new UnattendedSwapRefusedError("pending");
    return intent;
  };
  /** The swap is activated and registered: the intent becomes the phase in one write. */
  const finishUnattendedSwap = async (intent: SwapIntent, installed: ConnectorInstallRecord): Promise<void> => {
    await autoUpdateState.mutate(installed.connectorId, (state) => ({
      ...state,
      ...(state.blocked?.reason === RECOVERY_BLOCK_REASON ? { blocked: undefined } : {}),
      ...(state.held && state.held.digest === installed.digest ? { held: undefined } : {}),
      failedAttempt: undefined,
      intent: undefined,
      maybeCause: undefined,
      phase: {
        digest: installed.digest,
        evidence: {},
        fromDigest: intent.fromDigest,
        name: "verifying-first-sync",
        previousSucceeded: intent.previousSucceeded,
        since: intent.startedAt,
        updatedAt: new Date().toISOString(),
        version: installed.version,
      },
      previous: intent.replaced,
      updatedAt: new Date().toISOString(),
      updatedVersion: installed.version,
    }));
  };
  /** The install did not happen: when the active install is still the one the intent replaced, the intent goes away. The attempt stays counted. */
  const abandonSwapIntent = async (connectorId: string, intent: SwapIntent, refundAttempt = false): Promise<void> => {
    try {
      const active = await store.getActive(connectorId);
      if (active?.digest !== intent.fromDigest) return; // applied or unknown: startup reconciliation decides
      await autoUpdateState.mutate(connectorId, (state) => {
        if (state.intent?.startedAt !== intent.startedAt) return state;
        const next = { ...state, intent: undefined };
        if (!refundAttempt) return next;
        // The intent counted this try before anything was downloaded. Give it back when the swap provably never activated.
        const { [intent.toDigest]: counted, ...others } = state.attempts ?? {};
        if (!counted) return next;
        return { ...next, attempts: counted.count > 1 ? { ...others, [intent.toDigest]: { ...counted, count: counted.count - 1 } } : others };
      });
    } catch {
      // Reconciliation settles it on the next round.
    }
  };
  const rollbackToPrevious = async (connectorId: string, fromDigest: string): Promise<ConnectorInstallRecord> => {
    const lock = acquireInstallLock(dataDir);
    const signal = AbortSignal.timeout(options.installTimeoutMs ?? connectorInstallTimeoutMs());
    try {
      const { record, changed } = await withConnectorLifecycleLock(dataDir, connectorId, async () => {
        const { state, version } = await autoUpdateState.read(connectorId);
        const { previous, phase } = state;
        const current = await store.getActive(connectorId);
        if (!previous || !current || previous.connectorId !== connectorId) {
          throw new Error("There is no earlier version to go back to.");
        }
        if (
          state.intent || state.blocked || !phase || phase.name !== "verifying-first-sync" ||
          phase.digest !== fromDigest || current.digest !== fromDigest || previous.digest !== phase.fromDigest
        ) {
          throw new UnattendedSwapRefusedError("stale");
        }
        if (await options.hasActiveRun?.(connectorId)) throw new UnattendedSwapRefusedError("sync_running");
        const intent: SwapIntent = {
          affectedSourceIds: phase.affectedSourceIds,
          fromDigest: current.digest,
          kind: "rollback",
          previousSucceeded: phase.previousSucceeded,
          startedAt: new Date().toISOString(),
          toDigest: previous.digest,
          toVersion: previous.version,
        };
        const rollbacks = { ...state.rollbacks, [fromDigest]: (state.rollbacks?.[fromDigest] ?? 0) + 1 };
        if (!(await autoUpdateState.compareAndWrite(connectorId, version, { ...state, intent, rollbacks }))) {
          throw new UnattendedSwapRefusedError("pending");
        }
        const entry = {
          config_digest: previous.configDigest,
          connector_id: previous.connectorId,
          connector_key: previous.connectorId,
          digest: previous.digest,
        } as ConnectorCatalogEntry;
        let restored: ConnectorInstallRecord;
        try {
          restored = await reuseExistingInstall(
            previous.root, entry, previous, current, dataDir, options.registerManifest, store, signal
          );
        } catch (error) {
          await abandonSwapIntent(connectorId, intent);
          throw error;
        }
        await finishRollback(intent, restored, rollbacks[fromDigest] ?? 1, phase.previousSucceeded);
        return { changed: true, record: restored };
      }, { signal });
      if (changed) scheduleDerivedRepair(record);
      return record;
    } finally {
      lock.release();
    }
  };
  /** The rollback intent becomes the verification phase; a known two-try limit is not evidence of a bad release. */
  const finishRollback = async (
    intent: SwapIntent,
    restored: ConnectorInstallRecord,
    rollbackCount: number,
    previousSucceeded: Readonly<Record<string, boolean>>
  ): Promise<void> => {
    const at = new Date().toISOString();
    await autoUpdateState.mutate(restored.connectorId, (state) => ({
      ...state,
      ...(state.blocked?.reason === RECOVERY_BLOCK_REASON ? { blocked: undefined } : {}),
      // The retry guard starts with the rollback, not with a failed restored sync: a restored version that goes a day
      // without a sync leaves verification with no evidence, and the same release must still wait for one good sync of it.
      attempts: intent.affectedSourceIds?.length
        ? {
          ...state.attempts,
          [intent.fromDigest]: {
            ...state.attempts?.[intent.fromDigest],
            affectedSourceIds: intent.affectedSourceIds,
            awaitingOldSuccess: true,
            count: state.attempts?.[intent.fromDigest]?.count ?? 1,
            restoredDigest: restored.digest,
            since: at,
          },
        }
        : state.attempts,
      intent: undefined,
      phase: {
        affectedSourceIds: intent.affectedSourceIds,
        digest: restored.digest,
        evidence: {},
        fromDigest: intent.fromDigest,
        name: "verifying-rollback-sync",
        previousSucceeded,
        since: intent.startedAt,
        updatedAt: state.phase?.updatedAt ?? null,
        version: state.phase?.version ?? intent.toVersion,
      },
      previous: undefined,
      skipped:
        rollbackCount >= 2 && state.attempts?.[intent.fromDigest]?.olderFailed && !isSkippedDigest(state, intent.fromDigest)
          ? [...(state.skipped ?? []), { at: state.phase?.updatedAt ?? null, cause: "two_tries" as const, digest: intent.fromDigest, version: state.phase?.version ?? null }]
          : state.skipped,
      updatedAt: at,
      updatedVersion: restored.version,
    }));
  };
  /**
   * Settles state a stopped process left behind, per connector, under its lifecycle lock:
   *  - an intent whose target is the active install: the swap was applied and not finished. The manifest is registered
   *    again (activation can precede it) and the phase is written as the finish would have written it.
   *  - an intent whose source is still active: the swap never applied. The intent goes; the attempt stays counted.
   *  - an intent or phase that matches neither: the connector is blocked from unattended swaps until the owner installs by hand.
   *  - state that cannot be read: nothing is touched (the updater fails closed on it).
   */
  const reconcileAutoUpdate = async (): Promise<ReadonlySet<string>> => {
    const all = await autoUpdateState.all();
    const failed = new Set<string>();
    for (const [connectorId, seen] of Object.entries(all)) {
      // A block that only says "could not finish the interrupted update" is retried while its intent is kept: the
      // step that failed (registering the manifest of an install that is already active) is safe to repeat.
      if (seen.blocked && !(seen.intent && seen.blocked.reason === RECOVERY_BLOCK_REASON)) {
        failed.add(connectorId);
        continue;
      }
      if (!(seen.intent || seen.phase)) continue;
      // biome-ignore lint/performance/noAwaitInLoops: One connector's lifecycle lock at a time.
      await withConnectorLifecycleLock(dataDir, connectorId, async () => {
        let state: ConnectorAutoUpdateState;
        try {
          state = await autoUpdateState.connector(connectorId);
        } catch (error) {
          if (error instanceof AutoUpdateStateUnreadableError) return;
          throw error;
        }
        const current = await store.getActive(connectorId);
        const now = new Date().toISOString();
        const block = (reason: string) =>
          autoUpdateState.mutate(connectorId, (fresh) => ({ ...fresh, blocked: { at: now, reason }, intent: undefined, phase: undefined }));
        const { intent } = state;
        if (intent) {
          if (!current) {
            await block("intent without an install");
          } else if (current.digest === intent.toDigest) {
            const inspected = await inspectActiveConnector(store, connectorId);
            // Bytes that do not verify are not an update that was applied: the record stays, launches wait, and the
            // next settlement looks again (the failure below blocks only unattended swaps, with the intent kept).
            if (inspected.status !== "active") {
              throw new Error(`Active install of ${connectorId} cannot be verified: ${inspected.status === "invalid" ? inspected.reason : "none"}`);
            }
            await options.registerManifest(inspected.record.manifest, installedManifestProvenance(inspected.record), {
              skipIfAlreadyRegistered: true,
            });
            if (intent.kind === "auto") {
              await finishUnattendedSwap(intent, current);
            } else {
              await finishRollback(intent, current, state.rollbacks?.[intent.fromDigest] ?? 1, intent.previousSucceeded);
            }
          } else if (current.digest === intent.fromDigest) {
            await autoUpdateState.mutate(connectorId, (fresh) => ({ ...fresh, intent: undefined }));
          } else {
            await block("intent matches no installed digest");
          }
          return;
        }
        if (state.phase && (!current || state.phase.digest !== current.digest)) await block("phase matches no installed digest");
      }).catch(async () => {
        failed.add(connectorId);
        // Keep the incomplete operation for diagnosis; an unpersistable block still stops this connector this round.
        await autoUpdateState.mutate(connectorId, (fresh) => ({
          ...fresh,
          blocked: { at: new Date().toISOString(), reason: RECOVERY_BLOCK_REASON },
        })).catch(() => undefined);
      });
    }
    return failed;
  };
  /** The target `update` picks: the catalog's current entry for this connector. */
  const currentCatalogTarget = async (connectorId: string, signal?: AbortSignal): Promise<ConnectorCatalogEntry | undefined> =>
    connectorCatalogInstallTarget(await freshCatalog(signal), connectorId);
  function installEntry(
    connectorId: string, target: ConnectorCatalogEntry | { addDigest: string }, onlyIfMissing?: false,
    stopSignal?: AbortSignal, options?: InstallEntryOptions
  ): Promise<ConnectorInstallRecord>;
  function installEntry(
    connectorId: string, entry: ConnectorCatalogEntry, onlyIfMissing: true, stopSignal?: AbortSignal
  ): Promise<ConnectorInstallRecord | null>;
  async function installEntry(
    connectorId: string, target: ConnectorCatalogEntry | { addDigest: string }, onlyIfMissing = false,
    stopSignal?: AbortSignal, installOptions: InstallEntryOptions = {}
  ): Promise<ConnectorInstallRecord | null> {
    const plan = installOptions.unattended;
    const lock = acquireInstallLock(dataDir);
    const deadline = new AbortController();
    const signal = stopSignal ? AbortSignal.any([deadline.signal, stopSignal]) : deadline.signal;
    // A deadline that passes while the install still waits for the lifecycle
    // lock ends the wait, and the install fence goes with it. Once the work
    // has started, the fence is released only when the work settles: an
    // operation still in flight must keep the one-install-at-a-time fence.
    const work = (async () => {
      try {
        return await withConnectorLifecycleLock(
          dataDir,
          connectorId,
          async () => {
            signal.throwIfAborted();
            const existing = await store.getActive(connectorId);
            if (onlyIfMissing && (existing || isConnectorLifecycleUninstalled(dataDir, connectorId))) {
              return { record: null, changed: false };
            }
            if (installOptions.requireInstalled && !existing) throw new ConnectorNotInstalledError();
            // The same fence as an unattended swap and a rollback: a sync that was admitted before this lock was taken is
            // seen here, and one that comes later waits for the lock, so none overlaps the install.
            if (installOptions.fenceSync && (await options.hasActiveRun?.(connectorId))) throw new ConnectorSyncRunningError();
            const entry = "addDigest" in target
              ? await addInstallEntry(connectorId, target.addDigest, signal)
              : target;
            if (
              !plan &&
              existing?.digest === entry.digest &&
              resolve(existing.root) === installedReleaseRoot(dataDir, connectorId, entry.digest) &&
              (entry.config_digest === undefined || existing.configDigest === entry.config_digest)
            ) {
              const inspected = await inspectActiveConnector(store, connectorId);
              signal.throwIfAborted();
              if (inspected.status === "active") {
                // The digest asked for is the healthy active one: nothing is installed again, so a verification still
                // in flight (and the history row a rollback needs) stays armed. A process can stop after activation
                // but before manifest registration, so registration is repeated.
                await options.registerManifest(
                  inspected.record.manifest,
                  installedManifestProvenance(inspected.record),
                  { skipIfAlreadyRegistered: true }
                );
                // An admin's explicit update of the same version is the owner's decision to lift a block, and only that.
                if (!("addDigest" in target) && !installOptions.keepActiveVersion) {
                  await autoUpdateState.mutate(connectorId, (state) => (state.blocked ? { ...state, blocked: undefined } : state)).catch(() => undefined);
                }
                return { record: inspected.record, changed: false };
              }
            }
            // One reading of the catalog under the lock decides both checks below. Two readings could disagree when
            // the release changes between them, and the second check would then give the admin-only refusal for what
            // is a changed release.
            const current = installOptions.expectDigest !== undefined || installOptions.currentVersionOnly
              ? await currentCatalogTarget(connectorId, signal)
              : undefined;
            // The release the person was shown must still be the catalog's current one: the check before the lock
            // can be minutes old by now (the wait for the lock, or another install, comes between). Every caller
            // that names a release gets this, an admin included. It comes first, so a person who may only install
            // the current release hears "the update changed" (which the page answers by reloading), not the
            // admin-only refusal for the same cause.
            if (installOptions.expectDigest !== undefined && (current?.digest !== installOptions.expectDigest || current.digest !== entry.digest)) {
              throw new ConnectorUpdateReleaseChangedError();
            }
            // A pick that was current when the request arrived cannot install after it stopped being current.
            if (installOptions.currentVersionOnly && current?.digest !== entry.digest) {
              throw Object.assign(new Error("Only an admin can install a version other than the current one."), {
                code: "connector_version_not_current",
              });
            }
            if (installOptions.keepActiveVersion && existing && existing.digest !== entry.digest) {
              throw Object.assign(new Error("Only an admin can replace the installed version of a data source."), {
                code: "connector_replace_needs_admin",
              });
            }
            // A person who may only keep the active version, asking for exactly that version: nothing is installed again and
            // the owner's update policy (held, blocked, verification, attempts) stays as the admin left it.
            const memberSameVersion = Boolean(installOptions.keepActiveVersion && existing && existing.digest === entry.digest);
            if (memberSameVersion) {
              const inspected = await inspectActiveConnector(store, connectorId);
              signal.throwIfAborted();
              if (inspected.status === "active") {
                await options.registerManifest(
                  inspected.record.manifest,
                  installedManifestProvenance(inspected.record),
                  { skipIfAlreadyRegistered: true }
                );
                return { record: inspected.record, changed: false };
              }
            }
            signal.throwIfAborted();
            // A skipped digest is not installed again, by any path. A restore of a missing install is the one exception.
            if (!plan && !(onlyIfMissing && existing === null) && existing?.digest !== entry.digest) {
              await assertInstallDigestNotSkipped(autoUpdateState, connectorId, entry.digest);
            }
            if (installOptions.mayChange && !(await installOptions.mayChange())) {
              throw new ConnectorChangeNotAllowedError();
            }
            signal.throwIfAborted();
            const intent = plan && "digest" in target ? await startUnattendedSwap(connectorId, existing, target, plan) : null;
            const admission = swapAdmission(connectorId, existing, installOptions, intent ? plan : undefined);
            let record: ConnectorInstallRecord;
            try {
              record = await installEntryCore(connectorId, entry, existing, signal, admission);
              clearConnectorLifecycleUninstalled(dataDir, connectorId);
            } catch (error) {
              // A switch turned off before the activation proves nothing was installed, and a source whose writer was
              // busy is tried again: neither spends the try.
              const spentNothing = (error instanceof UnattendedSwapRefusedError && error.why === "switch_off") ||
                error instanceof ConnectorInstanceAdmissionError || error instanceof ConfigStaleWriteError;
              if (intent) await abandonSwapIntent(connectorId, intent, spentNothing);
              throw error;
            }
            if (intent) {
              await finishUnattendedSwap(intent, record);
            } else if (!plan && !memberSameVersion) {
              await recordManualInstall(existing, record);
            }
            return { record, changed: true };
          },
          { signal }
        );
      } finally {
        lock.release();
      }
    })();
    // Registered here, outside the lifecycle lock, so the repair never inherits it.
    work.then(({ record, changed }) => {
      if (changed && record) {
        scheduleDerivedRepair(record);
      }
    }, () => undefined);
    const result = await settleBeforeDeadline(work, installTimeoutMs, () => {
      const error = new ConnectorInstallTimeoutError(connectorId, installTimeoutMs);
      lock.markTimedOut();
      deadline.abort(error);
      return error;
    });
    return result.record;
  }
  const install: ConnectorInstallService["install"] = async (connectorId, digest, mode = "pinned", options) => {
    if (mode === "add") {
      return await installEntry(connectorId, { addDigest: digest }, false, undefined, options);
    }
    const entries = await freshCatalog();
    const entry = entries.find((candidate) => candidate.connector_id === connectorId && candidate.digest === digest);
    if (!entry) {
      throw new Error("Connector digest is not present in the verified catalog.");
    }
    assertCatalogEntry(entry, connectorId, digest);
    return await installEntry(connectorId, entry, false, undefined, options);
  };
  const reconcileMissingInstalls: NonNullable<ConnectorInstallService["reconcileMissingInstalls"]> = async (
    connectorIds, report, signal, onPendingChange
  ) => {
    if (connectorIds.length === 0) {
      return;
    }
    const installed = new Set((await store.listActive()).map((record) => currentConnectorInstallId(record.connectorId)));
    const missing = [...new Set(connectorIds.map(currentConnectorInstallId))].filter(
      (connectorId) => !(installed.has(connectorId) || isConnectorLifecycleUninstalled(dataDir, connectorId))
    );
    if (missing.length === 0) {
      return;
    }

    signal?.throwIfAborted();
    const view = await refreshCatalog(true, true, signal);
    if (!view.fresh) {
      if (registryReachFailure instanceof ConnectorDownloadRefused) {
        throw registryReachFailure;
      }
      throw new Error("A fresh verified connector catalog is required.", { cause: registryReachFailure });
    }

    // Admit only published targets, including those waiting behind another install.
    const pending = missing.flatMap((connectorId) => {
      const entry = connectorCatalogInstallTarget(view.entries, connectorId);
      return entry ? [{ connectorId, entry }] : [];
    });
    const admission = { signal };
    for (const { connectorId } of pending) pendingRestores.set(connectorId, admission);
    if (pending.length) onPendingChange?.();
    try {
      // The install fence covers one artifact at a time. On failure, leave the
      // connection alone and let the next boot try the same admission again.
      for (const { connectorId, entry } of pending) {
        signal?.throwIfAborted();
        const { digest } = entry;
        try {
          // biome-ignore lint/performance/noAwaitInLoops: Install under the shared one-install-at-a-time fence.
          const record = await installEntry(connectorId, entry, true, signal);
          if (record) report({ connectorId, digest, status: "installed" });
        } catch (error) {
          report({ connectorId, digest, error, status: "failed" });
        } finally {
          if (pendingRestores.get(connectorId) === admission) {
            pendingRestores.delete(connectorId);
            onPendingChange?.();
          }
        }
      }
    } finally {
      let changed = false;
      for (const { connectorId } of pending) {
        if (pendingRestores.get(connectorId) === admission) { pendingRestores.delete(connectorId); changed = true; }
      }
      if (changed) onPendingChange?.();
    }
  };
  const uninstall = async (connectorKey: string): Promise<void> => {
    if (!CONNECTOR_ID.test(connectorKey)) throw new Error("Connector key is invalid.");
    if (!options.assertUninstallAllowed || !options.removeActivation) {
      throw new Error("Connector uninstall is unavailable.");
    }
    const assertUninstallAllowed = options.assertUninstallAllowed;
    const removeActivation = options.removeActivation;
    const lock = acquireInstallLock(dataDir);
    try {
      const record = (await store.listActive()).find(
        (candidate) =>
          candidate.connectorId === connectorKey || canonicalManifestKey(candidate.manifest) === connectorKey
      );
      if (!record) throw new Error("Connector is not installed.");
      const connectorId = record.connectorId;
      await withConnectorLifecycleLock(dataDir, connectorId, async () => {
        await assertUninstallAllowed(connectorId);
        const connectorDir = join(dataDir, "connectors", connectorId);
        assertNoSymlinkBelowDataDir(dataDir, connectorDir);
        const retainedEntries = existsSync(connectorDir) ? readdirSync(connectorDir, { withFileTypes: true }) : [];
        if (retainedEntries.some((entry) => !entry.isDirectory())) {
          throw new Error("Connector install directory contains an unexpected or symbolic-link entry.");
        }
        const roots = retainedEntries.map((entry) => join(connectorDir, entry.name));
        const rootMoves: ConnectorUninstallRootMove[] = roots.map((root, index) => ({
          moved: join(connectorDir, `.uninstall-${process.pid}-${Date.now()}-${index}`),
          original: root,
        }));
        writeConnectorUninstallJournal(dataDir, {
          connectorId,
          priorActiveRecord: record,
          rootMoves,
        });
        const staged: Array<{ original: string; moved: string }> = [];
        let restoreActiveRecord = false;
        try {
          // Inside the undo: on a full disk the marker can be created and not written.
          markConnectorLifecycleUninstalled(dataDir, connectorId);
          crashPoint("connector-uninstall:after-marker");
          for (const move of rootMoves) {
            assertNoSymlinkBelowDataDir(dataDir, move.original);
            renameSync(move.original, move.moved);
            staged.push(move);
            crashPoint("connector-uninstall:after-root-move");
          }
          if (store.deactivateAndRemoveActivation) {
            await store.deactivateAndRemoveActivation(connectorId);
          } else {
            await store.deactivate(connectorId);
            restoreActiveRecord = true;
            await removeActivation(connectorId);
          }
          crashPoint("connector-uninstall:after-active-removed");
        } catch (error) {
          for (const item of [...staged].reverse()) {
            if (existsSync(item.moved)) renameSync(item.moved, item.original);
          }
          if (restoreActiveRecord) {
            try {
              await store.activate(record);
            } catch (rollbackError) {
              const restored = await store.getActive(connectorId).catch(() => null);
              if (
                restored?.digest === record.digest &&
                resolve(restored.root) === resolve(record.root) &&
                staged.every((item) => existsSync(item.original))
              ) {
                clearConnectorLifecycleUninstalled(dataDir, connectorId);
                deleteConnectorUninstallJournal(dataDir, connectorId);
              }
              throw new AggregateError([error, rollbackError], "Connector uninstall failed and rollback failed.", {
                cause: rollbackError,
              });
            }
          }
          if (staged.every((item) => existsSync(item.original))) {
            clearConnectorLifecycleUninstalled(dataDir, connectorId);
            deleteConnectorUninstallJournal(dataDir, connectorId);
          }
          throw error;
        }
        for (const item of staged) {
          try {
            rmSync(item.moved, { force: true, recursive: true });
          } catch {
            // The active pointers are already removed; a stale staged tree is not runnable.
          }
        }
        try {
          if (existsSync(connectorDir) && readdirSync(connectorDir).length === 0) {
            rmSync(connectorDir, { force: true, recursive: true });
          }
        } catch {
          // The install and activation pointers are gone; an empty parent is inert.
        }
        crashPoint("connector-uninstall:after-staged-removal");
        deleteConnectorUninstallJournal(dataDir, connectorId);
      });
    } finally {
      lock.release();
    }
  };
  const resolveManifestFromCatalog = async (connectorId: string, digest?: string): Promise<Record<string, unknown> | null> => {
    const entry = (await freshCatalog()).find(
      (candidate) =>
        candidate.connector_id === connectorId && (digest === undefined ? candidate.latest === true : candidate.digest === digest)
    );
    if (!entry) {
      return null;
    }
    if (options.fetchCatalogManifest) {
      const fetched = await options.fetchCatalogManifest(entry);
      if (!isRecord(fetched) || canonicalManifestKey(fetched) !== entry.connector_key) {
        throw new Error("Signed connector manifest identity does not match the catalog entry.");
      }
      return fetched;
    }
    const core = await loadPinnedCore();
    const identityResolver = ({ registry, repository }: { registry: string; repository: string }) => {
      if (registry === "ghcr.io" && repository === `pdp-connect/connector/${entry.connector_key}`) {
        return core.DEFAULT_OCI_SIGSTORE_CERTIFICATE_IDENTITY;
      }
      return null;
    };
    const download = downloadOperation(registryFetch);
    const limitedTransport = createConfigLimitedFetch(download.fetch, entry.digest);
    const artifact = await download.run(() => core.fetchResolvedArtifact(
      null,
      {
        artifactKind: "pdpp-collection-profile",
        connectorId: entry.connector_id,
        connectorKey: entry.connector_key,
        entrypointPath: "dist/collection-profile.mjs",
        manifestPath: "profile/collection-profile.json",
        oci: {
          digest: entry.digest,
          registry: "ghcr.io",
          repository: `pdp-connect/connector/${entry.connector_key}`,
        },
        provenancePath: "provenance.json",
        version: entry.version ?? entry.digest,
      },
      {
        fetchImpl: limitedTransport.fetchImpl,
        ociCertificateIdentityResolver: identityResolver,
        retryOptions: download.retryOptions,
      }
    ));
    const manifest = catalogManifest(artifact);
    if (!manifest || canonicalManifestKey(manifest) !== entry.connector_key) {
      throw new Error("Signed connector manifest identity does not match the catalog entry.");
    }
    return manifest;
  };
  return {
    addLocalSource: (sourcePath) => localSourceStore.add(sourcePath),
    catalog,
    catalogView,
    displayCatalogView,
    releaseCatalogView,
    peekVerifiedCatalog: () => (registryReachFailure ? null : (verifiedCatalog?.view ?? null)),
    install,
    isConnectorRestorePending: (connectorId) => {
      const id = currentConnectorInstallId(connectorId);
      const admission = pendingRestores.get(id);
      return Boolean(admission && !admission.signal?.aborted && !isConnectorLifecycleUninstalled(dataDir, id));
    },
    // State that cannot be read says "not pending": it would otherwise stop every sync of every source. The updater
    // itself fails closed on unreadable state, so no swap starts on it.
    hasPendingSwap: async (connectorId) =>
      (await autoUpdateState.connector(currentConnectorInstallId(connectorId)).catch((): ConnectorAutoUpdateState => ({}))).intent !== undefined,
    reconcileMissingInstalls,
    resolveManifestFromCatalog,
    listLocalSources: () => localSourceStore.list(),
    reloadLocalSource: (sourceId) => localSourceStore.reload(sourceId),
    removeLocalSource: (sourceId) => localSourceStore.remove(sourceId),
    selectLocalSource: (connectorKey, sourceId) => localSourceStore.select(connectorKey, sourceId),
    inspectSelected: (connectorId) => inspectSelectedConnectorArtifact(store, localSourceStore, connectorId),
    installedConnectorIds: async () => (await store.listActive()).map((record) => record.connectorId),
    status: async () => (await listVerifiedActiveConnectors(store)).verified,
    uninstall,
    autoUpdateState,
    reconcileAutoUpdate,
    rollbackToPrevious,
    async update(connectorId, updateOptions) {
      const entries = await freshCatalog();
      const candidate = connectorCatalogInstallTarget(entries, connectorId);
      // A person who was shown a release is told it changed, also when it was withdrawn with no replacement.
      if (!candidate && updateOptions?.expectDigest !== undefined) {
        throw new ConnectorUpdateReleaseChangedError();
      }
      if (!candidate) {
        throw new Error("Connector has no verified update target.");
      }
      if (updateOptions?.expectDigest !== undefined && updateOptions.expectDigest !== candidate.digest) {
        throw new ConnectorUpdateReleaseChangedError();
      }
      if ((updateOptions?.bulk || updateOptions?.expectDigest === undefined) && holdAppliesTo((await autoUpdateState.connector(connectorId)).held, candidate.digest)) {
        throw new ConnectorUpdateReleaseChangedError();
      }
      if (!updateOptions?.unattended) await assertInstallDigestNotSkipped(autoUpdateState, connectorId, candidate.digest);
      assertCatalogEntry(candidate, connectorId, candidate.digest);
      // "Update all" and an update that names no release install only what the classifier would install on its own,
      // judged on the staged bytes. A person who updates one release by name has seen it.
      const reviewFirst = !updateOptions?.unattended && (updateOptions?.bulk === true || updateOptions?.reviewFirst === true);
      // An update that names a release (a page or a queued row that showed it) replaces an install that must still exist.
      // The one that names none is the repair of a package that is not installed, and may install it.
      const requireInstalled = !updateOptions?.unattended && updateOptions?.bulk === true;
      return await installEntry(connectorId, candidate, false, undefined, {
        ...updateOptions,
        ...(reviewFirst ? { reviewFirst } : {}),
        ...(requireInstalled ? { requireInstalled } : {}),
        ...(requireInstalled ? { fenceSync: true } : {}),
      });
    },
  };
}

const DEFAULT_CONNECTOR_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

function connectorInstallTimeoutMs(): number {
  const configured = Number(process.env.PDPP_CONNECTOR_INSTALL_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_CONNECTOR_INSTALL_TIMEOUT_MS;
}

const DEFAULT_CONNECTOR_CATALOG_TTL_MS = 5 * 60 * 1000;

function connectorCatalogTtlMs(): number {
  const configured = Number(process.env.PDPP_CONNECTOR_CATALOG_TTL_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_CONNECTOR_CATALOG_TTL_MS;
}

export class ConnectorInstallTimeoutError extends Error {
  readonly code = "connector_install_timeout";
  constructor(connectorId: string, timeoutMs: number) {
    super(`Connector installation of ${connectorId} exceeded ${String(timeoutMs)} ms and was aborted.`);
    this.name = "ConnectorInstallTimeoutError";
  }
}

/** Default bound for one connector's post-install repair: after it the repair is told to stop. It resumes from its durable rows. */
const DERIVED_REPAIR_TIMEOUT_MS = 15 * 60_000;

/** How long a repair told to stop may take to settle before it is reported as an operator fault. */
const DERIVED_REPAIR_SETTLE_BOUND_MS = 10 * 60_000;

export class ConnectorDerivedRepairStuckError extends Error {
  readonly code = "connector_derived_repair_stuck";
  constructor(connectorId: string, settleBoundMs: number) {
    super(
      `The derived-state repair of ${connectorId} did not stop within ${String(settleBoundMs)} ms of being told to. It may still hold database locks, so later repairs keep waiting for it to end. Operator action: check the database for a blocked write.`
    );
    this.name = "ConnectorDerivedRepairStuckError";
  }
}

export class ConnectorDerivedRepairTimeoutError extends Error {
  readonly code = "connector_derived_repair_timeout";
  constructor(connectorId: string, timeoutMs: number) {
    super(
      `The derived-state repair of ${connectorId} exceeded ${String(timeoutMs)} ms and was stopped; its queued rows stay and the maintenance sweep retries them.`
    );
    this.name = "ConnectorDerivedRepairTimeoutError";
  }
}

/**
 * Run one repair under a wall-clock bound and return when it has really finished. At the bound the signal aborts;
 * the repair is stopped by checking it (before each page, and inside each page's transaction before the cursor
 * moves), and a page already in a database statement is bounded by that statement's own timeout. The caller's
 * chain (one repair at a time) waits for this function, so the next connector's repair never starts beside a
 * repair that may still hold locks. A repair stopped at the bound is reported as the bound, whatever it threw
 * while stopping.
 */
async function runBoundedRepair(
  connectorId: string,
  run: (signal: AbortSignal) => Promise<unknown>,
  timeoutMs: number,
  stuck: { onStuck: (error: Error) => void; settleBoundMs: number }
): Promise<void> {
  const controller = new AbortController();
  let settleTimer: NodeJS.Timeout | undefined;
  let reportedStuck = false;
  const timer = setTimeout(() => {
    controller.abort(new ConnectorDerivedRepairTimeoutError(connectorId, timeoutMs));
    // A repair that does not acknowledge the abort is an operator fault, reported once at its own bound. The chain still
    // waits for it to settle (storage may be held), but nothing user-facing waits on the chain.
    settleTimer = setTimeout(() => {
      reportedStuck = true;
      // This runs in a timer, outside the promise chain; the callback is already guarded.
      stuck.onStuck(new ConnectorDerivedRepairStuckError(connectorId, stuck.settleBoundMs));
    }, stuck.settleBoundMs);
  }, timeoutMs);
  try {
    await run(controller.signal);
  } catch (error) {
    // Once reported as stuck, a later "stopped" report would misname the fault.
    if (reportedStuck) {
      return;
    }
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(timer);
    clearTimeout(settleTimer);
  }
}

/** Reject at the deadline; the work keeps running until it observes the abort. */
async function settleBeforeDeadline<T>(work: Promise<T>, timeoutMs: number, onTimeout: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), timeoutMs);
  });
  try {
    return await Promise.race([work, expired]);
  } catch (error) {
    if (error instanceof ConnectorInstallTimeoutError) {
      work.then(
        () => console.error(`[connector-install] ${error.message} It then completed and stays installed.`),
        (lateError: unknown) =>
          lateError === error
            ? console.error(`[connector-install] ${error.message} It then stopped without activating.`)
            : console.error(`[connector-install] ${error.message} It then failed:`, lateError)
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Call a repair-error reporter so that nothing it does can escape: a synchronous throw, or a rejected promise from an
 * async reporter (which still fits the `void` return type), is logged and swallowed. Callers sit in a timer and at the end
 * of the repair chain, where an escaped error is an uncaught exception or a broken chain. The log call itself is guarded,
 * so a failing logger is not the new boundary either.
 */
function callRepairReporter(
  connectorId: string,
  report: (connectorId: string, error: unknown) => unknown,
  error: unknown
): void {
  const logFailure = (reporterError: unknown): void => {
    try {
      console.error(`[connector-install] Reporting the derived-state repair of ${connectorId} failed:`, reporterError);
    } catch {
      // Nothing more can be done about a logger that throws.
    }
  };
  try {
    Promise.resolve(report(connectorId, error)).catch(logFailure);
  } catch (reporterError) {
    logFailure(reporterError);
  }
}

function reportDerivedRepairError(connectorId: string, error: unknown): void {
  console.error(`[connector-install] Derived-state repair for ${connectorId} failed after install:`, error);
}

/**
 * A catalog release's manifest in the form an install of it has. The core hands the signed declaration beside the
 * profile; an update is judged, and then checked before activation, against the installed form of the same release.
 */
export function catalogManifest(artifact: unknown): Record<string, unknown> | null {
  if (!(isRecord(artifact) && isRecord(artifact.manifest))) return null;
  return artifact.sourceDeclarationBuffer instanceof Uint8Array
    ? withSourceDeclaration(artifact.manifest, artifact.sourceDeclarationBuffer)
    : artifact.manifest;
}

async function loadPinnedCore(): Promise<InstallerCore> {
  return (await import(CORE_MODULE)) as InstallerCore;
}

interface KeptCatalogSnapshot {
  readonly entries: readonly ConnectorCatalogEntry[];
  readonly fetchedAt: string;
  readonly generatedAt?: string;
}

/** Reads the kept catalog, re-checking every entry; anything unreadable or invalid counts as none kept. */
function readCatalogSnapshotFile(dataDir: string): KeptCatalogSnapshot | null {
  const snapshotFile = join(dataDir, CATALOG_SNAPSHOT_FILE);
  try {
    const parsed = JSON.parse(readFileSync(snapshotFile, "utf8")) as Record<string, unknown>;
    if (
      !isRecord(parsed) ||
      !Array.isArray(parsed.entries) ||
      typeof parsed.fetched_at !== "string" ||
      !Number.isFinite(Date.parse(parsed.fetched_at))
    ) {
      return null;
    }
    const entries = parsed.entries as ConnectorCatalogEntry[];
    for (const entry of entries) {
      assertCatalogEntry(entry, entry.connector_id, entry.digest);
    }
    return {
      entries,
      fetchedAt: parsed.fetched_at,
      ...(typeof parsed.generated_at === "string" ? { generatedAt: parsed.generated_at } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The kept catalog only if it is not older than the high-water mark; otherwise
 * serving it would be a rollback (a newer catalog was accepted since it was kept).
 */
function keptWithinHighWater(
  kept: KeptCatalogSnapshot | null,
  highWater: string | null
): KeptCatalogSnapshot | null {
  if (!kept || !highWater) return kept;
  if (kept.generatedAt && Number.isFinite(Date.parse(highWater))) {
    return Date.parse(kept.generatedAt) >= Date.parse(highWater) ? kept : null;
  }
  const keptMark = kept.entries.map((entry) => entry.digest).sort().join(",");
  return (kept.generatedAt ?? keptMark) === highWater ? kept : null;
}

/** Written only after a fetch passed every check; atomic so a crash never leaves half a file. */
function writeCatalogSnapshotFile(path: string, snapshot: KeptCatalogSnapshot): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(
    temp,
    JSON.stringify({
      entries: snapshot.entries,
      fetched_at: snapshot.fetchedAt,
      ...(snapshot.generatedAt ? { generated_at: snapshot.generatedAt } : {}),
      schema: 1,
    })
  );
  renameSync(temp, path);
}

class CatalogWaitExpiredError extends Error {
  constructor(waitMs: number) {
    super(`The connector registry did not answer within ${waitMs} ms.`);
    this.name = "CatalogWaitExpiredError";
  }
}

async function withinCatalogWait<T>(run: (bounded: boolean, signal?: AbortSignal) => Promise<T>, waitMs: number | null, onTimeout?: () => T | undefined): Promise<T> {
  if (waitMs === null) return run(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const expired = new Promise<T>((complete, reject) => {
    timer = setTimeout(() => {
      controller.abort(new CatalogWaitExpiredError(waitMs));
      const fallback = onTimeout?.();
      if (fallback === undefined) {
        reject(new CatalogWaitExpiredError(waitMs));
      } else {
        complete(fallback);
      }
    }, waitMs);
  });
  const work = run(true, controller.signal);
  work.catch(() => undefined);
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/**
 * True only when the registry could not be asked or did not answer. The pinned
 * core reports that as OciRegistryError reason "unverifiable" (its fetch
 * wrapper drops the cause); every rejection it can make about what it did
 * read has another reason (tampered, misidentified, unsigned, stale-catalog,
 * invalid-catalog, ...). Raw fetch failures and timeouts also count.
 */
export function isRegistryUnreachable(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current instanceof Error && depth < 5; depth += 1) {
    if (current instanceof CatalogWaitExpiredError) return true;
    if (current.name === "OciRegistryError") {
      return (current as { reason?: unknown }).reason === "unverifiable";
    }
    if (current.name === "AbortError" || current.name === "TimeoutError") return true;
    if (current instanceof TypeError && current.message === "fetch failed") return true;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) return true;
    current = current.cause;
  }
  return false;
}

async function loadCatalogFromPinnedCore(
  lastAcceptedGeneratedAt: string | null,
  bounded = false,
  waitMs: number | null = null,
  signal?: AbortSignal
): Promise<ConnectorCatalogSnapshot> {
  const core = await loadPinnedCore();
  const download = downloadOperation(registryFetch);
  const value = (await download.run(() => core.fetchCatalog({
    identity: core.DEFAULT_OCI_SIGSTORE_CERTIFICATE_IDENTITY,
    registry: "ghcr.io",
    // Catalog views use one attempt; fresh installs retain their retry policy.
    ...(bounded ? { timeoutMs: waitMs ?? CATALOG_FALLBACK_WAIT_MS } : {}),
    retryOptions: { ...download.retryOptions, ...(bounded ? { attempts: 1 } : {}) },
    fetchImpl: signal ? abortableBy(signal, download.fetch) : download.fetch,
    ...(lastAcceptedGeneratedAt ? { lastAcceptedGeneratedAt } : {}),
  }))) as { catalog?: { generated_at?: string; connectors?: unknown[] } };
  const connectors = value.catalog?.connectors;
  if (!Array.isArray(connectors)) {
    throw new Error("Verified connector catalog has an invalid shape.");
  }
  const entries = connectors.flatMap(normalizeCatalogConnector);
  const generatedAt = value.catalog?.generated_at;
  return generatedAt ? { entries, generatedAt } : { entries };
}

function optionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function normalizeCatalogConnector(connector: unknown): ConnectorCatalogEntry[] {
  if (
    !isRecord(connector) ||
    typeof connector.connector_key !== "string" ||
    typeof connector.connector_id !== "string"
  ) {
    throw new Error("Verified connector catalog has an invalid connector entry.");
  }
  const connectorKey = connector.connector_key;
  const catalogConnectorId = connector.connector_id;
  const latest = isRecord(connector.latest) ? connector.latest : null;
  const versions = Array.isArray(connector.versions) ? connector.versions : [];
  const runtimeRequirements = isRecord(connector.runtime_requirements) ? connector.runtime_requirements : null;
  const bindings =
    runtimeRequirements && isRecord(runtimeRequirements.bindings)
      ? (runtimeRequirements.bindings as Readonly<Record<string, unknown>>)
      : {};
  const setup = isRecord(connector.setup) ? connector.setup : null;
  const displayName = optionalString(connector, "display_name");
  const tier = optionalString(connector, "tier");
  return versions.map((version): ConnectorCatalogEntry => {
    if (!isRecord(version) || typeof version.version !== "string" || typeof version.digest !== "string") {
      throw new Error("Verified connector catalog has an invalid version entry.");
    }
    const latestVersion = latest?.digest === version.digest;
    const publishedAt = latestVersion && latest ? optionalString(latest, "published_at") : null;
    return {
      bindings,
      catalog_connector_id: catalogConnectorId,
      connector_id: connectorKey,
      connector_key: connectorKey,
      digest: version.digest,
      latest: latestVersion,
      setup_modality: setup ? optionalString(setup, "modality") : null,
      version: version.version,
      ...(displayName ? { display_name: displayName } : {}),
      ...(publishedAt ? { published_at: publishedAt } : {}),
      ...(tier ? { tier } : {}),
    };
  });
}

type FetchLike = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1]
) => Response | Promise<Response>;

function extractManifestLayerDigests(buffer: Buffer): {
  readonly configDigest: string | null;
  readonly profileDigest: string | null;
} | null {
  try {
    const manifest = JSON.parse(buffer.toString("utf8")) as {
      config?: { digest?: unknown };
      layers?: unknown;
    };
    const configDigest = typeof manifest.config?.digest === "string" ? manifest.config.digest : null;
    let profileDigest: string | null = null;
    if (Array.isArray(manifest.layers)) {
      const profileLayer = (manifest.layers as Array<{ digest?: unknown; mediaType?: unknown }>).find(
        (layer) => layer.mediaType === "application/vnd.pdpp.connector.profile.v1+json"
      );
      profileDigest = typeof profileLayer?.digest === "string" ? profileLayer.digest : null;
    }
    return { configDigest, profileDigest };
  } catch {
    return null;
  }
}

export function createConfigLimitedFetch(
  baseFetch: FetchLike,
  expectedManifestDigest?: string
): {
  readonly fetchImpl: typeof fetch;
  readonly configDigest: () => string | null;
} {
  let discoveredConfigDigest: string | null = null;
  let discoveredProfileDigest: string | null = null;
  const fetchImpl: typeof fetch = async (input, init) => {
    const response = await baseFetch(input, init);
    let requestUrl: string;
    if (typeof input === "string") {
      requestUrl = input;
    } else if (input instanceof URL) {
      requestUrl = input.href;
    } else {
      requestUrl = input.url;
    }
    const parsedUrl = new URL(requestUrl);
    const manifestMatch = MANIFEST_REQUEST.exec(parsedUrl.pathname);
    const isExpectedManifest =
      manifestMatch !== null && (!expectedManifestDigest || manifestMatch[1] === expectedManifestDigest);
    const blobMatch = BLOB_REQUEST.exec(parsedUrl.pathname);
    const isBoundedBlob =
      blobMatch?.[1] !== undefined &&
      (blobMatch[1] === discoveredConfigDigest || blobMatch[1] === discoveredProfileDigest);
    if (isBoundedBlob) {
      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isSafeInteger(contentLength) && contentLength > MAX_CONFIG_BYTES) {
        throw new Error("Connector OCI config exceeds the 1 MiB RI limit.");
      }
    }
    const originalArrayBuffer = response.arrayBuffer.bind(response);
    let bufferPromise: Promise<Buffer> | null = null;
    const readBuffer = async (): Promise<Buffer> => {
      if (!bufferPromise) {
        bufferPromise = originalArrayBuffer().then((arrayBuffer) => {
          const buffer = Buffer.from(arrayBuffer);
          if (isBoundedBlob && buffer.length > MAX_CONFIG_BYTES) {
            throw new Error("Connector OCI config or profile exceeds the 1 MiB RI limit.");
          }
          if (isExpectedManifest) {
            const layerDigests = extractManifestLayerDigests(buffer);
            // An unrelated or malformed response at a manifest-shaped path
            // must not erase a digest already read from the OCI manifest.
            if (layerDigests?.configDigest) {
              discoveredConfigDigest = layerDigests.configDigest;
              if (layerDigests.profileDigest) {
                discoveredProfileDigest = layerDigests.profileDigest;
              }
            }
          }
          return buffer;
        });
      }
      return bufferPromise;
    };
    Object.defineProperties(response, {
      arrayBuffer: {
        configurable: true,
        value: async () => {
          const buffer = await readBuffer();
          return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
        },
      },
      json: {
        configurable: true,
        value: async () => JSON.parse((await readBuffer()).toString("utf8")),
      },
      text: {
        configurable: true,
        value: async () => (await readBuffer()).toString("utf8"),
      },
    });
    return response;
  };
  return { configDigest: () => discoveredConfigDigest, fetchImpl };
}

/** Where packages come from. Production uses the published registry; a test serves its own. */
export interface PackageSource {
  /** Installer-core options a test registry needs, such as its allowed name and signature verifier. */
  readonly coreOptions?: Readonly<Record<string, unknown>>;
  readonly fetch: typeof fetch;
  readonly registry: string;
}

const PUBLISHED_SOURCE: PackageSource = { fetch: registryFetch, registry: "ghcr.io" };

function abortableBy(signal: AbortSignal, baseFetch: typeof fetch): typeof fetch {
  return (input, init) =>
    baseFetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
}

export async function installPinnedArtifact(
  root: string,
  entry: ConnectorCatalogEntry,
  signal: AbortSignal,
  source: PackageSource = PUBLISHED_SOURCE
): Promise<PinnedInstallResult> {
  const core = await loadPinnedCore();
  // The check before the install and the install are one operation: a refusal in the first stops the second.
  const download = downloadOperation(source.fetch);
  const coreOptions = {
    ...source.coreOptions,
    retryOptions: { ...(source.coreOptions?.retryOptions as object | undefined), ...download.retryOptions },
  };
  const abortableFetch = abortableBy(signal, download.fetch);
  const identityResolver = ({ registry, repository }: { registry: string; repository: string }) => {
    if (registry === source.registry && repository === `pdp-connect/connector/${entry.connector_key}`) {
      return core.DEFAULT_OCI_SIGSTORE_CERTIFICATE_IDENTITY;
    }
    return null;
  };
  const preflightTransport = createConfigLimitedFetch(abortableFetch, entry.digest);
  const preflight = await download.run(() => core.fetchResolvedArtifact(
    null,
    {
      artifactKind: "pdpp-collection-profile",
      connectorId: entry.connector_id,
      connectorKey: entry.connector_key,
      entrypointPath: "dist/collection-profile.mjs",
      manifestPath: "profile/collection-profile.json",
      oci: {
        ...(entry.config_digest ? { configDigest: entry.config_digest } : {}),
        digest: entry.digest,
        registry: source.registry,
        repository: `pdp-connect/connector/${entry.connector_key}`,
      },
      provenancePath: "provenance.json",
      version: entry.version ?? entry.digest,
    },
    {
      ...coreOptions,
      fetchImpl: preflightTransport.fetchImpl,
      ociCertificateIdentityResolver: identityResolver,
    }
  ));
  const verifiedSourceDeclaration =
    isRecord(preflight) && preflight.sourceDeclarationBuffer instanceof Uint8Array
      ? preflight.sourceDeclarationBuffer
      : null;
  if (verifiedSourceDeclaration === null) {
    throw new Error("Pinned installer core did not return the verified source declaration.");
  }
  const preflightOci = isRecord(preflight) && isRecord(preflight.oci) ? preflight.oci : null;
  const configDigest = preflightOci && typeof preflightOci.configDigest === "string" ? preflightOci.configDigest : null;
  if (!(configDigest && DIGEST.test(configDigest)) || (entry.config_digest && entry.config_digest !== configDigest)) {
    throw new Error(
      `OCI preflight config digest does not match the verified install identity (catalog=${entry.config_digest ?? "none"}, manifest=${configDigest ?? "none"}).`
    );
  }
  const limitedTransport = createConfigLimitedFetch(abortableFetch, entry.digest);
  await download.run(() => core.installFromLock({
    ...coreOptions,
    fetchImpl: limitedTransport.fetchImpl,
    installRoot: root,
    layout: "source",
    lock: {
      connectors: [
        {
          artifactKind: "pdpp-collection-profile",
          connectorId: entry.connector_id,
          connectorKey: entry.connector_key,
          entrypointPath: "dist/collection-profile.mjs",
          manifestPath: "profile/collection-profile.json",
          oci: {
            configDigest,
            digest: entry.digest,
            registry: source.registry,
            repository: `pdp-connect/connector/${entry.connector_key}`,
          },
          provenancePath: "provenance.json",
          version: entry.version ?? entry.digest,
        },
      ],
      lockVersion: "2.0",
    },
    maxConfigBytes: MAX_CONFIG_BYTES,
    ociCertificateIdentityResolver: identityResolver,
    source: null,
  }));
  const installedConfigDigest = limitedTransport.configDigest();
  if (!installedConfigDigest || installedConfigDigest !== configDigest) {
    throw new Error(
      `OCI install config digest was not confirmed by the transport (preflight=${configDigest}, manifest=${installedConfigDigest ?? "none"}).`
    );
  }
  normalizeCoreInstallLayout(root, entry.connector_id, verifiedSourceDeclaration);
  return {
    configDigest,
    sourceDeclarationSha256: sha256(verifiedSourceDeclaration),
  };
}

export function normalizeCoreInstallLayout(
  root: string,
  connectorId: string,
  verifiedSourceDeclaration: Uint8Array
): void {
  const coreRoot = join(root, "collection-profiles", connectorId);
  const sourceDeclarationPath = confinedFile(coreRoot, SOURCE_DECLARATION_PATH);
  if (!sourceDeclarationPath) {
    throw new Error("Pinned installer core produced an incomplete collection-profile layout.");
  }
  const sidecar = readConfinedFile(
    checkConfinedFile(coreRoot, SOURCE_DECLARATION_PATH, "Staged source declaration"),
    MAX_CONFIG_BYTES, "Staged source declaration exceeds the 1 MiB RI limit."
  );
  if (!sidecar.equals(Buffer.from(verifiedSourceDeclaration))) {
    throw new Error("Staged source declaration does not match installer-core verification.");
  }

  for (const name of ["profile", "dist", "provenance.json", "source-declaration.json"]) {
    const source = join(coreRoot, name);
    if (!existsSync(source)) {
      throw new Error("Pinned installer core produced an incomplete collection-profile layout.");
    }
    renameSync(source, join(root, name));
  }
  for (const name of ["licenses", "assets"]) {
    const source = join(coreRoot, name);
    if (existsSync(source)) {
      renameSync(source, join(root, name));
    }
  }
  if (readdirSync(coreRoot).length !== 0) {
    throw new Error("Pinned installer core produced unexpected collection-profile files.");
  }
}
