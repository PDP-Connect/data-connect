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
import { crashPoint } from "../crash-point.ts";
import { canonicalConnectorKey } from "../connector-key.ts";
import { BindingDeclarationError, parseManifestJsonText } from "../../runtime/binding-declarations.ts";
import { snapshotSourceDeclaration } from "../source-declaration.ts";
import {
  assertConnectorLifecycleAvailable,
  clearConnectorLifecycleUninstalled,
  markConnectorLifecycleUninstalled,
  withConnectorLifecycleLock,
} from "../connector-lifecycle-lock.ts";
import {
  deleteConnectorUninstallJournal,
  listConnectorUninstallJournalIds,
  reconcileConnectorUninstallJournal,
  writeConnectorUninstallJournal,
  type ConnectorUninstallRootMove,
} from "../connector-uninstall-journal.ts";
import { acquireDirectoryLock, type DirectoryLock } from "./directory-lock.ts";
import {
  discardRepairBackup,
  installTransactionPrefix,
  removeFolderOrExplain,
  replaceRoot,
  restoreAbandonedRoot,
} from "./root-swap.ts";
import {
  checkConfinedFile,
  createFileLocalConnectorSourceStore,
  inspectActiveLocalConnectorSource,
  type LocalConnectorSourceRecord,
  type LocalConnectorSourceStore,
  readConfinedFile,
} from "./local-source.ts";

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
          "INSERT INTO connector_installs(connector_id, record_json, updated_at) VALUES ($1, $2, clock_timestamp()::text) ON CONFLICT(connector_id) DO UPDATE SET record_json = EXCLUDED.record_json, updated_at = EXCLUDED.updated_at",
          [record.connectorId, value]
        );
        return;
      }
      (await sqlite()).execDynamicSqlAcknowledged(
        `INSERT INTO connector_installs(connector_id, record_json, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(connector_id) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at`,
        [record.connectorId, value]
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

function assertNoSymlinkComponents(path: string): void {
  let current: string = sep;
  for (const part of resolve(path).slice(sep.length).split(sep)) {
    if (!part) {
      continue;
    }
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error("Connector install path contains a symbolic-link component.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
  }
}

function removePublishedRootSafely(root: string, dataDir: string, connectorId: string, digest: string): void {
  const expectedRoot = resolve(dataDir, "connectors", connectorId, digest);
  if (resolve(root) !== expectedRoot) {
    return;
  }
  try {
    assertNoSymlinkComponents(root);
  } catch {
    // Never follow a path that became symlinked while compensating a failed install.
    return;
  }
  removeFolderOrExplain(root);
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
  assertNoSymlinkComponents(dataDir);
  return acquireDirectoryLock(dataDir, ".connector-install.lock", "Another connector installation is in progress.");
}

function acquireCatalogStateLock(dataDir: string): () => void {
  assertNoSymlinkComponents(dataDir);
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
  const configuredDataDir = resolve(dataDir ?? process.env.PDPP_DATA_DIR ?? join(process.cwd(), "data"));
  const expectedRoot = resolve(configuredDataDir, "connectors", active.connectorId, active.digest);
  if (normalizedRoot !== expectedRoot || resolve(active.root) !== normalizedRoot) {
    throw new Error("Active connector root is outside the connector data directory.");
  }
  assertNoSymlinkComponents(normalizedRoot);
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
    manifest: withVerifiedSourceDeclaration(normalizedRoot, active, manifest),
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
  active: ConnectorInstallRecord,
  manifest: Record<string, unknown>
): Record<string, unknown> {
  if (active.sourceDeclarationSha256 === undefined) {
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
  if (sha256(bytes) !== active.sourceDeclarationSha256) {
    throw new Error("Active source declaration bytes failed integrity verification.");
  }
  const declaration = snapshotSourceDeclaration(JSON.parse(bytes.toString("utf8")));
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
    manifest: manifestRecord,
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
  provenance: InstalledManifestProvenance
) => Promise<unknown>;

function installedManifestProvenance(record: ConnectorInstallRecord): InstalledManifestProvenance {
  return { sourceDeclarationVerified: record.sourceDeclarationSha256 !== undefined };
}

/**
 * Retained records are copies of active records, kept when another digest becomes active. Selecting
 * that digest again then reuses its root, which a run may still be using, instead of deleting it and
 * downloading it again. Only a record that was trusted as active is retained: a root that was never
 * active has none, so nothing it contains vouches for itself. The record is read only as a regular
 * file inside the retained directory; a symbolic link reads as absent, because whoever planted it
 * chose the hashes.
 */
function retainedRecordDir(dataDir: string): string {
  return join(dataDir, "connectors", ".retained");
}

function retainedRecordName(connectorId: string, digest: string): string {
  return `${connectorId}-${digest.replace(":", "-")}.json`;
}

function retainRecord(dataDir: string, record: ConnectorInstallRecord): void {
  const dir = retainedRecordDir(dataDir);
  assertNoSymlinkComponents(dir);
  mkdirSync(dir, { recursive: true });
  assertNoSymlinkComponents(dir);
  const path = join(dir, retainedRecordName(record.connectorId, record.digest));
  writeFileSync(`${path}.${process.pid}.tmp`, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(`${path}.${process.pid}.tmp`, path);
}

/** The retained record of `entry`'s digest, verified against the bytes now at `root`; null otherwise. */
function verifiedRetainedRecord(
  root: string,
  entry: ConnectorCatalogEntry,
  dataDir: string
): ConnectorInstallRecord | null {
  try {
    const dir = retainedRecordDir(dataDir);
    assertNoSymlinkComponents(dir);
    const file = checkConfinedFile(dir, retainedRecordName(entry.connector_id, entry.digest), "Retained record");
    // The record holds the profile (at most MAX_CONFIG_BYTES) and a few short fields.
    const retained: ConnectorInstallRecord = JSON.parse(readConfinedFile(file, 2 * MAX_CONFIG_BYTES).toString("utf8"));
    if (
      retained.digest !== entry.digest ||
      (entry.config_digest !== undefined && retained.configDigest !== entry.config_digest)
    ) {
      return null;
    }
    return verifyStoredRecord(root, { ...retained, root }, dataDir);
  } catch {
    return null;
  }
}

/**
 * Makes a verified record the active install and registers its manifest. Every install path ends here:
 * a fresh publication, the reuse of an active or retained record and a repair. The record's hashes come
 * from a verified artifact or from a record that was trusted as active, never from the folder they
 * describe. The record it replaces is retained. A failure before the registry commits puts the previous
 * active record (or none) back.
 */
async function activateVerifiedRecord(options: {
  readonly dataDir: string;
  readonly previousActive: ConnectorInstallRecord | null;
  readonly record: ConnectorInstallRecord;
  readonly registerManifest: RegisterInstalledManifest;
  readonly signal: AbortSignal;
  readonly store: ConnectorInstallStore;
}): Promise<ConnectorInstallRecord> {
  const { previousActive, record, signal, store } = options;
  try {
    const verified = verifyStoredRecord(record.root, record, options.dataDir);
    signal.throwIfAborted();
    if (previousActive && previousActive.digest !== verified.digest) {
      retainRecord(options.dataDir, previousActive);
    }
    await store.activate(verified);
    crashPoint("connector-install:after-activate");
    // Last abort point. registerManifest commits the registry manifest on its
    // own connection; rolling back the activation after that would leave the
    // two disagreeing, so a deadline during or after it lets the install finish.
    signal.throwIfAborted();
    await options.registerManifest(verified.manifest, installedManifestProvenance(verified));
    crashPoint("connector-install:after-register");
    return verified;
  } catch (error) {
    if (previousActive) {
      await store.activate(previousActive);
    } else {
      await store.deactivate(record.connectorId);
    }
    throw error;
  }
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
type InstallArtifact = (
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

interface PublicationOptions {
  readonly connectorId: string;
  readonly dataDir: string;
  readonly entry: ConnectorCatalogEntry;
  readonly existing: ConnectorInstallRecord | null;
  readonly installArtifact: InstallArtifact;
  readonly registerManifest: RegisterInstalledManifest;
  readonly root: string;
  readonly signal: AbortSignal;
  readonly store: ConnectorInstallStore;
}

/**
 * Stages the artifact in a transaction beside the root and reads its verified record (rooted at the
 * staged copy), then hands it to `use`. The transaction is removed when `use` settles.
 */
async function withStagedArtifact<T>(
  options: PublicationOptions,
  use: (staged: ConnectorInstallRecord) => Promise<T>
): Promise<T> {
  const transaction = mkdtempSync(join(dirname(options.root), installTransactionPrefix(options.root)));
  try {
    const staged = join(transaction, "next");
    const installed = installResultOf(await options.installArtifact(staged, options.entry, options.signal));
    options.signal.throwIfAborted();
    const verifiedEntry = installed.configDigest
      ? { ...options.entry, config_digest: installed.configDigest }
      : options.entry;
    assertCatalogEntry(verifiedEntry, options.connectorId, options.entry.digest);
    return await use(readVerifiedRecord(staged, verifiedEntry, installed.sourceDeclarationSha256));
  } finally {
    rmSync(transaction, { force: true, recursive: true });
  }
}

/** Ordinary publication: move the staged copy to the free root, then activate. A failure removes the root. */
async function publishStaged(
  staged: ConnectorInstallRecord,
  options: PublicationOptions
): Promise<ConnectorInstallRecord> {
  renameSync(staged.root, options.root);
  crashPoint("connector-install:after-publish");
  try {
    const record = { ...staged, root: options.root };
    return await activateVerifiedRecord({ ...options, previousActive: options.existing, record });
  } catch (error) {
    try {
      removePublishedRootSafely(options.root, options.dataDir, options.connectorId, options.entry.digest);
    } catch (removeError) {
      const removal = removeError instanceof Error ? removeError.message : String(removeError);
      const original = error instanceof Error ? error.message : String(error);
      throw new Error(`${original}; ${removal}`, { cause: error });
    }
    throw error;
  }
}

function prepareConnectorDir(dataDir: string, connectorId: string): string {
  assertNoSymlinkComponents(dataDir);
  const connectorsDir = join(dataDir, "connectors");
  assertNoSymlinkComponents(connectorsDir);
  mkdirSync(connectorsDir, { recursive: true });
  const connectorDir = join(connectorsDir, connectorId);
  assertNoSymlinkComponents(connectorDir);
  mkdirSync(connectorDir, { recursive: true });
  assertNoSymlinkComponents(connectorDir);
  return connectorDir;
}

/**
 * A kill during a repair, after the recorded root was moved aside and before the replacement was
 * published, leaves the active record naming a missing root. Put the saved root back before the
 * install looks at the root, so the retry does not depend on a new download.
 */
function restoreAbandonedActiveRoot(existing: ConnectorInstallRecord | null, connectorDir: string): void {
  if (!existing || existsSync(existing.root) || resolve(existing.root) !== resolve(connectorDir, existing.digest)) {
    return;
  }
  try {
    restoreAbandonedRoot(existing.root);
  } catch {
    // The install then publishes the verified artifact, as it does for any missing root.
  }
}

export interface ConnectorInstallService {
  catalog: () => Promise<readonly ConnectorCatalogEntry[]>;
  install: (connectorId: string, digest: string) => Promise<ConnectorInstallRecord>;
  resolveManifestFromCatalog?: (connectorId: string) => Promise<Record<string, unknown> | null>;
  inspectSelected: (connectorId: string) => Promise<SelectedConnectorArtifact>;
  /** Ids of active installs, read from the store without verifying their bytes. */
  installedConnectorIds?: () => Promise<readonly string[]>;
  addLocalSource?: (sourcePath: string) => Promise<LocalConnectorSourceRecord>;
  listLocalSources?: () => Promise<readonly LocalConnectorSourceRecord[]>;
  reloadLocalSource?: (sourceId: string) => Promise<LocalConnectorSourceRecord>;
  removeLocalSource?: (sourceId: string) => Promise<void>;
  selectLocalSource?: (connectorKey: string, sourceId: string | null) => Promise<void>;
  status: () => Promise<readonly ConnectorInstallRecord[]>;
  update: (connectorId: string) => Promise<ConnectorInstallRecord>;
  uninstall: (connectorKey: string) => Promise<void>;
}

export function createConnectorInstallService(options: {
  readonly dataDir?: string;
  readonly store?: ConnectorInstallStore;
  readonly catalogLoader?: () => Promise<readonly ConnectorCatalogEntry[] | ConnectorCatalogSnapshot>;
  /** Test seam; production always delegates OCI verification to the pinned core. */
  readonly installArtifact?: InstallArtifact;
  readonly localSourceStore?: LocalConnectorSourceStore;
  /** Runs inside the install locks, so it must be bounded: persist the manifest, nothing O(records). */
  readonly registerManifest: RegisterInstalledManifest;
  /**
   * Repairs state derived from the connector's existing records. It is
   * O(records), so it runs after the install locks are released and the
   * install has returned. A failure is reported, not rolled back.
   */
  readonly repairManifestDerivedState?: (manifest: Record<string, unknown>) => Promise<unknown>;
  readonly onDerivedRepairError?: (connectorId: string, error: unknown) => void;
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
  let verifiedCatalog: { entries: readonly ConnectorCatalogEntry[]; refreshAt: number } | undefined;
  let catalogRefresh: Promise<readonly ConnectorCatalogEntry[]> | undefined;
  const catalogTtlMs = connectorCatalogTtlMs();
  const loadCatalog = async (): Promise<readonly ConnectorCatalogEntry[]> => {
    const release = acquireCatalogStateLock(dataDir);
    try {
      const previousHighWater = await store.getCatalogHighWater();
      const loaded = options.catalogLoader
        ? await options.catalogLoader()
        : await loadCatalogFromPinnedCore(previousHighWater);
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
        snapshot.generatedAt &&
        previousHighWater &&
        Number.isFinite(Date.parse(previousHighWater)) &&
        Date.parse(snapshot.generatedAt) < Date.parse(previousHighWater)
      ) {
        throw new Error("Catalog rollback refused by high-water mark.");
      }
      await store.setCatalogHighWater(highWater);
      return snapshot.entries;
    } finally {
      release();
    }
  };
  const refreshCatalog = (): Promise<readonly ConnectorCatalogEntry[]> => {
    // Concurrent callers share one fetch. Only verified output reaches
    // verifiedCatalog (refreshAt: epoch ms when catalog() fetches again). A
    // failure throws, so install and update never act on an older copy; it is
    // logged and moves refreshAt once, whoever started the fetch.
    catalogRefresh ??= loadCatalog()
      .then(
        (entries) => {
          verifiedCatalog = { entries, refreshAt: Date.now() + catalogTtlMs };
          return entries;
        },
        (error: unknown) => {
          if (verifiedCatalog) {
            verifiedCatalog = { entries: verifiedCatalog.entries, refreshAt: Date.now() + catalogTtlMs };
            console.error(
              "[connector-install] Connector catalog refresh failed; serving the last verified copy.",
              error
            );
          }
          throw error;
        }
      )
      .finally(() => {
        catalogRefresh = undefined;
      });
    return catalogRefresh;
  };
  const catalog = async (): Promise<readonly ConnectorCatalogEntry[]> => {
    // Read path for GET /v1/owner/connector-install/catalog, which the console
    // requests on every render of Add a source. If a refresh fails, the last
    // verified copy keeps being served. The failure is logged once, in refreshCatalog.
    if (verifiedCatalog && Date.now() < verifiedCatalog.refreshAt) {
      return verifiedCatalog.entries;
    }
    try {
      return await refreshCatalog();
    } catch (error) {
      if (!verifiedCatalog) {
        throw error;
      }
      return verifiedCatalog.entries;
    }
  };
  const installEntryCore = async (
    connectorId: string,
    entry: ConnectorCatalogEntry,
    signal: AbortSignal
  ): Promise<ConnectorInstallRecord> => {
      const root = join(dataDir, "connectors", connectorId, entry.digest);
      const connectorDir = prepareConnectorDir(dataDir, connectorId);
      const existing = await store.getActive(connectorId);
      restoreAbandonedActiveRoot(existing, connectorDir);
      const publication: PublicationOptions = {
        connectorId,
        dataDir,
        entry,
        existing,
        installArtifact: options.installArtifact ?? installPinnedArtifact,
        registerManifest: options.registerManifest,
        root,
        signal,
        store,
      };
      const recorded = existing?.digest === entry.digest && resolve(existing.root) === resolve(root);
      if (recorded && existsSync(root)) {
        if (entry.config_digest !== undefined && existing.configDigest !== entry.config_digest) {
          throw new Error("Connector digest root already exists without a matching active record.");
        }
        if ((await inspectActiveConnector(store, connectorId)).status === "active") {
          discardRepairBackup(root);
          return await activateVerifiedRecord({ ...publication, previousActive: existing, record: existing });
        }
        // The recorded root no longer verifies. It is set aside only once the replacement is staged.
        try {
          assertNoSymlinkComponents(root);
        } catch (error) {
          throw new Error(
            `The connector folder ${root} is a symbolic link, which the installer will not delete. Remove the link by hand, then install again.`,
            { cause: error }
          );
        }
        return await withStagedArtifact(publication, (staged) =>
          replaceRoot(root, () => publishStaged(staged, publication))
        );
      }
      // No active record covers a root found here. An earlier active digest has a retained record;
      // otherwise a kill between publish and activation left it, and its own bytes cannot vouch for it.
      const retained = verifiedRetainedRecord(root, entry, dataDir);
      if (retained) {
        return await activateVerifiedRecord({ ...publication, previousActive: existing, record: retained });
      }
      removePublishedRootSafely(root, dataDir, connectorId, entry.digest);
      if (existsSync(root)) {
        throw new Error("Connector digest root already exists without a matching active record.");
      }
      return await withStagedArtifact(publication, (staged) => publishStaged(staged, publication));
  };
  const installTimeoutMs = options.installTimeoutMs ?? connectorInstallTimeoutMs();
  const derivedRepairs = new Map<string, Promise<void>>();
  const scheduleDerivedRepair = (record: ConnectorInstallRecord): void => {
    const repair = options.repairManifestDerivedState;
    if (!repair) {
      return;
    }
    // One repair per connector at a time; a newer install queues behind the older one.
    const previous = derivedRepairs.get(record.connectorId) ?? Promise.resolve();
    const next = previous
      .then(() => repair(record.manifest))
      .then(
        () => undefined,
        (error: unknown) => {
          (options.onDerivedRepairError ?? reportDerivedRepairError)(record.connectorId, error);
        }
      );
    derivedRepairs.set(record.connectorId, next);
    void next.finally(() => {
      if (derivedRepairs.get(record.connectorId) === next) derivedRepairs.delete(record.connectorId);
    });
  };
  const installEntry = async (connectorId: string, entry: ConnectorCatalogEntry): Promise<ConnectorInstallRecord> => {
    const lock = acquireInstallLock(dataDir);
    const deadline = new AbortController();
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
            deadline.signal.throwIfAborted();
            const record = await installEntryCore(connectorId, entry, deadline.signal);
            clearConnectorLifecycleUninstalled(dataDir, connectorId);
            return record;
          },
          { signal: deadline.signal }
        );
      } finally {
        lock.release();
      }
    })();
    // Registered here, outside the lifecycle lock, so the repair never inherits it.
    work.then(scheduleDerivedRepair, () => undefined);
    return await settleBeforeDeadline(work, installTimeoutMs, () => {
      const error = new ConnectorInstallTimeoutError(connectorId, installTimeoutMs);
      lock.markTimedOut();
      deadline.abort(error);
      return error;
    });
  };
  const install = async (connectorId: string, digest: string): Promise<ConnectorInstallRecord> => {
    const entry = (await refreshCatalog()).find(
      (candidate) => candidate.connector_id === connectorId && candidate.digest === digest
    );
    if (!entry) {
      throw new Error("Connector digest is not present in the verified catalog.");
    }
    assertCatalogEntry(entry, connectorId, digest);
    return await installEntry(connectorId, entry);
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
        assertNoSymlinkComponents(dataDir);
        assertNoSymlinkComponents(connectorDir);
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
        markConnectorLifecycleUninstalled(dataDir, connectorId);
        crashPoint("connector-uninstall:after-marker");
        const staged: Array<{ original: string; moved: string }> = [];
        let restoreActiveRecord = false;
        try {
          for (const move of rootMoves) {
            assertNoSymlinkComponents(move.original);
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
  const resolveManifestFromCatalog = async (connectorId: string): Promise<Record<string, unknown> | null> => {
    const entry = (await refreshCatalog()).find(
      (candidate) => candidate.connector_id === connectorId && candidate.latest === true
    );
    if (!entry) {
      return null;
    }
    const core = await loadPinnedCore();
    const identityResolver = ({ registry, repository }: { registry: string; repository: string }) => {
      if (registry === "ghcr.io" && repository === `pdp-connect/connector/${entry.connector_key}`) {
        return core.DEFAULT_OCI_SIGSTORE_CERTIFICATE_IDENTITY;
      }
      return null;
    };
    const limitedTransport = createConfigLimitedFetch(fetch, entry.digest);
    const artifact = await core.fetchResolvedArtifact(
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
      }
    );
    const manifest = isRecord(artifact) && isRecord(artifact.manifest) ? artifact.manifest : null;
    if (!manifest || canonicalManifestKey(manifest) !== entry.connector_key) {
      throw new Error("Signed connector manifest identity does not match the catalog entry.");
    }
    return manifest;
  };
  return {
    addLocalSource: (sourcePath) => localSourceStore.add(sourcePath),
    catalog,
    install,
    resolveManifestFromCatalog,
    listLocalSources: () => localSourceStore.list(),
    reloadLocalSource: (sourceId) => localSourceStore.reload(sourceId),
    removeLocalSource: (sourceId) => localSourceStore.remove(sourceId),
    selectLocalSource: (connectorKey, sourceId) => localSourceStore.select(connectorKey, sourceId),
    inspectSelected: (connectorId) => inspectSelectedConnectorArtifact(store, localSourceStore, connectorId),
    installedConnectorIds: async () => (await store.listActive()).map((record) => record.connectorId),
    status: async () => (await listVerifiedActiveConnectors(store)).verified,
    uninstall,
    async update(connectorId) {
      const entries = await refreshCatalog();
      const candidates = entries.filter((entry) => entry.connector_id === connectorId);
      const candidate = candidates.find((entry) => entry.latest === true);
      if (!candidate) {
        throw new Error("Connector has no verified update target.");
      }
      assertCatalogEntry(candidate, connectorId, candidate.digest);
      return await installEntry(connectorId, candidate);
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

function reportDerivedRepairError(connectorId: string, error: unknown): void {
  console.error(`[connector-install] Derived-state repair for ${connectorId} failed after install:`, error);
}

async function loadPinnedCore(): Promise<InstallerCore> {
  return (await import(CORE_MODULE)) as InstallerCore;
}

async function loadCatalogFromPinnedCore(lastAcceptedGeneratedAt: string | null): Promise<ConnectorCatalogSnapshot> {
  const core = await loadPinnedCore();
  const value = (await core.fetchCatalog({
    identity: core.DEFAULT_OCI_SIGSTORE_CERTIFICATE_IDENTITY,
    registry: "ghcr.io",
    ...(lastAcceptedGeneratedAt ? { lastAcceptedGeneratedAt } : {}),
  })) as { catalog?: { generated_at?: string; connectors?: unknown[] } };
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

async function installPinnedArtifact(
  root: string,
  entry: ConnectorCatalogEntry,
  signal: AbortSignal
): Promise<PinnedInstallResult> {
  const core = await loadPinnedCore();
  const abortableFetch: FetchLike = (input, init) =>
    fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
  const identityResolver = ({ registry, repository }: { registry: string; repository: string }) => {
    if (registry === "ghcr.io" && repository === `pdp-connect/connector/${entry.connector_key}`) {
      return core.DEFAULT_OCI_SIGSTORE_CERTIFICATE_IDENTITY;
    }
    return null;
  };
  const preflightTransport = createConfigLimitedFetch(abortableFetch, entry.digest);
  const preflight = await core.fetchResolvedArtifact(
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
        registry: "ghcr.io",
        repository: `pdp-connect/connector/${entry.connector_key}`,
      },
      provenancePath: "provenance.json",
      version: entry.version ?? entry.digest,
    },
    {
      fetchImpl: preflightTransport.fetchImpl,
      ociCertificateIdentityResolver: identityResolver,
    }
  );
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
  await core.installFromLock({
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
            registry: "ghcr.io",
            repository: `pdp-connect/connector/${entry.connector_key}`,
          },
          provenancePath: "provenance.json",
          version: entry.version ?? entry.digest,
        },
      ],
      lockVersion: "2.0",
    },
    maxConfigBytes: MAX_CONFIG_BYTES,
    ociCertificateIdentityResolver: ({ registry, repository }: { registry: string; repository: string }) =>
      registry === "ghcr.io" && repository === `pdp-connect/connector/${entry.connector_key}`
        ? core.DEFAULT_OCI_SIGSTORE_CERTIFICATE_IDENTITY
        : null,
    source: null,
  });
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
