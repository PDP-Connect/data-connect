// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Wire types and boundary parsing for the owner connector-install API.
 *
 * The API's `bindings` values are intentionally retained as unknown records:
 * the routes pass through the manifest's `runtime_requirements.bindings`
 * (`{ required: boolean }` per binding, spec-collection-profile.md), which
 * claims nothing about availability. The presentation layer blocks Install only
 * on an explicit availability claim (`false`, or an `available` field that is
 * not `true`).
 *
 * Optional cosmetic strings (`display_name`, `published_at`, ...) of the wrong
 * type are dropped without dropping the entry: skipping an entry hides a whole
 * connector, which is worse than a missing label. Identity, digest and tier
 * fields stay strict.
 */
import { downloadRefusalReason } from "./connector-install-transient.ts";

export type ConnectorInstallTier = "supported" | "preview" | "development";

/** A download one of the server's checks stopped; the person's remedy differs for each. */
export type ConnectorDownloadRefusal = "download_address_refused" | "download_proxy_sign_in" | "download_refused";

export type ConnectorUpdateFailure = ConnectorDownloadRefusal | "registry" | "server" | "busy" | "verification" | "no_target" | "not_installed" | "release_changed" | "source_identity" | "source_collision" | "unknown";

export type ConnectorUpdateResult =
  | { ok: true; version: string }
  | { ok: false; message: string; reason: ConnectorUpdateFailure };

export type ConnectorUpdateBatchFailure = ConnectorUpdateFailure | "interrupted" | "not_started" | "not_allowed" | "sync_running" | "timeout";

export interface ConnectorUpdateBatchTarget {
  readonly connector_id: string;
  readonly digest?: string;
}

export type ConnectorUpdateBatchRow = ConnectorUpdateBatchTarget & (
  | { readonly status: "waiting" | "updating" | "done" }
  | { readonly status: "failed"; readonly reason: ConnectorUpdateBatchFailure }
);

export interface ConnectorUpdateBatch {
  readonly id: string;
  readonly rows: readonly ConnectorUpdateBatchRow[];
}

export interface ConnectorInstallCatalogEntry {
  readonly bindings: Readonly<Record<string, unknown>>;
  readonly catalog_connector_id?: string;
  readonly connector_id: string;
  readonly connector_key: string;
  readonly digest: string;
  readonly display_name?: string;
  readonly latest: boolean;
  readonly published_at?: string;
  /** A release in development that the switch and this installation allow adding. */
  readonly runs_here?: boolean;
  /** The connector's declared credential kind, when the catalog declares one. */
  readonly credential_kind?: string;
  readonly setup_modality?: string;
  readonly tier?: ConnectorInstallTier;
  readonly version: string;
}

export interface ConnectorInstallStatus {
  /** A package may be installed before its first activation/run. */
  readonly activated_at: string | null;
  readonly bindings: Readonly<Record<string, unknown>>;
  readonly config_digest: string;
  readonly connector_id: string;
  readonly digest: string;
  readonly entrypoint_sha256: string;
  readonly manifest_sha256: string;
  readonly provenance_sha256: string;
  readonly registry: string;
  readonly repository: string;
  readonly tier?: ConnectorInstallTier;
  readonly version: string;
}

export interface ConnectorLocalSource {
  readonly connector_id: string;
  readonly connector_key: string;
  readonly display_name: string;
  readonly entrypoint_path: string;
  readonly manifest_path: string;
  readonly provenance: "developer-local-unsigned";
  readonly selected: boolean;
  readonly source_id: string;
  readonly source_path: string;
  readonly updated_at: string;
  readonly version: string;
}

export interface ConnectorSetupAvailability {
  readonly browser: boolean;
  readonly credentialStorage: boolean;
}

export interface ConnectorInstallCatalogResponse {
  readonly loading?: true;
  readonly data: readonly ConnectorInstallCatalogEntry[];
  /** When the list was last fetched from the registry, if the server said. */
  readonly fetchedAt: string | null;
  /** False when the registry could not be reached and the server sent its kept copy. */
  readonly fresh: boolean;
  readonly object: "connector_install_catalog";
  readonly refusal?: ConnectorDownloadRefusal;
  readonly setupAvailability?: ConnectorSetupAvailability;
  /** Entries dropped because they failed validation; the rest are still usable. */
  readonly skipped: number;
}

export interface ConnectorInstallStatusResponse {
  readonly data: readonly ConnectorInstallStatus[];
  readonly object: "connector_install_status";
  /** Entries dropped because they failed validation; the rest are still usable. */
  readonly skipped: number;
}

/** The list is the server's kept copy. `refusal` says which download check stopped the last refresh, if one did. */
export interface CatalogNotFresh {
  readonly fetchedAt: string | null;
  readonly refusal?: ConnectorDownloadRefusal;
}

export interface ConnectorInstallSnapshot {
  readonly catalog: readonly ConnectorInstallCatalogEntry[];
  readonly catalogLoading?: true;
  /** Set when the list is the server's kept copy, not a fresh fetch. */
  readonly catalogNotFresh?: CatalogNotFresh;
  readonly catalogUnavailableReason?: "transient_busy" | "registry_unreachable" | ConnectorDownloadRefusal;
  readonly localSources?: readonly ConnectorLocalSource[];
  /** Catalog and status entries that failed validation and were left out. */
  readonly skippedEntries?: number;
  readonly setupAvailability?: ConnectorSetupAvailability;
  readonly status: readonly ConnectorInstallStatus[];
  /** The status leg could not be read. An empty status array is not evidence of absence. */
  readonly statusUnavailable?: true;
}

export class ConnectorInstallContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorInstallContractError";
  }
}

type UnknownRecord = Record<string, unknown>;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

function asRecord(value: unknown, context: string): UnknownRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConnectorInstallContractError(`${context} must be an object.`);
  }
  return value as UnknownRecord;
}

function readString(record: UnknownRecord, key: string, context: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConnectorInstallContractError(`${context}.${key} must be a non-empty string.`);
  }
  return value.trim();
}

function readNullableString(record: UnknownRecord, key: string, context: string): string | null {
  const value = record[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConnectorInstallContractError(`${context}.${key} must be a non-empty string or null.`);
  }
  return value.trim();
}

function readOptionalString(record: UnknownRecord, key: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readDigest(record: UnknownRecord, key: string, context: string): string {
  const value = readString(record, key, context);
  if (!SHA256_DIGEST_RE.test(value)) {
    throw new ConnectorInstallContractError(`${context}.${key} must be a lowercase sha256 digest.`);
  }
  return value;
}

function readTier(record: UnknownRecord, key: string, context: string): ConnectorInstallTier | undefined {
  const value = record[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value !== "supported" && value !== "preview" && value !== "development") {
    throw new ConnectorInstallContractError(`${context}.${key} has an unknown tier.`);
  }
  return value;
}

function readBindings(record: UnknownRecord, context: string): Readonly<Record<string, unknown>> {
  const value = record.bindings;
  if (value === undefined || value === null) {
    return {};
  }
  const bindings = asRecord(value, `${context}.bindings`);
  return bindings;
}

function readCatalogEntry(value: unknown, index: number): ConnectorInstallCatalogEntry {
  const context = `connector_install_catalog.data[${index}]`;
  const record = asRecord(value, context);
  if (typeof record.latest !== "boolean") {
    throw new ConnectorInstallContractError(`${context}.latest must be a boolean.`);
  }
  const catalogConnectorId = readOptionalString(record, "catalog_connector_id");
  const displayName = readOptionalString(record, "display_name");
  const publishedAt = readOptionalString(record, "published_at");
  const credentialKind = readOptionalString(record, "credential_kind");
  const setupModality = readOptionalString(record, "setup_modality");
  const tier = readTier(record, "tier", context);
  return {
    bindings: readBindings(record, context),
    ...(catalogConnectorId ? { catalog_connector_id: catalogConnectorId } : {}),
    connector_id: readString(record, "connector_id", context),
    connector_key: readString(record, "connector_key", context),
    digest: readDigest(record, "digest", context),
    ...(displayName ? { display_name: displayName } : {}),
    latest: record.latest,
    ...(credentialKind ? { credential_kind: credentialKind } : {}),
    ...(publishedAt ? { published_at: publishedAt } : {}),
    ...(record.runs_here === true ? { runs_here: true } : {}),
    ...(setupModality ? { setup_modality: setupModality } : {}),
    ...(tier ? { tier } : {}),
    version: readString(record, "version", context),
  };
}

function readStatus(value: unknown, index: number): ConnectorInstallStatus {
  const context = `connector_install_status.data[${index}]`;
  const record = asRecord(value, context);
  const tier = readTier(record, "tier", context);
  return {
    activated_at: readNullableString(record, "activated_at", context),
    bindings: readBindings(record, context),
    config_digest: readDigest(record, "config_digest", context),
    connector_id: readString(record, "connector_id", context),
    digest: readDigest(record, "digest", context),
    entrypoint_sha256: readDigest(record, "entrypoint_sha256", context),
    manifest_sha256: readDigest(record, "manifest_sha256", context),
    provenance_sha256: readDigest(record, "provenance_sha256", context),
    registry: readString(record, "registry", context),
    repository: readString(record, "repository", context),
    ...(tier ? { tier } : {}),
    version: readString(record, "version", context),
  };
}

function readLocalSource(value: unknown, index: number): ConnectorLocalSource {
  const context = `connector_install_local_sources.data[${index}]`;
  const record = asRecord(value, context);
  const provenance = readString(record, "provenance", context);
  if (provenance !== "developer-local-unsigned") {
    throw new ConnectorInstallContractError(`${context}.provenance must identify an unsigned developer-local source.`);
  }
  if (typeof record.selected !== "boolean") {
    throw new ConnectorInstallContractError(`${context}.selected must be a boolean.`);
  }
  return {
    connector_id: readString(record, "connector_id", context),
    connector_key: readString(record, "connector_key", context),
    display_name: readString(record, "display_name", context),
    entrypoint_path: readString(record, "entrypoint_path", context),
    manifest_path: readString(record, "manifest_path", context),
    provenance: "developer-local-unsigned",
    selected: record.selected,
    source_id: readString(record, "source_id", context),
    source_path: readString(record, "source_path", context),
    updated_at: readString(record, "updated_at", context),
    version: readString(record, "version", context),
  };
}

function readData(payload: unknown, objectName: string): readonly unknown[] {
  const record = asRecord(payload, objectName);
  if (record.object !== objectName) {
    throw new ConnectorInstallContractError(`${objectName}.object must be '${objectName}'.`);
  }
  if (!Array.isArray(record.data)) {
    throw new ConnectorInstallContractError(`${objectName}.data must be an array.`);
  }
  return record.data;
}

/**
 * Parse each entry on its own so one malformed entry cannot hide every other
 * connector's package facts. A bad entry is skipped and counted; a bad
 * envelope (wrong object, non-array data) still throws.
 */
function readEntries<T>(
  rows: readonly unknown[],
  read: (value: unknown, index: number) => T
): { entries: T[]; skipped: number } {
  const entries: T[] = [];
  let skipped = 0;
  rows.forEach((row, index) => {
    try {
      entries.push(read(row, index));
    } catch (err) {
      if (!(err instanceof ConnectorInstallContractError)) {
        throw err;
      }
      skipped += 1;
    }
  });
  return { entries, skipped };
}

export function parseConnectorInstallCatalogResponse(payload: unknown): ConnectorInstallCatalogResponse {
  const { entries, skipped } = readEntries(readData(payload, "connector_install_catalog"), readCatalogEntry);
  const record = payload as {
    catalog_loading?: unknown;
    fetched_at?: unknown;
    fresh?: unknown;
    refused?: unknown;
    setup_availability?: { browser?: unknown; credential_storage?: unknown } | null;
  };
  const availability = record.setup_availability;
  const refusal = typeof record.refused === "string" ? downloadRefusalReason(record.refused) : null;
  return {
    data: entries,
    ...(record.catalog_loading === true ? { loading: true as const } : {}),
    fetchedAt: typeof record.fetched_at === "string" ? record.fetched_at : null,
    // A server that predates the field only ever sent fresh lists.
    fresh: record.fresh !== false,
    object: "connector_install_catalog",
    ...(refusal ? { refusal } : {}),
    ...(typeof availability?.browser === "boolean" && typeof availability.credential_storage === "boolean"
      ? { setupAvailability: { browser: availability.browser, credentialStorage: availability.credential_storage } }
      : {}),
    skipped,
  };
}

export function parseConnectorInstallStatusResponse(payload: unknown): ConnectorInstallStatusResponse {
  const { entries, skipped } = readEntries(readData(payload, "connector_install_status"), readStatus);
  return { data: entries, object: "connector_install_status", skipped };
}

export function parseConnectorInstallResponse(payload: unknown): ConnectorInstallStatus {
  const record = asRecord(payload, "connector_install");
  if (record.object !== "connector_install") {
    throw new ConnectorInstallContractError("connector_install.object must be 'connector_install'.");
  }
  const status = parseConnectorInstallStatusResponse({
    data: [record.data],
    object: "connector_install_status",
  }).data[0];
  if (!status) {
    throw new ConnectorInstallContractError("connector_install.data must be a status record.");
  }
  return status;
}

function readBatchFailure(value: unknown): ConnectorUpdateBatchFailure {
  switch (value) {
    case "registry": case "server": case "busy": case "verification": case "no_target": case "not_installed":
    case "release_changed": case "source_identity": case "source_collision": case "interrupted":
    case "not_started": case "not_allowed": case "sync_running": case "timeout":
    case "download_address_refused": case "download_proxy_sign_in": case "download_refused":
      return value;
    default: return "unknown";
  }
}

export function parseConnectorUpdateBatch(payload: unknown): ConnectorUpdateBatch | null {
  const context = "connector_update_batch";
  const envelope = asRecord(payload, context);
  if (envelope.object !== context) throw new ConnectorInstallContractError(`${context}.object must be '${context}'.`);
  if (envelope.data === null) return null;
  const batch = asRecord(envelope.data, `${context}.data`);
  if (!Array.isArray(batch.rows)) throw new ConnectorInstallContractError(`${context}.data.rows must be an array.`);
  return {
    id: readString(batch, "id", context),
    rows: batch.rows.map((value: unknown, index: number): ConnectorUpdateBatchRow => {
      const rowContext = `${context}.data.rows[${index}]`;
      const row = asRecord(value, rowContext);
      const target = {
        connector_id: readString(row, "connector_id", rowContext),
        ...(row.digest === undefined ? {} : { digest: readDigest(row, "digest", rowContext) }),
      };
      switch (row.status) {
        case "waiting": case "updating": case "done": return { ...target, status: row.status };
        case "failed": return { ...target, status: row.status, reason: readBatchFailure(row.reason) };
        default: throw new ConnectorInstallContractError(`${rowContext}.status is unknown.`);
      }
    }),
  };
}

export function parseConnectorLocalSourcesResponse(payload: unknown): readonly ConnectorLocalSource[] {
  return readData(payload, "connector_install_local_sources").map(readLocalSource);
}
