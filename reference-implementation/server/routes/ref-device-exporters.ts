// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the reference-only `/_ref/device-exporters` route family —
// enrollment-codes, enroll, list, source-instances, diagnostics, revoke,
// heartbeat, ingest-batches, source-instance state, and local-collector-gaps.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family` (§2.6). Each `mount...`
// function registers one route or one closely-related route pair at the same
// point in registration order where `server/index.js` previously registered
// it inline. Owner-session posture, device-credential posture, contract
// metadata, response envelopes, status codes, error mapping, and middleware
// order are unchanged.
//
// Module-level helpers (`optionalObject`, `requireNonEmptyString`,
// `hashDeviceSecret`, `sanitize*`, `normalizeHeartbeat*`,
// `normalizeDeviceIngestRecords`, `referenceLocalDeviceStorageTarget`,
// `sameConnectorType`, `deviceExporterSourceBindingIdentity`,
// `buildDeviceExporterDiagnostics`, `deriveSourceInstanceOutboxState`,
// `resolveAuthorizedDeviceSource`) move here from `server/index.js` because
// all their call sites are within this route family. Infrastructure reads
// (store access, connector instance store, gap store, sync state, record
// ingest, canonical connector key, connector instance source binding key)
// are host-injected via ctx so the adapter never imports the substrate
// directly.

import { createHash } from "node:crypto";
import {
  assertStateOperations,
  STATE_CHANGES_CAPABILITY,
  StateOperationError,
  type StateChangesPart,
} from "@pdpp/collector-runtime/state-changes";
import { CONDITIONAL_RECORDS_CAPABILITY } from "@pdpp/connector-protocol/connector-runtime-protocol";
import type { CollectionScope, DeviceScopeRequest } from "@pdpp/reference-contract/evidence";
import { storableRecord } from "../../lib/storable-text.ts";
import {
  handleLocalDeviceRunStart,
  handleLocalDeviceTerminalCollection,
  handleLocalDeviceTerminalRunCommit,
  type RegisteredCollectionProfileRelease,
} from "../../operations/local-device-terminal-collection.ts";
import { type DeviceAttemptContext, fingerprintDeviceAttemptManifest } from "../device-ingest-attempt-context.ts";
import { declaredRecordEventTimeField } from "../semantic-time-coercion.ts";
import { displayNameForConnector } from "../connection-setup-plan.ts";
import { assertActiveEnrollmentTarget, type EnrollmentConnection, EnrollmentTargetInactiveError, resolveOwnedEnrollmentTarget } from "../enrollment-target.ts";
import { parseDeviceScopeRequest, previewEnrollmentScope, resolveEnrollmentScope } from "../enrollment-scope-narrowing.ts";
import { deriveReferenceFreshness } from "../freshness.ts";
import { resolveRunSettings, RunConfigBlockedError } from "../connector-run-config.ts";
import { presentHeartbeatHealth } from "../heartbeat-lease.ts";
import { HOSTED_INGEST_MAX_REQUEST_BYTES } from "../hosted-ingest-limits.ts";
import type { PinnedLocalCollectorManifestResult } from "../local-collector-profiles.ts";
import { buildStoredCollectionScope, COLLECTION_SCOPE_STATE_KEY } from "../local-collection-scope.ts";
import { type PersonScope, personScopeFromCheckedSubject } from "../person-scope.ts";
import { StateChangedError, type StateChangesAnswer } from "../stores/connector-state-changes.ts";
import { EnrollmentScopeError, type ResumeEnrollment } from "../stores/resume-enrollment.ts";
import { makeConnectorInstanceId, throwDeletedBinding } from "../stores/connector-instance-store.ts";
import { type StateWriteClaim, StateWriteNotClaimedError } from "../stores/connector-state-store.ts";
import { normalizePrimaryKey, recordIdentityError } from "../record-expand-helpers.ts";
import {
  type CollectionRevisionEventInput,
  isCollectionRevisionUnavailable,
  issueCollectionRunSequence,
  recordCollectionRevisionEvent,
} from "../stores/collection-revision-store.ts";
import type { DeviceBatchPositions } from "../stores/device-exporter-store.ts";
import type { InsertOrReplayRecordRejectionInput } from "../stores/record-rejection-store.ts";
import { commitTerminalRun, findTerminalRunReceipt } from "../stores/terminal-run-commit-store.ts";
import type { MiddlewareHandler, PdppErrorFn, RouteArg } from "./_route-contract.ts";
import {
  type EnrolledSourceKind,
  resolveEnrolledSourceKind,
  type SourceKindManifestLike,
} from "./connector-source-kind.ts";
import { zoneStoredUtcTimestamp } from "../utc-timestamp.ts";

interface RouteRequest {
  readonly body?: unknown;
  deviceExporter?: DeviceRow;
  deviceExporterCredential?: CredentialRow;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
}

interface RouteResponse {
  end: () => unknown;
  json: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => RouteResponse;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  put: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

const SHA256_HEX = /^[a-f0-9]{64}$/;
const SAFE_ERROR_CODE = /^[a-z0-9_]+$/;
const DEFAULT_FINAL_INDEX_PLAN_CONCURRENCY = 4;
const DEFAULT_BATCH_ATTEMPT_DEADLINE_MS = 60_000;

let deviceIngestStoreFaultHook: ((point: string) => void) | null = null;
interface DeviceIngestPhaseFaultRequestIdentity {
  readonly batchId: string;
  readonly deviceId: string;
}

type DeviceIngestPhaseFaultHook = (
  point: string,
  inputIndex?: number,
  requestIdentity?: DeviceIngestPhaseFaultRequestIdentity
) => void | Promise<void>;

let deviceIngestPhaseFaultHook: DeviceIngestPhaseFaultHook | null = null;

export function __setDeviceIngestStoreFaultHookForTest(hook: ((point: string) => void) | null): void {
  deviceIngestStoreFaultHook = typeof hook === "function" ? hook : null;
}

/**
 * Deterministic, test-only interruption seam for the durable device attempt
 * state machine. The production route never installs this hook. Keeping its
 * phases adjacent to their committed boundaries lets the conformance oracle
 * prove restart behavior without replacing shipped route dependencies.
 */
export function __setDeviceIngestPhaseFaultHookForTest(hook: DeviceIngestPhaseFaultHook | null): void {
  deviceIngestPhaseFaultHook = typeof hook === "function" ? hook : null;
}

function maybeDeviceIngestStoreFault(point: string): void {
  deviceIngestStoreFaultHook?.(point);
}

async function maybeDeviceIngestPhaseFault(
  point: string,
  requestIdentity: DeviceIngestPhaseFaultRequestIdentity,
  inputIndex?: number
): Promise<void> {
  await deviceIngestPhaseFaultHook?.(point, inputIndex, requestIdentity);
}

// Serializes concurrent HTTP attempts for the SAME (deviceId, batchId) — an
// in-process, batch-identity-scoped lock, DELIBERATELY NOT the
// connector-instance write coordinator. Two simultaneous retries of the
// identical batch (a collector retry racing the original attempt after a
// transport hiccup) must collapse onto one real execution -- one embedding
// run, one durable write sequence -- rather than each redoing the same work
// concurrently. Scoping this to the batch identity, not the connector
// instance, is what keeps it from also blocking an unrelated writer (a
// different batch, a blob upload) on the SAME connector instance: that
// exclusion is what the connector-instance fence remains responsible for
// (now per-record, not batch-duration), and it does not need to expand to
// cover this. See harden-connector-instance-write-fence-transaction-native.
const deviceIngestBatchAttemptTails = new Map<string, Promise<void>>();

async function withDeviceIngestBatchAttempt<T>(deviceId: string, batchId: string, operation: () => Promise<T>) {
  const key = `${deviceId}:${batchId}`;
  const previous = deviceIngestBatchAttemptTails.get(key) ?? Promise.resolve();
  const attempt = previous.then(operation, operation);
  const tail = attempt.then(
    () => undefined,
    () => undefined
  );
  deviceIngestBatchAttemptTails.set(key, tail);
  try {
    return await attempt;
  } finally {
    if (deviceIngestBatchAttemptTails.get(key) === tail) {
      deviceIngestBatchAttemptTails.delete(key);
    }
  }
}

let enrollPhaseFaultHook: ((point: string) => void | Promise<void>) | null = null;

/**
 * Deterministic, test-only interruption seam for the first-time enrollment
 * write sequence. Production never installs this hook. Lets the D5 partial-
 * write oracle (fix-enroll-pending-code-partial-write-idempotency) fail a
 * real first attempt AFTER identity creation (device, connector instance,
 * source instance) but BEFORE the code is consumed — the exact durable
 * partial state a live writer-pressure failure or transport drop leaves —
 * without faking storage errors.
 */
export function __setEnrollPhaseFaultHookForTest(hook: ((point: string) => void | Promise<void>) | null): void {
  enrollPhaseFaultHook = typeof hook === "function" ? hook : null;
}

async function maybeEnrollPhaseFault(point: string): Promise<void> {
  await enrollPhaseFaultHook?.(point);
}

// ─── Minimal substrate shapes ────────────────────────────────────────────────

interface DeviceRow {
  readonly agentVersion?: string | null;
  readonly collectorProtocolVersion?: string | null;
  readonly createdAt: string;
  readonly deviceId: string;
  readonly displayName: string | null;
  readonly lastError?: unknown;
  readonly lastHeartbeatAt?: string | null;
  readonly ownerSubjectId: string;
  readonly revokedAt?: string | null;
  readonly status: string;
  readonly updatedAt: string;
}

interface CredentialRow {
  readonly credentialId: string;
  readonly deviceId: string;
  readonly status: string;
}

interface SourceInstanceRow {
  readonly connectorId: string;
  readonly connectorInstanceId: string | null;
  readonly createdAt: string;
  readonly deviceId: string;
  readonly displayName: string | null;
  readonly lastError?: unknown;
  readonly lastHeartbeatAt?: string | null;
  readonly lastHeartbeatStatus?: string | null;
  readonly localBindingId: string;
  readonly outboxDiagnostics?: unknown;
  readonly recordsPending?: number | null;
  readonly sourceInstanceId: string;
  readonly status?: string;
  readonly updatedAt: string;
}

interface ConnectorInstanceRow extends EnrollmentConnection {
  readonly sourceBindingKey?: string | null;
  readonly sourceKind?: string | null;
}

interface BatchOutcomeRow {
  readonly acceptedAt?: string | null;
  readonly batchId?: string;
  readonly batchSeq?: number;
  readonly bodyHash: string;
  readonly connectorId?: string;
  readonly connectorInstanceId?: string;
  readonly createdAt: string;
  readonly durablePrefixCount?: number;
  readonly httpStatus?: number | null;
  readonly manifestFingerprint?: string;
  readonly recordCount?: number;
  readonly recordPositions?: DeviceBatchPositions | null;
  readonly response?: { accepted_record_count?: number; rejected_record_count?: number } | null;
  readonly semanticCapabilityIdentity?: string;
  readonly sourceInstanceId: string;
  readonly status: string;
}

interface GapRow {
  readonly attempt_count: number;
  readonly discovered_run_id?: string | null;
  readonly gap_id: string;
  readonly last_run_id?: string | null;
  readonly reason?: string;
  readonly source?: unknown;
  readonly status: string;
  readonly stream: string;
  readonly updated_at: string;
}

interface StorageTarget {
  readonly connector_id: string;
  readonly connector_instance_id: string;
}

interface SyncStateProjection {
  readonly state?: Record<string, unknown> | null;
  readonly state_version?: string;
  readonly updated_at?: string | null;
}

interface DeviceExporterStore {
  completeProcessingBatch: (params: {
    deviceId: string;
    batchId: string;
    bodyHash: string;
    sourceInstanceId: string;
    connectorInstanceId: string;
    connectorId: string;
    batchSeq: number;
    acceptedAt: string;
    httpStatus: number;
    response: unknown;
    manifestFingerprint: string;
    semanticCapabilityIdentity: string;
    getCurrentSemanticCapabilityIdentity: () => string;
  }) => Promise<BatchOutcomeRow>;
  consumeEnrollmentCode: (enrollmentCodeId: string, deviceId: string, at: string) => Promise<boolean>;
  enrollmentCodeClaim: (enrollmentCodeId: string, deviceId: string, at: string) => StateWriteClaim;
  createCredential: (params: {
    credentialId: string;
    deviceId: string;
    tokenHash: string;
    createdAt: string;
  }) => Promise<void>;
  createDevice: (params: {
    deviceId: string;
    ownerSubjectId: string;
    displayName: string;
    collectorProtocolVersion: string | null;
    createdAt: string;
    updatedAt: string;
  }) => Promise<void>;
  createEnrollmentCode: (params: {
    enrollmentCodeId: string;
    codeHash: string;
    ownerSubjectId: string;
    connectorId: string;
    localBindingId: string;
    displayName: string | null;
    createdAt: string;
    expiresAt: string;
    collectionScope?: CollectionScope | null;
  }) => Promise<void>;
  ensureProcessingBatch: (params: {
    deviceId: string;
    batchId: string;
    bodyHash: string;
    sourceInstanceId: string;
    connectorInstanceId: string;
    connectorId: string;
    batchSeq: number;
    recordCount: number;
    refusedPositions: readonly number[];
    createdAt: string;
    manifestFingerprint: string;
    semanticCapabilityIdentity: string;
  }) => Promise<BatchOutcomeRow>;
  findCredentialByTokenHash: (hash: string) => Promise<CredentialRow | null>;
  findEnrollmentByCodeHash: (hash: string) => Promise<{
    createdAt: string;
    enrollmentCodeId: string;
    ownerSubjectId: string;
    connectorId: string;
    localBindingId: string;
    displayName: string | null;
    deviceId: string | null;
    status: string;
    expiresAt: string;
    consumedAt: string | null;
    collectionScope?: { since?: string; source_roots?: string[] } | null;
  } | null>;
  getBatchOutcome: (deviceId: string, batchId: string) => Promise<BatchOutcomeRow | null>;
  getDevice: (deviceId: string) => Promise<DeviceRow | null>;
  getSourceInstance: (deviceId: string, sourceInstanceId: string) => Promise<SourceInstanceRow | null>;
  listBatchOutcomesForOwner: (scope: PersonScope, options: { limit: number }) => Promise<BatchOutcomeRow[]>;
  listDevices: (ownerSubjectId: string) => Promise<DeviceRow[]>;
  listSourceInstances: (options?: { deviceId?: string | null }) => Promise<SourceInstanceRow[]>;
  listSourceInstancesForOwner: (scope: PersonScope) => Promise<SourceInstanceRow[]>;
  markDeviceHeartbeat: (
    deviceId: string,
    params: { receivedAt: string; agentVersion: string | null; lastError: unknown }
  ) => Promise<void>;
  markSourceInstanceHeartbeat: (
    deviceId: string,
    sourceInstanceId: string,
    params: {
      receivedAt: string;
      lastError: unknown;
      status: string | null;
      recordsPending: number | null;
      outboxDiagnostics: unknown;
    }
  ) => Promise<void>;
  recordBatchOutcome: (params: {
    deviceId: string;
    batchId: string;
    bodyHash: string;
    sourceInstanceId: string;
    status: string;
    httpStatus: number;
    response: unknown;
    createdAt: string;
  }) => Promise<void>;
  refreshProcessingAttemptContext: (params: {
    deviceId: string;
    batchId: string;
    bodyHash: string;
    sourceInstanceId: string;
    connectorInstanceId: string;
    connectorId: string;
    batchSeq: number;
    manifestFingerprint: string;
    recordCount: number;
    refusedPositions: readonly number[];
    semanticCapabilityIdentity: string;
    submittedCount: number;
  }) => Promise<BatchOutcomeRow>;
  // Design D6 (fix-enroll-stable-binding-identity-key), qualified by
  // sourceKind per D7 (fix-enroll-source-kind-identity-gap). Atomically
  // resolves the device + placeholder source-instance identity a
  // first-time enroll for this (owner, connector, sourceKind, binding)
  // should use: adopts an existing ORPHANED device (identity created by a
  // prior code's partial write that never had a code successfully
  // consumed, under the SAME sourceKind) if exactly one exists, otherwise
  // creates `candidateDeviceId`/`candidateSourceInstanceId` as a fresh
  // device + placeholder source-instance row (connector_instance_id NULL —
  // the caller's own upsertSourceInstance fills it in afterward via its
  // existing ON CONFLICT target). The placeholder source-instance row MUST
  // be created inside the SAME lock as the device: the orphan lookup
  // requires a device_source_instances row to exist, so creating it outside
  // the lock would leave a window where a concurrent second attempt sees no
  // orphan and creates an independent second device for the same binding.
  // Serialized by a durable Postgres advisory-transaction lock keyed on the
  // (owner, connector, sourceKind, binding) tuple — see the Postgres
  // implementation's doc comment for why this must not be a process-local
  // lock, and why sourceKind is part of the lock/orphan key (a local-device
  // orphan must never be adopted by a browser-collector enrollment sharing
  // the same owner/connector/binding, and vice versa). A device with at
  // least one consumed code (a live, already-completed enrollment) is never
  // adopted here. Callers MUST resolve sourceKind BEFORE calling this
  // method — it is never derived internally.
  resolveOrCreateEnrollmentDevice: (params: {
    ownerSubjectId: string;
    connectorId: string;
    sourceKind: string;
    localBindingId: string;
    candidateDeviceId: string;
    candidateSourceInstanceId: string;
    displayName: string;
    collectorProtocolVersion: string | null;
    now: string;
  }) => Promise<{ deviceId: string; sourceInstanceId: string; adopted: boolean }>;
  revokeDevice: (deviceId: string, at: string, onlyUnused?: boolean) => Promise<boolean>;
  revokeEnrollmentCode: (id: string, at: string) => Promise<void>;
  // Revoke every non-revoked credential for the device and install exactly one
  // fresh credential (idempotent re-enroll rotation). See
  // decouple-device-enrollment-from-ingest-writer-admission design D2.
  rotateDeviceCredential: (params: {
    credentialId: string;
    deviceId: string;
    tokenHash: string;
    createdAt: string;
    rotatedAt: string;
  }) => Promise<void>;
  upsertSourceInstance: (params: {
    sourceInstanceId: string;
    deviceId: string;
    connectorId: string;
    connectorInstanceId: string;
    localBindingId: string;
    sourceKind: string;
    displayName: string | null;
    createdAt: string;
    updatedAt: string;
  }) => Promise<void>;
}

interface ConnectorInstanceStore {
  getForOwner: (id: string, owner: string) => Promise<ConnectorInstanceRow | null>;
  get: (connectorInstanceId: string) => Promise<ConnectorInstanceRow | null>;
  getTombstoneByConnectionId: (id: string) => Promise<unknown>;
  getTombstoneByBinding: (params: {
    ownerSubjectId: string;
    connectorId: string;
    sourceKind: string;
    sourceBindingKey: string;
  }) => Promise<unknown>;
  getByBinding: (params: {
    ownerSubjectId: string;
    connectorId: string;
    sourceKind: string;
    sourceBindingKey: string;
  }) => Promise<ConnectorInstanceRow | null>;
  listByOwner: (ownerSubjectId: string) => Promise<ConnectorInstanceRow[]>;
  updateStatus: (
    connectorInstanceId: string,
    params: { status: string; updatedAt: string; revokedAt: string }
  ) => Promise<void>;
  upsert: (params: {
    ownerSubjectId: string;
    connectorId: string;
    displayName: string;
    status: string;
    sourceKind: string;
    sourceBindingKey: string;
    sourceBinding: unknown;
    createdAt: string;
    updatedAt: string;
  }) => Promise<ConnectorInstanceRow>;
  upsertForEnrollment: (params: {
    displayNameOnConflict: string | null;
    ownerSubjectId: string;
    connectorId: string;
    displayName: string;
    status: string;
    sourceKind: string;
    sourceBindingKey: string;
    sourceBinding: unknown;
    createdAt: string;
    updatedAt: string;
  }) => Promise<ConnectorInstanceRow>;
}

interface ConnectorDetailGapStore {
  listPendingGaps?: (options: {
    connectorId: string;
    connectorInstanceId: string;
    grantId?: string | null;
    includeNonRetryable?: boolean;
    limit?: number;
    streams?: readonly string[] | null;
  }) => Promise<GapRow[]>;
  listPendingGapsForConnector?: (connectorId: string, options: { limit: number }) => Promise<GapRow[]>;
  markGapStatus: (gapId: string, status: string, options: { runId?: string }) => Promise<GapRow>;
  upsertPendingGap: (
    params: {
      connectorId: string;
      connectorInstanceId: string;
      stream: string;
      source: unknown;
      detailLocator: unknown;
      reason: string;
      lastError: unknown;
      discoveredRunId?: string;
      lastRunId?: string;
      retryable?: boolean;
    },
    options?: { readonly collectionRevision?: CollectionRevisionEventInput }
  ) => Promise<GapRow>;
}

export interface MountRefDeviceExportersContext {
  resumeEnrollment: (input: ResumeEnrollment) => { deviceId: string; sourceInstanceId: string } | Promise<{ deviceId: string; sourceInstanceId: string }>;
  acceptedCollectorProtocolVersions: readonly string[];

  // Canonical key resolution
  canonicalConnectorKey: (value: string | null | undefined) => string | null;
  commitTerminalRun?: typeof commitTerminalRun;
  createRequestConnectorInstanceStore: () => ConnectorInstanceStore;

  // Error class for batch conflict detection
  DeviceBatchConflictError: new (
    message: string
  ) => Error;

  // Stores (created fresh per-request, matching existing pattern)
  deviceExporterStore: DeviceExporterStore;

  // Audit-receipt emission (spine). Used to record idempotent re-enroll
  // credential rotation. See decouple-device-enrollment-from-ingest-writer-admission design D2.
  emitSpineEvent: (event: Record<string, unknown>) => Promise<unknown>;

  // Collector protocol enforcement (returns true if 409 was written)
  enforceCollectorProtocolVersion: (req: unknown, res: unknown) => boolean;

  // Record ingest and sync state
  // Schedules an operation onto the SAME per-connector-instance ordered index
  // lane every other writer's derived-index maintenance uses — see
  // `enqueueBatchIndexMaintenance`'s header in server/records.ts.
  enqueueBatchIndexMaintenance: (
    connectorInstanceId: string,
    recordCount: number,
    operation: () => Promise<void>
  ) => Promise<void>;

  // Catalog entry registration at enroll time
  ensureReferenceConnectorCatalogEntry: (
    connectorId: string,
    displayName: string | null,
    pin: PinnedLocalCollectorManifestResult
  ) => Promise<void>;
  generateReferenceSecret: (prefix: string, bytes: number) => string;

  // ID generation
  generateSpineId: (prefix: string) => string;
  // Resolves a registered connector manifest by key, or `null` for an unknown
  // connector. Used to derive the enrolled source kind from the manifest
  // bindings. Async to match the host's `getConnectorManifest`.
  getConnectorManifest: (connectorId: string) => Promise<SourceKindManifestLike | null> | SourceKindManifestLike | null;
  /** A mark of the stored declaration that differs after every change of it. */
  getConnectorDeclarationRevision: (connectorId: string) => Promise<string | null>;
  getExpectedArtifactDigest?: (connectorId: string) => string | null;
  getRegisteredCollectionProfileRelease?: (
    connectorId: string,
    connectorInstanceId: string
  ) => RegisteredCollectionProfileRelease | null;
  getDefaultConnectorDetailGapStore: () => ConnectorDetailGapStore;
  getOwnerSubjectId: (req: unknown) => string;
  ownerPersonScope: (req: unknown) => PersonScope;
  /** The person signed in on this request, or null when it carries no sign-in (a device presenting only its code). */
  readSignedInPerson: (req: unknown) => Promise<string | null>;
  getSemanticCapabilityIdentity: () => string;
  getSyncState: (
    storageTarget: StorageTarget,
    options: { grantId: null; withVersion?: boolean }
  ) => Promise<SyncStateProjection>;
  handleError: (res: unknown, err: unknown) => void;

  // Hashing and sanitization
  hashDeviceSecret: (value: string) => string;
  /** Saves the next record, or the next group of records, and returns one outcome for each saved record. */
  ingestDeviceRecords: (
    storageTarget: StorageTarget,
    records: readonly unknown[],
    options: unknown
  ) => Promise<readonly { conflict?: boolean; resetGeneration?: string; version?: number }[]>;
  insertOrReplayRecordRejection: (input: InsertOrReplayRecordRejectionInput) => Promise<unknown>;
  isDeviceSemanticAttemptSupported: () => boolean;

  maintainBatchRecordIndexes: (
    storageTarget: StorageTarget,
    entries: readonly { inputIndex: number; record: unknown; resetGeneration?: string | undefined; version: number }[],
    options: unknown
  ) => Promise<unknown>;
  makeConnectorInstanceSourceBindingKey: (identity: { kind: string; local_binding_name: string }) => string;
  pdppError: PdppErrorFn;
  prepareDeviceFinalRecords: (
    storageTarget: StorageTarget,
    plan: readonly { inputIndex: number; record: unknown }[],
    attemptContext: DeviceAttemptContext,
    durablePrefixCount: number,
    ownership?: unknown
  ) => Promise<{ inputIndex: number; record: unknown; version?: number }[]>;
  putSyncState: (
    storageTarget: StorageTarget,
    stateMap: Record<string, unknown>,
    options: { claim?: StateWriteClaim; grantId: null; person?: PersonScope }
  ) => Promise<SyncStateProjection>;
  putSyncStateChanges: (
    storageTarget: StorageTarget,
    connection: { readonly ownerSubjectId: string },
    change: StateChangesPart
  ) => Promise<StateChangesAnswer>;
  readCollectorProtocolHeader: (headers: unknown) => string | null;
  // Resolves a local-collector catalog manifest (claude-code, codex) by key, or
  // `null` for connectors not in the local-collector catalog. Mirrors the
  // intent route so the enroll path classifies a local-collector connector even
  // before any registered connector manifest exists.
  readReferenceLocalConnectorCatalogManifestResult: (connectorId: string) => PinnedLocalCollectorManifestResult;
  logInvalidPinnedLocalConnectorProfile: (diagnostic: {
    connectorKey: string;
    expectedDigest: string | null;
    observedDigest: string | null;
    reasonCategory: string;
  }) => void;
  requireDeviceExporterCredential: MiddlewareHandler;
  // Auth middleware
  requireOwnerSession: MiddlewareHandler;
  sanitizeDeviceExporterDiagnostic: (value: unknown, depth?: number) => unknown;
  sanitizeLocalCollectorGapDetails: (value: unknown) => string | null;
}

// ─── Module-level helpers moved from server/index.js ────────────────────────
// All call sites are within this route family; the implementations are
// identical to the originals.

function optionalObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function requireNonEmptyString(value: unknown, param: string): string {
  if (typeof value !== "string" || !value.trim()) {
    const err = new Error(`${param} is required`) as Error & { code: string; param: string };
    err.code = "invalid_request";
    err.param = param;
    throw err;
  }
  return value.trim();
}

function referenceLocalDeviceStorageTarget(
  ctx: MountRefDeviceExportersContext,
  connectorId: string,
  connectorInstanceId: string
): StorageTarget {
  const connectorKey = ctx.canonicalConnectorKey(connectorId) ?? connectorId;
  return { connector_id: connectorKey, connector_instance_id: connectorInstanceId };
}

function sameConnectorType(ctx: MountRefDeviceExportersContext, a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  const ka = ctx.canonicalConnectorKey(a) ?? a;
  const kb = ctx.canonicalConnectorKey(b) ?? b;
  return ka === kb;
}

// The source-binding identity for a device-exporter enrollment. `kind` defaults
// to `local_device` so the legacy binding-fallback resolution paths (which only
// fire for older rows whose `connector_instance_id` column is null and which are
// always filesystem-collected) keep their existing behaviour. The enroll write
// path passes the manifest-resolved kind explicitly so a `browser_collector`
// binding is namespaced under its own source kind.
function deviceExporterSourceBindingIdentity(
  localBindingName: string,
  kind: EnrolledSourceKind = "local_device"
): {
  kind: EnrolledSourceKind;
  local_binding_name: string;
} {
  return { kind, local_binding_name: localBindingName };
}

// One rule for every enrollment write (mint, redeem, rotate): none happens
// while the connector's pinned local profile is invalid. Each request reads the
// pin once and passes that result to every check, so no write sees a state a
// concurrent reinstall changed mid-request. A refused rotation leaves the
// device's current credential working.
function assertPinUsable(pin: PinnedLocalCollectorManifestResult): void {
  if (pin.kind === "invalid_pin") {
    throw Object.assign(new Error(pin.reason), { code: "local_collector_profile_repair_required" });
  }
}

// Resolve the manifest for a connector being enrolled, then derive the enrolled
// source kind from its bindings. Resolves the local-collector catalog first (so
// claude-code/codex classify before any registered manifest exists), then falls
// back to a registered connector manifest — mirroring the intent route's
// resolution order so enroll and intent agree on the same manifest-derived
// signal. Throws `SourceKindResolutionError` (mapped to 400 by `handleError`)
// when the source kind cannot be resolved or a requested kind contradicts the
// manifest. See add-browser-collector-enrollment-primitive design Decision 2.
async function resolveEnrollmentSource(
  ctx: MountRefDeviceExportersContext,
  connectorKey: string,
  localResult: PinnedLocalCollectorManifestResult,
  requestedSourceKind?: string | null
): Promise<{ connectorName: string; sourceKind: EnrolledSourceKind }> {
  assertPinUsable(localResult);
  const manifest = localResult.kind === "verified" ? localResult.manifest : await ctx.getConnectorManifest(connectorKey);
  return {
    connectorName: displayNameForConnector(connectorKey, manifest),
    sourceKind: resolveEnrolledSourceKind({ connectorId: connectorKey, manifest, requestedSourceKind }),
  };
}

interface ReEnrollableEnrollment {
  createdAt: string;
  collectionScope?: { since?: string; source_roots?: string[] } | null;
  connectorId: string;
  consumedAt: string | null;
  deviceId: string | null;
  displayName: string | null;
  enrollmentCodeId: string;
  expiresAt: string;
  localBindingId: string;
  ownerSubjectId: string;
  status: string;
}

// Idempotent re-enroll (design D2, extended by D5). A retry of an enrollment
// code that already has a live device/binding — whether the code is
// `consumed` (the original transport-failure recovery case: boundDeviceId
// comes from `enrollment.deviceId`) or still `pending` with an already-created
// device row from a first attempt that failed after identity creation but
// before consume (D5: boundDeviceId comes from the code's deterministic
// device id) — is honored ONLY when it resolves to the same device and
// binding. In that case the device credential is atomically rotated (prior
// token invalidated, one fresh token issued), the enrollment code is consumed
// if it is not already, and the existing device/source/connector-instance are
// reused. Returns "handled" after writing a response, or "not_handled" so the
// caller rejects a replay that is not a legitimate same-device/binding retry.
async function handleIdempotentReEnroll(
  ctx: MountRefDeviceExportersContext,
  res: RouteResponse,
  enrollment: ReEnrollableEnrollment,
  boundDeviceId: string | null,
  now: Date,
  pin: PinnedLocalCollectorManifestResult
): Promise<"handled" | "not_handled"> {
  if (!boundDeviceId) {
    // No device bound yet for this code: not a recoverable retry target.
    return "not_handled";
  }
  const device = await ctx.deviceExporterStore.getDevice(boundDeviceId);
  if (!device || device.status === "revoked" || device.revokedAt) {
    // The device was revoked; a rotated credential would be meaningless.
    return "not_handled";
  }
  const enrollConnectorKey = ctx.canonicalConnectorKey(enrollment.connectorId) ?? enrollment.connectorId;
  const sourceInstances = await ctx.deviceExporterStore.listSourceInstances({ deviceId: boundDeviceId });
  // Match the SAME binding the code was consumed for. connectorId is compared
  // canonically so a legacy-alias code cannot cross to a different connector.
  const sourceInstance = sourceInstances.find((source) => {
    const sourceConnectorKey = ctx.canonicalConnectorKey(source.connectorId) ?? source.connectorId;
    return (
      source.localBindingId === enrollment.localBindingId &&
      sourceConnectorKey === enrollConnectorKey &&
      source.status !== "revoked" &&
      source.connectorInstanceId
    );
  });
  if (!sourceInstance?.connectorInstanceId) {
    // No live source instance for this binding: cannot prove same-binding retry.
    return "not_handled";
  }

  // A connection that its owner ended stays ended: the spent code does not say "connected" for it again.
  const connection = await ctx.createRequestConnectorInstanceStore().get(sourceInstance.connectorInstanceId);
  if (!connection || connection.status === "revoked") {
    return "not_handled";
  }

  // Only a proven same-binding retry reaches the credential write, so any
  // other replay keeps its existing response in a repair state.
  assertPinUsable(pin);
  const credentialId = ctx.generateSpineId("dcred");
  const deviceToken = ctx.generateReferenceSecret("ldt", 32);
  await ctx.deviceExporterStore.rotateDeviceCredential({
    createdAt: now.toISOString(),
    credentialId,
    deviceId: boundDeviceId,
    rotatedAt: now.toISOString(),
    tokenHash: ctx.hashDeviceSecret(deviceToken),
  });

  // D5: a still-pending code reaching this path means a prior attempt created
  // identity but failed before consume — consume it now, bound to the SAME
  // deterministic device this retry resolved to. `WHERE status = 'pending'`
  // makes this a no-op if a concurrent retry already consumed it (exactly-once
  // consume is preserved regardless of how many retries race here).
  if (enrollment.status === "pending") {
    await ctx.deviceExporterStore.consumeEnrollmentCode(enrollment.enrollmentCodeId, boundDeviceId, now.toISOString());
  }

  // Audit receipt: record that a re-enroll retry rotated the device credential.
  await ctx.emitSpineEvent({
    actor_id: boundDeviceId,
    actor_type: "device_enrollment",
    data: {
      connector_id: enrollConnectorKey,
      connector_instance_id: sourceInstance.connectorInstanceId,
      credential_id: credentialId,
      device_id: boundDeviceId,
      local_binding_name: enrollment.localBindingId,
      reason: "idempotent_re_enroll",
      source_instance_id: sourceInstance.sourceInstanceId,
    },
    event_type: "device.enroll.credential_rotated",
    object_id: boundDeviceId,
    object_type: "device_exporter",
    status: "success",
    subject_id: enrollment.ownerSubjectId,
    subject_type: "subject",
    trace_id: ctx.generateSpineId("trace"),
  });

  res.status(201).json({
    connector_id: enrollConnectorKey,
    connector_instance_id: sourceInstance.connectorInstanceId,
    device_id: boundDeviceId,
    device_token: deviceToken,
    local_binding_name: enrollment.localBindingId,
    object: "device_exporter_enrollment",
    source_instance_id: sourceInstance.sourceInstanceId,
  });
  return "handled";
}

// Map an enroll failure to a response. Transient connector-instance write
// pressure is retryable backpressure, not a server fault: return a typed 503
// with Retry-After instead of the misleading untyped 500 that
// `connector_instance_busy` would otherwise become. After the D1 decoupling the
// enroll path should not reach the writer fence at all; this is defense-in-depth.
// See decouple-device-enrollment-from-ingest-writer-admission design D3.
function respondEnrollError(ctx: MountRefDeviceExportersContext, res: RouteResponse, err: unknown): void {
  if (err instanceof EnrollmentScopeError) {
    ctx.pdppError(res, 400, "invalid_request", err.message, "collection_scope");
    return;
  }
  if (err instanceof EnrollmentTargetInactiveError) {
    ctx.pdppError(res, 409, "invalid_request", err.message, "enrollment_code");
    return;
  }
  if ((err as { code?: unknown } | null)?.code === "local_collector_profile_repair_required") {
    ctx.pdppError(res, 409, "local_collector_profile_repair_required", (err as Error).message, "connector_id");
    return;
  }
  if ((err as { code?: unknown } | null)?.code === "connector_instance_busy") {
    res.setHeader("Retry-After", "2");
    ctx.pdppError(
      res,
      503,
      "connector_instance_busy",
      "Enrollment is temporarily unavailable due to write pressure; retry shortly",
      null,
      { retry_after_seconds: 2, retryable: true }
    );
    return;
  }
  // Defense-in-depth (design D5, fix-enroll-pending-code-partial-write-idempotency):
  // the deterministic-identity + idempotent-resume path above should make a
  // raw Postgres unique-violation unreachable on this route, but if an
  // untried collision surfaces here it must not read as an owner-facing
  // server fault. Postgres's raw pg driver error code for unique_violation is
  // "23505" regardless of which constraint fired.
  if ((err as { code?: unknown } | null)?.code === "23505") {
    res.setHeader("Retry-After", "1");
    ctx.pdppError(
      res,
      503,
      "enrollment_identity_conflict",
      "Enrollment hit a concurrent identity write; retry the same code",
      null,
      { retry_after_seconds: 1, retryable: true }
    );
    return;
  }
  ctx.handleError(res, err);
}

// First-time enrollment: materialize device, credential, connector instance,
// and source instance, then consume the code as the terminal write. Extracted
// from the enroll handler to keep that handler within the complexity budget;
// the D2 idempotent-retry path (a CONSUMED code) is handled separately by
// handleIdempotentReEnroll.
//
// Identity (design D6, fix-enroll-stable-binding-identity-key): the device
// identity for this (owner, connector, binding) is resolved via
// resolveOrCreateEnrollmentDevice, which EITHER adopts an existing orphaned
// device (identity created by a prior code's partial write that failed
// before consume — never had any code successfully consumed) OR mints a
// fresh device_id, atomically, under a durable Postgres advisory-transaction
// lock keyed on the binding (not a process-local lock — see that method's
// doc comment for why the naive "check then create" sequence races under
// real concurrency). A genuinely NEW enrollment for an already-COMPLETED
// binding (a live device with at least one consumed code) is intentionally
// NOT adopted: that always mints a fresh device, resuming only the stable
// connector_instance (see "re-enrolling the same connector +
// local_binding_name resumes one stable connector_instance" in
// device-exporter-routes.test.js). Every write below is written to be safe
// whether the resolved deviceId was adopted or freshly created: createDevice
// is idempotent (ON CONFLICT DO NOTHING) so re-running it for an adopted
// device is a no-op; the connector-instance/source-instance upserts and the
// credential rotation are unconditionally safe under concurrency by
// construction (see their own comments below).
async function performFirstEnrollment(
  ctx: MountRefDeviceExportersContext,
  req: RouteRequest,
  res: RouteResponse,
  body: Record<string, unknown>,
  enrollment: ReEnrollableEnrollment,
  now: Date,
  effectiveScope: CollectionScope | null,
  deviceScope: DeviceScopeRequest,
  pin: PinnedLocalCollectorManifestResult
): Promise<void> {
  const collectorProtocolVersion = ctx.readCollectorProtocolHeader(req.headers);
  const candidateDeviceId = ctx.generateSpineId("dexp");
  const candidateSourceInstanceId = ctx.generateSpineId("dsrc");
  // Canonicalize connector id at the enroll boundary. See
  // canonicalize-connector-keys design Decision 7. Resolved BEFORE the
  // locked resolveOrCreateEnrollmentDevice call so the orphan lookup/create
  // uses the SAME canonical key upsertSourceInstance uses below — otherwise
  // a legacy-alias vs. canonical-key mismatch would defeat
  // upsertSourceInstance's ON CONFLICT(device_id, connector_id,
  // local_binding_id) target against the placeholder row
  // resolveOrCreateEnrollmentDevice creates.
  const enrollConnectorKey = ctx.canonicalConnectorKey(enrollment.connectorId) ?? enrollment.connectorId;

  // Design D7 (fix-enroll-source-kind-identity-gap). sourceKind is derived
  // from the connector manifest bindings BEFORE the identity decision — a
  // `filesystem` connector enrolls as `local_device`, a `browser` connector
  // as `browser_collector`, and a connector with no resolvable binding is
  // rejected (see add-browser-collector-enrollment-primitive design
  // Decision 2) — so it can be included in resolveOrCreateEnrollmentDevice's
  // lock key and orphan-eligibility predicate. Resolving it AFTER identity
  // resolution (the pre-D7 order) would let a local-device orphan be
  // adopted by a browser-collector enrollment sharing the same
  // owner/connector/binding, since the identity decision would have no way
  // to distinguish them.
  const { connectorName, sourceKind } = await resolveEnrollmentSource(ctx, enrollConnectorKey, pin);
  const deviceLabel = typeof body.device_label === "string" ? body.device_label.trim() : "";
  const deviceName = deviceLabel || enrollment.displayName || connectorName;

  const instances = ctx.createRequestConnectorInstanceStore();
  const sourceBindingKey = ctx.makeConnectorInstanceSourceBindingKey(
    deviceExporterSourceBindingIdentity(enrollment.localBindingId, sourceKind)
  );
  // Avoid allocating a device for a paused or ended source. The write checks again under lock.
  const binding = { connectorId: enrollConnectorKey, ownerSubjectId: enrollment.ownerSubjectId, sourceBindingKey, sourceKind };
  const person = personScopeFromCheckedSubject(enrollment.ownerSubjectId, "connection_owner");
  let existing = await instances.getByBinding(binding);
  if (!existing) {
    // D8: a completed binding or its tombstone may still have the old key. The locked
    // repair proves the owner, connector, kind and local name match before migrating it.
    const id = makeConnectorInstanceId(binding);
    existing = await instances.getForOwner(id, binding.ownerSubjectId);
    if (!existing && (await instances.getTombstoneByConnectionId(id) || await instances.getTombstoneByBinding(binding))) {
      throwDeletedBinding(binding);
    }
  }
  if (existing) {
    assertActiveEnrollmentTarget(existing.status);
    const deviceToken = ctx.generateReferenceSecret("ldt", 32);
    const { connectorInstanceId } = existing;
    try {
      const device = await ctx.resumeEnrollment({
        candidateDeviceId, candidateSourceInstanceId, collectorProtocolVersion, connectorInstanceId,
        connectorId: enrollConnectorKey, localBindingId: enrollment.localBindingId, sourceBindingKey, sourceKind,
        credentialId: ctx.generateSpineId("dcred"), tokenHash: ctx.hashDeviceSecret(deviceToken),
        person,
        displayName: deviceName, rename: enrollment.displayName, enrollmentCodeId: enrollment.enrollmentCodeId,
        codeScope: enrollment.collectionScope ?? null, deviceScope, createdAt: enrollment.createdAt,
        now: now.toISOString(), fault: enrollPhaseFaultHook,
      });
      res.status(201).json({
        connector_id: enrollConnectorKey,
        connector_instance_id: connectorInstanceId,
        device_id: device.deviceId,
        device_token: deviceToken,
        local_binding_name: enrollment.localBindingId,
        object: "device_exporter_enrollment",
        source_instance_id: device.sourceInstanceId,
      });
    } catch (error) {
      if (error instanceof EnrollmentTargetInactiveError && await instances.getTombstoneByConnectionId(connectorInstanceId)) {
        throwDeletedBinding(binding);
      }
      if (!(error instanceof StateWriteNotClaimedError)) throw error;
      ctx.pdppError(res, 409, "invalid_request", "Enrollment code was consumed by another device", "enrollment_code");
    }
    return;
  }
  const initializeScopeOnly = enrollment.collectionScope == null && deviceScope.kind === "unspecified";
  const resolved = await ctx.deviceExporterStore.resolveOrCreateEnrollmentDevice({
    candidateDeviceId,
    candidateSourceInstanceId,
    collectorProtocolVersion,
    connectorId: enrollConnectorKey,
    displayName: deviceName,
    localBindingId: enrollment.localBindingId,
    now: now.toISOString(),
    ownerSubjectId: enrollment.ownerSubjectId,
    sourceKind,
  });
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const deviceId = resolved.deviceId;
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const sourceInstanceId = resolved.sourceInstanceId;

  await ctx.ensureReferenceConnectorCatalogEntry(enrollConnectorKey, connectorName, pin);
  const connectorInstance = await instances.upsertForEnrollment({
    connectorId: enrollConnectorKey,
    createdAt: now.toISOString(),
    displayName: enrollment.displayName ?? deviceName,
    // A device label can name a new source. Only the owner can rename an existing one.
    displayNameOnConflict: enrollment.displayName,
    ownerSubjectId: enrollment.ownerSubjectId,
    sourceBinding: {
      device_id: deviceId,
      kind: sourceKind,
      local_binding_name: enrollment.localBindingId,
      source_instance_id: sourceInstanceId,
    },
    sourceBindingKey,
    sourceKind,
    status: "active",
    updatedAt: now.toISOString(),
  });
  await ctx.deviceExporterStore.upsertSourceInstance({
    connectorId: enrollConnectorKey,
    connectorInstanceId: connectorInstance.connectorInstanceId,
    createdAt: now.toISOString(),
    deviceId,
    displayName: connectorInstance.displayName,
    localBindingId: enrollment.localBindingId,
    sourceInstanceId,
    sourceKind,
    updatedAt: now.toISOString(),
  });

  // Test-only interruption point: identity (device, connector instance,
  // source instance) is now fully durable; the code is still pending. This is
  // the exact partial state a live writer-pressure failure or transport drop
  // leaves before consume. Production never installs this hook.
  await maybeEnrollPhaseFault("after_identity_before_consume");

  // Credential is rotated, not plain-inserted: two genuinely concurrent
  // first attempts for the same still-empty binding could otherwise both
  // INSERT a distinct active credential for the SAME resolved device (both
  // resolveOrCreateEnrollmentDevice calls serialize on the binding lock and
  // could both legitimately adopt/create the identical device across two
  // separate lock acquisitions if, e.g., the first created it and released
  // the lock before the second's transaction began). On Postgres,
  // rotateDeviceCredential's transaction locks the device's OWN identity row
  // (SELECT ... FOR UPDATE on device_exporters) before revoking/inserting —
  // NOT just the row locks the revoke UPDATE happens to touch, which take no
  // lock at all when the device has zero prior credential rows (exactly the
  // first-attempt case here). Locking the device row is what makes exactly-
  // one-active-credential a database-enforced invariant across concurrent
  // attempts, including the empty-credential-row case — the same guarantee
  // D2 already gives a retried CONSUMED code.
  const credentialId = ctx.generateSpineId("dcred");
  const deviceToken = ctx.generateReferenceSecret("ldt", 32);
  await ctx.deviceExporterStore.rotateDeviceCredential({
    createdAt: now.toISOString(),
    credentialId,
    deviceId,
    rotatedAt: now.toISOString(),
    tokenHash: ctx.hashDeviceSecret(deviceToken),
  });

  // Test-only interruption point: this attempt's own credential rotation has
  // committed; the code is still pending. Lets a test observe the exact
  // post-rotation, pre-consume database state — before the `!consumed`
  // fallback below (which itself calls rotateDeviceCredential again) can run
  // and mask a rotation-serialization defect by cleaning it up. Production
  // never installs this hook.
  await maybeEnrollPhaseFault("after_rotation_before_consume");

  // With no declaration, initialize only a missing scope. The state transaction checks
  // for an existing envelope (including an explicit full pass) before it touches cursors.
  const scopeTarget = referenceLocalDeviceStorageTarget(ctx, enrollConnectorKey, connectorInstance.connectorInstanceId);
  const storedScope = buildStoredCollectionScope(effectiveScope, now.toISOString());
  //
  // The code is spent in the same transaction. Of two computers that present one code at the same time, only the one
  // that gets the source says how far back it collects; and a code is never spent without that boundary stored.
  const consumed = await ctx.putSyncState(scopeTarget, { [COLLECTION_SCOPE_STATE_KEY]: storedScope }, {
    claim: {
      ...ctx.deviceExporterStore.enrollmentCodeClaim(enrollment.enrollmentCodeId, deviceId, now.toISOString()),
      enrollmentScope: initializeScopeOnly ? "initialize" : "declare",
    },
    grantId: null,
    // The person who made the enrollment code this device presented.
    person,
  }).then(
    () => true,
    (err: unknown) => {
      if (err instanceof StateWriteNotClaimedError) return false;
      throw err;
    }
  );
  if (!consumed) {
    // A concurrent attempt for the SAME code already consumed it first. Two
    // distinct shapes are possible, both legitimate under real concurrency:
    //
    //   1. The winner's resolveOrCreateEnrollmentDevice ran BEFORE this
    //      attempt's own — the winner's device was still an unconsumed
    //      orphan when THIS attempt's binding-locked lookup ran, so this
    //      attempt adopted the SAME device (deviceId === the winner's). No
    //      orphan was created; resolve it exactly like a genuine retry:
    //      rotate again (this attempt's token was never returned to any
    //      client, so invalidating it here is free) and return 201 with a
    //      token this response actually delivers.
    //   2. The winner had ALREADY consumed its code by the time this
    //      attempt's lookup ran — this attempt's device no longer showed as
    //      an orphan (a device with a consumed code is excluded), so this
    //      attempt minted a genuinely SEPARATE, now-orphaned device. That
    //      device must not be left dangling with an active credential
    //      nothing will ever revoke; revoke it before rejecting.
    //
    // Re-read the code's row to see which device actually won the consume
    // race — deviceId matching that winner is the ONLY valid signal for
    // shape 1. Do NOT infer shape 1 from "handleIdempotentReEnroll found a
    // live source instance for this binding": performFirstEnrollment always
    // creates a source instance for enrollment.localBindingId on THIS
    // attempt's own device too, so that check alone cannot distinguish "this
    // IS the winner's device" from "this is a same-binding orphan that
    // happens to look valid" — it would incorrectly treat shape 2 as shape 1
    // and rotate/return a credential for an abandoned device nothing will
    // ever clean up.
    const winningEnrollment = await ctx.deviceExporterStore.findEnrollmentByCodeHash(
      ctx.hashDeviceSecret(requireNonEmptyString(body.enrollment_code, "enrollment_code"))
    );
    if (winningEnrollment?.deviceId === deviceId) {
      const retry = await handleIdempotentReEnroll(ctx, res, enrollment, deviceId, now, pin);
      if (retry === "handled") {
        return;
      }
    }
    // Not shape 1 (or handleIdempotentReEnroll declined even the confirmed
    // winner, e.g. a revoke raced in): this attempt's device is not the one
    // that actually won the code. Revoke it so no active credential for an
    // abandoned device survives this request.
    await ctx.deviceExporterStore.revokeDevice(deviceId, now.toISOString());
    ctx.pdppError(res, 409, "invalid_request", "Enrollment code was consumed by another device", "enrollment_code");
    return;
  }

  res.status(201).json({
    connector_id: enrollConnectorKey,
    connector_instance_id: connectorInstance.connectorInstanceId,
    device_id: deviceId,
    device_token: deviceToken,
    local_binding_name: enrollment.localBindingId,
    object: "device_exporter_enrollment",
    source_instance_id: sourceInstanceId,
  });
}

// Read `capabilities.refresh_policy.maximum_staleness_seconds` off a connector
// manifest, returning a positive number of seconds or `null`. This is the same
// policy value the connection-health freshness projection consumes in
// `ref-control.ts` (`getMaximumStalenessSeconds`); the admin device-exporter
// staleness badge reads it from here so the two surfaces agree on when a
// collector is overdue rather than the badge hard-coding its own window.
function extractManifestMaximumStalenessSeconds(manifest: unknown): number | null {
  if (!manifest || typeof manifest !== "object") {
    return null;
  }
  const caps = (manifest as { capabilities?: unknown }).capabilities;
  if (!caps || typeof caps !== "object") {
    return null;
  }
  const refreshPolicy = (caps as { refresh_policy?: unknown }).refresh_policy;
  if (!refreshPolicy || typeof refreshPolicy !== "object" || Array.isArray(refreshPolicy)) {
    return null;
  }
  const value = (refreshPolicy as { maximum_staleness_seconds?: unknown }).maximum_staleness_seconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

// Resolve the manifest-declared maximum-staleness window (seconds) for a
// connector key, mirroring `resolveEnrollmentSource`'s resolution order:
// the local-collector catalog first (claude-code/codex), then a registered
// connector manifest. Returns `null` when no manifest resolves or the manifest
// declares no positive `maximum_staleness_seconds`, so the caller can keep an
// honest "unknown" posture instead of inventing a freshness window.
async function resolveConnectorMaximumStalenessSeconds(
  ctx: MountRefDeviceExportersContext,
  connectorId: string
): Promise<number | null> {
  const connectorKey = ctx.canonicalConnectorKey(connectorId) ?? connectorId;
  const localResult = ctx.readReferenceLocalConnectorCatalogManifestResult(connectorKey);
  if (localResult.kind === "verified") {
    return extractManifestMaximumStalenessSeconds(localResult.manifest);
  }
  if (localResult.kind === "invalid_pin") {
    ctx.logInvalidPinnedLocalConnectorProfile({
      connectorKey,
      expectedDigest: localResult.expectedDigest,
      observedDigest: localResult.observedDigest,
      reasonCategory: localResult.reasonCategory,
    });
    return null;
  }
  try {
    const manifest = await ctx.getConnectorManifest(connectorKey);
    return extractManifestMaximumStalenessSeconds(manifest);
  } catch {
    return null;
  }
}

// Build a connector-id → maximum-staleness-seconds map for the connectors a set
// of source instances reference. Reads each distinct connector's manifest once.
async function resolveStalenessWindowsByConnector(
  ctx: MountRefDeviceExportersContext,
  connectorIds: Iterable<string>
): Promise<Map<string, number | null>> {
  const windows = new Map<string, number | null>();
  for (const connectorId of new Set(connectorIds)) {
    // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
    windows.set(connectorId, await resolveConnectorMaximumStalenessSeconds(ctx, connectorId));
  }
  return windows;
}

// A device hosts one or more source instances, each potentially for a different
// connector. Pick the device's staleness window as the most lenient (largest)
// policy across its source instances: a heartbeat is only "stale" once it
// exceeds the longest legitimate refresh window any of the device's connectors
// declares, so a single short-window connector cannot over-alarm a device whose
// other connectors refresh slowly. Returns `null` when no source instance
// resolves a policy, so the device stays honestly non-stale rather than falling
// back to a hard-coded window.
function deviceMaximumStalenessSeconds(
  sourceList: readonly unknown[],
  windowsByConnector: Map<string, number | null>
): number | null {
  let maxSeconds: number | null = null;
  for (const source of sourceList) {
    const connectorId = (source as { connector_id?: unknown }).connector_id;
    if (typeof connectorId !== "string") {
      continue;
    }
    const seconds = windowsByConnector.get(connectorId) ?? null;
    if (seconds !== null && (maxSeconds === null || seconds > maxSeconds)) {
      maxSeconds = seconds;
    }
  }
  return maxSeconds;
}

function deriveSourceInstanceOutboxState(diagnostics: unknown): string {
  if (!diagnostics || typeof diagnostics !== "object") {
    return "unknown";
  }
  const d = diagnostics as Record<string, number | undefined>;
  if ((d.dead_letter ?? 0) > 0) {
    return "dead_letter";
  }
  if ((d.stale_leases ?? 0) > 0) {
    return "stale";
  }
  if ((d.retrying ?? 0) > 0) {
    return "retrying";
  }
  if ((d.pending ?? 0) > 0) {
    return "pending";
  }
  if ((d.backlog_open ?? 0) > 0) {
    return "backlog";
  }
  return "drained";
}

function isDrainedHealthyLocalHeartbeat(
  status: string | null,
  recordsPending: number | null,
  outbox: unknown
): boolean {
  return (
    status === "healthy" &&
    (recordsPending === null || recordsPending === 0) &&
    deriveSourceInstanceOutboxState(outbox) === "drained"
  );
}

function isLocalCollectorPolicyBudgetStream(stream: string): boolean {
  return stream === "local-collector/policy_budget" || stream.startsWith("local-collector/policy_budget/");
}

async function recoverDrainedPolicyBudgetGaps(
  ctx: MountRefDeviceExportersContext,
  connectorId: string,
  connectorInstanceId: string
): Promise<void> {
  const detailGapStore = ctx.getDefaultConnectorDetailGapStore();
  if (typeof detailGapStore.listPendingGaps !== "function") {
    return;
  }
  // `includeNonRetryable` is read-only inspection and is used ONLY for this narrowly
  // scoped completed-collector settlement: the loop below still clears nothing but
  // the collector's own `policy_budget` local-collector gaps.
  const gaps = await detailGapStore.listPendingGaps({
    connectorId,
    connectorInstanceId,
    grantId: null,
    includeNonRetryable: true,
    limit: 500,
  });
  for (const gap of gaps) {
    if (gap.reason === "policy_budget" && isLocalCollectorPolicyBudgetStream(gap.stream)) {
      // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
      await detailGapStore.markGapStatus(gap.gap_id, "recovered", {});
    }
  }
}

function normalizeHeartbeatSourceInstances(body: Record<string, unknown>): unknown[] {
  if (Array.isArray(body.source_instances)) {
    return body.source_instances as unknown[];
  }
  if (typeof body.source_instance_id === "string") {
    return [
      {
        last_error: body.last_error ?? null,
        outbox: body.outbox ?? null,
        records_pending: typeof body.records_pending === "number" ? body.records_pending : null,
        source_instance_id: body.source_instance_id,
        status: typeof body.status === "string" ? body.status : null,
      },
    ];
  }
  return [];
}

function normalizeDeviceIngestRecord(record: unknown, index: number) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    const err = new Error(`records[${index}] must be an object`) as Error & { code: string; param: string };
    err.code = "invalid_request";
    err.param = "records";
    throw err;
  }
  const r = storableRecord(record as Record<string, unknown>);
  const key = r.record_key ?? r.key ?? null;
  const op = r.op === undefined ? "upsert" : r.op;
  if (op !== "upsert" && op !== "delete") {
    const err = new Error(`records[${index}].op must be 'upsert' or 'delete'`) as Error & {
      code: string;
      param: string;
    };
    err.code = "invalid_request";
    err.param = "records";
    throw err;
  }
  const hasData = Object.hasOwn(r, "data");
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const data = r.data;
  const hasObject = Boolean(data) && typeof data === "object" && !Array.isArray(data);
  const complete =
    (typeof key === "string" || Array.isArray(key)) && (hasObject || (op === "delete" && !hasData));
  return {
    // A delete names its record in `data` too; the identity guard checks it.
    data: data ?? {},
    // No key or no data: only this record is refused, and its receipt keeps it as the device sent it.
    ...(complete ? {} : { incomplete: record as Record<string, unknown> }),
    emitted_at: typeof r.emitted_at === "string" ? r.emitted_at : undefined,
    key,
    // The store checks these three in the transaction that writes, as for a sync on this server (record-erasure.ts).
    ...(r.missing_fields === undefined ? {} : { missing_fields: r.missing_fields }),
    ...(r.only_if_absent === undefined ? {} : { only_if_absent: r.only_if_absent }),
    op,
    ...(r.replaced_by === undefined ? {} : { replaced_by: r.replaced_by }),
    stream: requireNonEmptyString(r.stream, `records[${index}].stream`),
  };
}

function normalizeDeviceIngestRecords(records: unknown): NormalizedDeviceRecord[] {
  if (!Array.isArray(records) || records.length === 0) {
    const err = new Error("records must be a non-empty array") as Error & { code: string; param: string };
    err.code = "invalid_request";
    err.param = "records";
    throw err;
  }
  return records.map((record, index) => normalizeDeviceIngestRecord(record, index));
}

function attemptContextError(message: string): Error {
  const err = new Error(message) as Error & { code: string; param: string };
  err.code = "invalid_request";
  err.param = "records";
  return err;
}

function retryableSemanticAttemptError(): Error {
  const err = new Error("required semantic indexing is temporarily unavailable") as Error & { code: string };
  err.code = "semantic_attempt_unavailable";
  return err;
}

function retryableBatchAttemptDeadlineError(): Error {
  const err = new Error("device ingest batch attempt deadline elapsed") as Error & { code: string };
  err.code = "device_ingest_retryable";
  return err;
}

function safeDeviceIngestAttemptError(): Error {
  const err = new Error("Device ingest is temporarily unavailable; retry the same batch") as Error & { code: string };
  err.code = "device_ingest_retryable";
  return err;
}

function declaredFields(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((field): field is string => typeof field === "string" && field.length > 0)
    : [];
}

function attemptStreamFacts(rawStreams: unknown[]): Record<string, DeviceAttemptContext["streams"][string]> {
  const streams: Record<string, DeviceAttemptContext["streams"][string]> = {};
  for (const value of rawStreams) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const stream = value as Record<string, unknown> & { schema?: { properties?: Record<string, unknown> } };
    if (typeof stream.name !== "string" || !stream.name) {
      continue;
    }
    const query = stream.query as Record<string, unknown> | null;
    const search =
      query && typeof query.search === "object" && !Array.isArray(query.search)
        ? (query.search as Record<string, unknown>)
        : null;
    streams[stream.name] = {
      appendOnly: stream.semantics === "append_only",
      consentTimeField:
        typeof stream.consent_time_field === "string" && stream.consent_time_field ? stream.consent_time_field : null,
      cursorField: typeof stream.cursor_field === "string" && stream.cursor_field ? stream.cursor_field : null,
      eventTimeField: declaredRecordEventTimeField(stream),
      lexicalFields: declaredFields(search?.lexical_fields),
      primaryKey: normalizePrimaryKey(stream.primary_key),
      semanticFields: declaredFields(search?.semantic_fields),
    };
  }
  return streams;
}

function assertDeclaredStreams(records: unknown[], streams: DeviceAttemptContext["streams"]): void {
  for (const [index, value] of records.entries()) {
    const { stream } = value as { stream?: unknown };
    if (!(typeof stream === "string" && streams[stream])) {
      throw attemptContextError(`records[${index}].stream is not declared by the connector manifest`);
    }
  }
}

type NormalizedDeviceRecord = ReturnType<typeof normalizeDeviceIngestRecord>;

/** Whether a record has a key and data that holds it. No retry can repair one that does not. */
function hasRecordIdentity(record: NormalizedDeviceRecord, streams: DeviceAttemptContext["streams"]): boolean {
  return (
    !record.incomplete &&
    recordIdentityError(streams[record.stream]?.primaryKey, record.key as string | string[], record.data) === null
  );
}

/**
 * Pure except for the read of the manifest and its revision: check every record's stream and reduce the
 * manifest to the exact facts the durable and index seams require.  This is
 * deliberately performed before `ensureProcessingBatch`; malformed new input
 * therefore cannot leave a resumable reservation behind.
 */
export async function compileDeviceAttemptContext(
  ctx: Pick<MountRefDeviceExportersContext, "getConnectorDeclarationRevision" | "getConnectorManifest" | "getSemanticCapabilityIdentity" | "isDeviceSemanticAttemptSupported">,
  connectorId: string,
  records: unknown[]
): Promise<DeviceAttemptContext> {
  // Read before the facts: if the declaration changes between the two reads, the first save refuses the attempt.
  const declarationRevision = await ctx.getConnectorDeclarationRevision(connectorId);
  const manifest = await ctx.getConnectorManifest(connectorId);
  const rawManifest = manifest as (Record<string, unknown> & { streams?: unknown }) | null;
  const rawStreams = rawManifest && Array.isArray(rawManifest.streams) ? rawManifest.streams : null;
  if (!(rawManifest && rawStreams)) {
    throw attemptContextError("connector manifest is unavailable for device ingest");
  }
  const streams = attemptStreamFacts(rawStreams);
  // Older signed profiles can still send this retired protocol stream beside
  // data. Accept its old identity shape without treating it as coverage proof.
  const retiredCoverageDiagnostic = !streams.coverage_diagnostics;
  if (retiredCoverageDiagnostic) {
    streams.coverage_diagnostics = {
      consentTimeField: null,
      cursorField: null,
      lexicalFields: [],
      primaryKey: ["id"],
      semanticFields: [],
    };
  }
  assertDeclaredStreams(records, streams);
  const requiresSemanticWork = records.some((record) => {
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    const stream = (record as { stream?: unknown }).stream;
    return typeof stream === "string" && (streams[stream]?.semanticFields.length ?? 0) > 0;
  });
  if (requiresSemanticWork && !ctx.isDeviceSemanticAttemptSupported()) {
    throw retryableSemanticAttemptError();
  }
  return {
    declarationRevision,
    manifestFingerprint: fingerprintDeviceAttemptManifest(rawManifest),
    retiredCoverageDiagnostic,
    semanticCapabilityIdentity: ctx.getSemanticCapabilityIdentity(),
    streams,
  };
}

function canonicalDeviceJson(value: unknown): string {
  return JSON.stringify(canonicalDeviceValue(value));
}

function canonicalDeviceHash(value: unknown): string {
  return createHash("sha256").update(canonicalDeviceJson(value)).digest("hex");
}

function canonicalDeviceValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalDeviceValue);
  }
  const canonical: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) {
      canonical[key] = canonicalDeviceValue(child);
    }
  }
  return canonical;
}

function canonicalDeviceRecords(records: unknown): { hash: string; records: unknown[] } {
  if (!Array.isArray(records)) {
    const err = new Error("records must be a non-empty array") as Error & { code: string; param: string };
    err.code = "invalid_request";
    err.param = "records";
    throw err;
  }
  const canonicalJson = canonicalDeviceJson(records);
  return {
    hash: createHash("sha256").update(canonicalJson).digest("hex"),
    records: JSON.parse(canonicalJson) as unknown[],
  };
}

/**
 * Reconstruct the hash emitted by the shipped durable collector. Its outbox
 * stores full LocalDeviceRecordEnvelope rows, hashes that array, and projects
 * those rows down to the wire `records` shape at send time. Every omitted
 * envelope field is present in the request identity, so the server can verify
 * this compatibility representation without trusting an opaque client hash.
 */
function canonicalCollectorEnvelopeHash(
  records: unknown[],
  identity: {
    batchId: string;
    batchSeq: number;
    connectorId: string;
    deviceId: string;
    sourceInstanceId: string;
  }
): string {
  const envelopes = records.map((value) => {
    const record =
      value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    const body = {
      connector_id: identity.connectorId,
      data: record.data,
      emitted_at: record.emitted_at,
      record_key: String(record.record_key),
      stream: record.stream,
    };
    return {
      batch_id: identity.batchId,
      batch_seq: identity.batchSeq,
      body_hash: canonicalDeviceHash(body),
      device_id: identity.deviceId,
      source_instance_id: identity.sourceInstanceId,
      ...body,
    };
  });
  return canonicalDeviceHash(envelopes);
}

function finalIndexPlanConcurrency(): number {
  const requested = Number.parseInt(process.env.PDPP_INGEST_FINAL_INDEX_PLAN_CONCURRENCY || "", 10);
  return Number.isInteger(requested) && requested > 0 ? Math.min(requested, 8) : DEFAULT_FINAL_INDEX_PLAN_CONCURRENCY;
}

function batchAttemptDeadlineMs(): number {
  const requested = Number.parseInt(process.env.PDPP_INGEST_BATCH_ATTEMPT_DEADLINE_MS || "", 10);
  if (!Number.isInteger(requested) || requested <= 0) {
    return DEFAULT_BATCH_ATTEMPT_DEADLINE_MS;
  }
  return Math.min(requested, 10 * 60_000);
}

function assertBatchAttemptBefore(deadline: number): void {
  if (performance.now() > deadline) {
    throw retryableBatchAttemptDeadlineError();
  }
}

function finalDeviceRecordPlan(records: unknown[], connectorInstanceId: string) {
  const finalRecords = new Map<string, { inputIndex: number; record: unknown }>();
  for (const [inputIndex, recordValue] of records.entries()) {
    const record = recordValue as { stream?: unknown; key?: unknown };
    const encodedKey = Array.isArray(record.key) ? JSON.stringify(record.key) : String(record.key);
    finalRecords.set(`${connectorInstanceId}\u0000${String(record.stream)}\u0000${encodedKey}`, {
      inputIndex,
      record: recordValue,
    });
  }
  return [...finalRecords.values()].sort((left, right) => left.inputIndex - right.inputIndex);
}

function deviceBatchIdentityMatches(
  outcome: BatchOutcomeRow,
  params: {
    bodyHash: string;
    sourceInstanceId: string;
    connectorInstanceId: string;
    connectorId: string;
    batchSeq: number;
  }
): boolean {
  if (!(outcome.connectorInstanceId || outcome.connectorId)) {
    return outcome.bodyHash === params.bodyHash && outcome.sourceInstanceId === params.sourceInstanceId;
  }
  return (
    outcome.bodyHash === params.bodyHash &&
    outcome.sourceInstanceId === params.sourceInstanceId &&
    outcome.connectorInstanceId === params.connectorInstanceId &&
    outcome.connectorId === params.connectorId &&
    outcome.batchSeq === params.batchSeq
  );
}

type GapStatMap = Map<string, { pending: number; lastUpdatedAt: string | null; reasons: Set<string> }>;
type OutcomeStatMap = Map<string, { accepted: number; rejected: number; lastIngestAt: string | null }>;

function accumulateGapRow(stats: GapStatMap, gap: GapRow): void {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  if (gap?.status !== "pending") {
    return;
  }
  const src = gap.source && typeof gap.source === "object" ? (gap.source as Record<string, unknown>) : null;
  if (src?.kind !== "local_device") {
    return;
  }
  const sourceInstanceId = typeof src.source_instance_id === "string" ? src.source_instance_id : null;
  if (!sourceInstanceId) {
    return;
  }
  const current = stats.get(sourceInstanceId) ?? { lastUpdatedAt: null, pending: 0, reasons: new Set<string>() };
  current.pending += 1;
  if (!current.lastUpdatedAt || (gap.updated_at && Date.parse(zoneStoredUtcTimestamp(gap.updated_at)) > Date.parse(zoneStoredUtcTimestamp(current.lastUpdatedAt)))) {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    current.lastUpdatedAt = gap.updated_at ?? current.lastUpdatedAt;
  }
  if (typeof gap.reason === "string" && gap.reason) {
    current.reasons.add(gap.reason);
  }
  stats.set(sourceInstanceId, current);
}

async function aggregateLocalCollectorGapStats(
  ctx: MountRefDeviceExportersContext,
  connectorIds: Set<string>
): Promise<{ stats: GapStatMap; unreliableIds: Set<string> }> {
  const stats: GapStatMap = new Map();
  const unreliableIds = new Set<string>();
  const detailGapStore = ctx.getDefaultConnectorDetailGapStore();
  if (typeof detailGapStore.listPendingGapsForConnector !== "function") {
    return { stats, unreliableIds };
  }
  for (const connectorId of connectorIds) {
    let gaps: GapRow[] = [];
    try {
      // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
      gaps = await detailGapStore.listPendingGapsForConnector?.(connectorId, { limit: 500 });
    } catch {
      unreliableIds.add(connectorId);
      gaps = [];
    }
    for (const gap of gaps) {
      accumulateGapRow(stats, gap);
    }
  }
  return { stats, unreliableIds };
}

function aggregateOutcomeStats(outcomes: BatchOutcomeRow[]): OutcomeStatMap {
  const map: OutcomeStatMap = new Map();
  for (const outcome of outcomes) {
    const key = outcome.sourceInstanceId;
    const current = map.get(key) ?? { accepted: 0, lastIngestAt: null, rejected: 0 };
    if (outcome.status === "accepted") {
      current.accepted += outcome.response?.accepted_record_count ?? 0;
    }
    // An accepted batch can hold single records that were refused.
    if (outcome.status === "accepted" || outcome.status === "rejected") {
      current.rejected += outcome.response?.rejected_record_count ?? 0;
    }
    if (
      outcome.status === "accepted" &&
      outcome.acceptedAt &&
      (!current.lastIngestAt || outcome.acceptedAt > current.lastIngestAt)
    ) {
      current.lastIngestAt = outcome.acceptedAt;
    }
    map.set(key, current);
  }
  return map;
}

function projectSourceInstance(
  ctx: MountRefDeviceExportersContext,
  source: SourceInstanceRow,
  devicesById: Map<string, DeviceRow>,
  connectorInstancesById: Map<string, ConnectorInstanceRow>,
  connectorInstancesByBinding: Map<string, ConnectorInstanceRow>,
  outcomeStats: OutcomeStatMap,
  gapStats: GapStatMap,
  unreliableIds: Set<string>,
  now: number
): unknown {
  const stats = outcomeStats.get(source.sourceInstanceId) ?? { accepted: 0, lastIngestAt: null, rejected: 0 };
  const device = devicesById.get(source.deviceId);
  const identityKey = ctx.makeConnectorInstanceSourceBindingKey(
    deviceExporterSourceBindingIdentity(source.localBindingId)
  );
  let connectorInstance: ConnectorInstanceRow | undefined;
  if (source.connectorInstanceId) {
    connectorInstance = connectorInstancesById.get(source.connectorInstanceId);
  } else if (device) {
    connectorInstance = connectorInstancesByBinding.get(`${source.connectorId}\nlocal_device\n${identityKey}`);
  }
  const gap = gapStats.get(source.sourceInstanceId) ?? null;
  const outboxDiagnostics = source.outboxDiagnostics ?? null;
  // Last status without age is not current health. A one-shot collector that
  // was killed leaves its last lifecycle status in the column forever, so the
  // presented health is derived against the declared lease and the raw column
  // is kept alongside as evidence rather than as the answer.
  const heartbeatHealth = presentHeartbeatHealth({
    lastHeartbeatAt: source.lastHeartbeatAt,
    lastHeartbeatStatus: source.lastHeartbeatStatus,
    nowIso: new Date(now).toISOString(),
  });
  return {
    accepted_record_count: stats.accepted,
    connector_id: source.connectorId,
    connector_instance_id: connectorInstance?.connectorInstanceId ?? null,
    created_at: source.createdAt,
    device_id: source.deviceId,
    display_name: source.displayName,
    heartbeat_age_ms: heartbeatHealth.ageMs,
    // Presented health: the collector's status only while within lease,
    // otherwise `stale`/`unknown`. This is what a reader should render.
    heartbeat_health: heartbeatHealth.status,
    // The lease the age was judged against, so a reader can see the policy
    // that produced `heartbeat_health` instead of inferring it.
    heartbeat_lease_ms: heartbeatHealth.leaseMs,
    last_error: source.lastError,
    last_heartbeat_at: source.lastHeartbeatAt ?? null,
    // Raw last-observed column, retained as evidence. NOT current health —
    // read `heartbeat_health` for that.
    last_heartbeat_status: source.lastHeartbeatStatus ?? null,
    last_ingest_at: stats.lastIngestAt,
    local_binding_name: source.localBindingId,
    local_collector_gaps: {
      last_updated_at: zoneStoredUtcTimestamp(gap?.lastUpdatedAt ?? null),
      pending_count: gap ? gap.pending : 0,
      reasons: gap ? [...gap.reasons].sort() : [],
      unreliable: unreliableIds.has(source.connectorId),
    },
    object: "device_source_instance",
    outbox_diagnostics: outboxDiagnostics,
    outbox_state: deriveSourceInstanceOutboxState(outboxDiagnostics),
    records_pending: source.recordsPending ?? null,
    rejected_record_count: stats.rejected,
    source_instance_id: source.sourceInstanceId,
  };
}

function projectDeviceExporter(
  device: DeviceRow,
  sourceList: unknown[],
  now: number,
  maximumStalenessSeconds: number | null
): unknown {
  const lastIngestAt = sourceList.reduce((latest: string | null, source) => {
    const s = source as { last_ingest_at?: string | null };
    return !latest || (s.last_ingest_at && s.last_ingest_at > latest) ? (s.last_ingest_at ?? latest) : latest;
  }, null);
  const lastHeartbeatAt = device.lastHeartbeatAt ?? null;
  // Policy-aware staleness: a heartbeat is "stale" once it exceeds the
  // connector's declared `maximum_staleness_seconds`, the same policy the
  // connection-health freshness projection uses. `deriveReferenceFreshness`
  // anchors freshness on the heartbeat timestamp (there is no scheduler run for
  // a push-mode local collector) and returns `unknown` — never `stale` — when
  // no policy resolves, so an unknown-policy device is honestly not flagged
  // rather than alarmed on a hard-coded window.
  const stale =
    deriveReferenceFreshness({
      maximumStalenessSeconds,
      now,
      recordLastUpdatedAt: lastHeartbeatAt,
    }).status === "stale";
  return {
    // Build-derived agent version the device last reported on a heartbeat (e.g.
    // `0.0.0+43f63825f01a`), persisted on the device row. Owner-only diagnostic:
    // it lets an owner see which collector build a host is running — and catch
    // stale-build drift — without inspecting `dist/` mtimes on the machine.
    // Additive and nullable: a device that has never reported a version surfaces
    // `null` and is not alarmed on its absence.
    agent_version: device.agentVersion ?? null,
    created_at: device.createdAt,
    device_id: device.deviceId,
    display_name: device.displayName,
    last_error: device.lastError,
    last_heartbeat_at: lastHeartbeatAt,
    last_ingest_at: lastIngestAt,
    object: "device_exporter",
    revoked_at: device.revokedAt,
    source_instances: sourceList,
    stale,
    status: device.status,
    subject_id: device.ownerSubjectId,
  };
}

async function buildDeviceExporterDiagnostics(
  ctx: MountRefDeviceExportersContext,
  ownerSubjectId: string
): Promise<unknown[]> {
  const store = ctx.deviceExporterStore;
  const scope = personScopeFromCheckedSubject(ownerSubjectId, "owner_session");
  const [devices, sourceInstances, outcomes] = await Promise.all([
    store.listDevices(ownerSubjectId),
    store.listSourceInstancesForOwner(scope),
    store.listBatchOutcomesForOwner(scope, { limit: 5000 }),
  ]);
  const now = Date.now();
  const connectorInstances = await ctx.createRequestConnectorInstanceStore().listByOwner(ownerSubjectId);
  const devicesById = new Map(devices.map((d) => [d.deviceId, d]));
  const connectorInstancesById = new Map(connectorInstances.map((i) => [i.connectorInstanceId, i]));
  const connectorInstancesByBinding = new Map(
    connectorInstances.map((i) => [`${i.connectorId}\n${i.sourceKind}\n${i.sourceBindingKey}`, i])
  );
  const connectorIds = new Set(sourceInstances.map((s) => s.connectorId).filter(Boolean));
  const { stats: gapStats, unreliableIds } = await aggregateLocalCollectorGapStats(ctx, connectorIds);
  const outcomeStats = aggregateOutcomeStats(outcomes);
  const stalenessWindowsByConnector = await resolveStalenessWindowsByConnector(ctx, connectorIds);

  const sourcesByDevice = new Map<string, unknown[]>();
  for (const source of sourceInstances) {
    const projected = projectSourceInstance(
      ctx,
      source,
      devicesById,
      connectorInstancesById,
      connectorInstancesByBinding,
      outcomeStats,
      gapStats,
      unreliableIds,
      now
    );
    const list = sourcesByDevice.get(source.deviceId) ?? [];
    list.push(projected);
    sourcesByDevice.set(source.deviceId, list);
  }
  return devices.map((device) => {
    const sourceList = sourcesByDevice.get(device.deviceId) ?? [];
    return projectDeviceExporter(
      device,
      sourceList,
      now,
      deviceMaximumStalenessSeconds(sourceList, stalenessWindowsByConnector)
    );
  });
}

async function resolveAuthorizedDeviceSource(
  ctx: MountRefDeviceExportersContext,
  req: RouteRequest,
  res: RouteResponse,
  deviceId: string,
  sourceInstanceId: string,
  { notFoundStatus = 400 } = {}
): Promise<{ sourceInstance: SourceInstanceRow; connectorInstance: ConnectorInstanceRow } | null> {
  const store = ctx.deviceExporterStore;
  const sourceInstance = await store.getSourceInstance(deviceId, sourceInstanceId);
  if (sourceInstance?.status !== "active") {
    ctx.pdppError(
      res,
      notFoundStatus,
      notFoundStatus === 404 ? "not_found" : "invalid_request",
      `Unknown source_instance_id '${sourceInstanceId}'`,
      "source_instance_id"
    );
    return null;
  }
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const ownerSubjectId = req.deviceExporter?.ownerSubjectId ?? "";
  const connectorInstance = await resolveActiveDeviceConnectorInstance(ctx, deviceId, ownerSubjectId, sourceInstance);
  if (!connectorInstance || connectorInstance.ownerSubjectId !== ownerSubjectId) {
    ctx.pdppError(
      res,
      403,
      "permission_error",
      "source_instance_id is not authorized for an active connector instance",
      "source_instance_id"
    );
    return null;
  }
  return { connectorInstance, sourceInstance };
}

async function resolveActiveDeviceConnectorInstance(
  ctx: MountRefDeviceExportersContext,
  _deviceId: string,
  ownerSubjectId: string,
  sourceInstance: SourceInstanceRow
): Promise<ConnectorInstanceRow | null> {
  const store = ctx.createRequestConnectorInstanceStore();
  if (sourceInstance.connectorInstanceId) {
    const instance = await store.get(sourceInstance.connectorInstanceId);
    if (
      instance &&
      instance.status === "active" &&
      instance.ownerSubjectId === ownerSubjectId &&
      sameConnectorType(ctx, instance.connectorId, sourceInstance.connectorId)
    ) {
      return instance;
    }
    return null;
  }
  const identity = deviceExporterSourceBindingIdentity(sourceInstance.localBindingId);
  const instance = await store.getByBinding({
    connectorId: ctx.canonicalConnectorKey(sourceInstance.connectorId) ?? sourceInstance.connectorId,
    ownerSubjectId,
    sourceBindingKey: ctx.makeConnectorInstanceSourceBindingKey(identity),
    sourceKind: "local_device",
  });
  if (instance?.status !== "active") {
    return null;
  }
  return instance;
}

// Enrollment-code lifetime in seconds: the caller's value when it is an
// integer inside the accepted window, the 15-minute default when unstated, or
// `null` when stated but out of range (the caller turns that into a typed 400).
function resolveEnrollmentCodeLifetimeSeconds(raw: unknown): number | null {
  const seconds = Number.isInteger(raw) ? (raw as number) : 15 * 60;
  return seconds < 60 || seconds > 86_400 ? null : seconds;
}

/**
 * Resolve which binding an enrollment-code request targets. Two ways to name
 * it, and exactly one may be used, so a request can never state a target twice
 * and disagree with itself:
 *
 *   - `connector_instance_id` — address an EXISTING connection and derive its
 *     binding server-side (the rebind path).
 *   - `connector_id` + `local_binding_name` — name a binding directly (the
 *     original path, unchanged).
 *
 * Returns `null` after writing the error response.
 */
async function resolveEnrollmentCodeTarget(
  ctx: MountRefDeviceExportersContext,
  req: RouteRequest,
  res: RouteResponse,
  body: Record<string, unknown>
): Promise<{ addressedConnectionId: string | null; connectorId: string; localBindingId: string } | null> {
  const addressedConnectionId =
    typeof body.connector_instance_id === "string" && body.connector_instance_id.trim()
      ? body.connector_instance_id.trim()
      : null;
  if (!addressedConnectionId) {
    return {
      addressedConnectionId: null,
      connectorId: requireNonEmptyString(body.connector_id, "connector_id"),
      localBindingId: requireNonEmptyString(body.local_binding_name, "local_binding_name"),
    };
  }
  if (body.connector_id || body.local_binding_name) {
    ctx.pdppError(
      res,
      400,
      "invalid_request",
      "Provide either connector_instance_id or connector_id + local_binding_name, not both",
      "connector_instance_id"
    );
    return null;
  }
  return resolveEnrollmentTargetConnection(ctx, req, res, addressedConnectionId);
}

async function resolveEnrollmentTargetConnection(
  ctx: MountRefDeviceExportersContext,
  req: RouteRequest,
  res: RouteResponse,
  addressedConnectionId: string
) {
  const ownerSubjectId = ctx.ownerPersonScope(req).personId;
  const instance = await ctx.createRequestConnectorInstanceStore().getForOwner(addressedConnectionId, ownerSubjectId);
  const resolved = resolveOwnedEnrollmentTarget(instance);
  if ("code" in resolved) {
    ctx.pdppError(res, resolved.status, resolved.code, resolved.message, "connector_instance_id");
    return null;
  }
  return { addressedConnectionId, connectorId: resolved.connectorId, localBindingId: resolved.localBindingId };
}

// ─── Route mounts ────────────────────────────────────────────────────────────

// POST /_ref/device-exporters/enrollment-codes
// Owner-authenticated enrollment code creation.
export function mountRefDeviceExporterEnrollmentCodes(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.post(
    "/_ref/device-exporters/enrollment-codes",
    { contract: "refCreateDeviceExporterEnrollmentCode" },
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const body = (req.body as Record<string, unknown>) || {};
        const target = await resolveEnrollmentCodeTarget(ctx, req, res, body);
        if (!target) {
          // resolveEnrollmentCodeTarget already wrote the error response.
          return;
        }
        const { addressedConnectionId, connectorId, localBindingId } = target;
        // Resolve the manifest-derived source kind up front so a connector with
        // no resolvable binding — or a caller-supplied `source_kind` that
        // contradicts the manifest — is rejected before a code is minted, rather
        // than failing only at enroll time. Throws SourceKindResolutionError
        // (mapped to 400 by handleError).
        const enrollConnectorKey = ctx.canonicalConnectorKey(connectorId) ?? connectorId;
        const { sourceKind } = await resolveEnrollmentSource(
          ctx,
          enrollConnectorKey,
          ctx.readReferenceLocalConnectorCatalogManifestResult(enrollConnectorKey),
          typeof body.source_kind === "string" ? body.source_kind : null
        );
        const now = new Date();
        const expiresInSeconds = resolveEnrollmentCodeLifetimeSeconds(body.expires_in_seconds);
        if (expiresInSeconds === null) {
          ctx.pdppError(
            res,
            400,
            "invalid_request",
            "expires_in_seconds must be between 60 and 86400",
            "expires_in_seconds"
          );
          return;
        }
        // The owner minting this code (dashboard/owner-agent) MAY declare the
        // boundary the device should enroll within — the SAME
        // `{since?, source_roots?}` shape and reject-not-coerce validation
        // `enrollment-scope-narrowing.ts`'s `parseDeviceScopeRequest` already
        // enforces for what a device may separately REQUEST at enroll time.
        // Staged here on the code (mirroring `mintEnrollmentNextStep`'s
        // owner-bearer path) rather than written to `connector_state`
        // directly, because no connection exists yet to hold it.
        const parsedOwnerScope = parseDeviceScopeRequest(body.collection_scope);
        if (!parsedOwnerScope.ok) {
          ctx.pdppError(res, 400, "invalid_request", parsedOwnerScope.message, "collection_scope");
          return;
        }
        const ownerDeclaredScope = parsedOwnerScope.request.kind === "declared" ? parsedOwnerScope.request.scope ?? {} : null;
        const ownerSubjectId = ctx.ownerPersonScope(req).personId;
        const targetId = addressedConnectionId ?? (await ctx.createRequestConnectorInstanceStore().getByBinding({
          connectorId: enrollConnectorKey, ownerSubjectId, sourceKind,
          sourceBindingKey: ctx.makeConnectorInstanceSourceBindingKey(deviceExporterSourceBindingIdentity(localBindingId, sourceKind)),
        }))?.connectorInstanceId ?? null;
        const preview = await previewEnrollmentScope(ctx.getSyncState, enrollConnectorKey, targetId, ownerDeclaredScope, now.toISOString());

        const enrollmentCode = ctx.generateReferenceSecret("lde", 18);
        const expiresAt = new Date(now.getTime() + expiresInSeconds * 1000).toISOString();
        await ctx.deviceExporterStore.createEnrollmentCode({
          codeHash: ctx.hashDeviceSecret(enrollmentCode),
          collectionScope: ownerDeclaredScope,
          connectorId,
          createdAt: now.toISOString(),
          displayName:
            typeof body.display_name === "string" && (body.display_name as string).trim()
              ? (body.display_name as string).trim()
              : null,
          enrollmentCodeId: ctx.generateSpineId("denroll"),
          expiresAt,
          localBindingId,
          ownerSubjectId,
        });
        res.status(201).json({
          collection_scope: preview,
          connector_id: connectorId,
          // Echo the connection this code will resolve to when it was addressed
          // by id, so the owner can confirm the target BEFORE handing the code
          // to a device — the check that would have caught the fork.
          ...(addressedConnectionId ? { connector_instance_id: addressedConnectionId } : {}),
          enrollment_code: enrollmentCode,
          expires_at: expiresAt,
          local_binding_name: localBindingId,
          object: "device_exporter_enrollment_code",
        });
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === "local_collector_profile_repair_required") {
          ctx.pdppError(res, 409, "local_collector_profile_repair_required", (err as Error).message, "connector_id");
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );
}

// Handles a CONSUMED enrollment code (design D2): the original transport-
// failure case, where the response was lost after the code was marked
// consumed and enrollment.deviceId is already fixed. Returns true when a
// response was written (either the D2 idempotent-resume succeeded, or the
// replay was explicitly rejected) — the caller must not proceed to
// performFirstEnrollment either way, since a CONSUMED code can never be
// claimed by consumeEnrollmentCode (`WHERE status = 'pending'`); letting a
// declined replay fall through would create a brand-new, unrelated,
// unclaimable device masked as success by ITS OWN
// resolveOrCreateEnrollmentDevice/rotateDeviceCredential succeeding before
// the doomed consume attempt is even reached. Returns false only for a
// PENDING code, which performFirstEnrollment handles (its partial-write /
// stable-binding resume, design D5/D6, is resolved separately and
// atomically inside performFirstEnrollment via resolveOrCreateEnrollmentDevice
// — a durable, lock-serialized decision; doing an orphan lookup here too
// would create exactly the check-then-act race that lock exists to prevent).
async function respondIfConsumedCodeReplay(
  ctx: MountRefDeviceExportersContext,
  res: RouteResponse,
  enrollment: ReEnrollableEnrollment,
  now: Date,
  pin: PinnedLocalCollectorManifestResult
): Promise<boolean> {
  if (enrollment.status !== "consumed") {
    return false;
  }
  const retry = await handleIdempotentReEnroll(ctx, res, enrollment, enrollment.deviceId, now, pin);
  if (retry === "handled") {
    return true;
  }
  ctx.pdppError(res, 400, "invalid_request", "Enrollment code is invalid or already used", "enrollment_code");
  return true;
}

// POST /_ref/device-exporters/enroll
// Public (no owner session); exchanges enrollment code for device credentials.
export function mountRefDeviceExporterEnroll(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.post(
    "/_ref/device-exporters/enroll",
    { contract: "refExchangeDeviceExporterEnrollmentCode" },
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        if (ctx.enforceCollectorProtocolVersion(req, res)) {
          return;
        }
        const body = (req.body as Record<string, unknown>) || {};
        const enrollmentCode = requireNonEmptyString(body.enrollment_code, "enrollment_code");
        const enrollment = await ctx.deviceExporterStore.findEnrollmentByCodeHash(ctx.hashDeviceSecret(enrollmentCode));
        const now = new Date();
        if (!enrollment || (enrollment.status !== "pending" && enrollment.status !== "consumed")) {
          ctx.pdppError(res, 400, "invalid_request", "Enrollment code is invalid or already used", "enrollment_code");
          return;
        }
        // A computer belongs to the person who made the code. A request that carries a different person's
        // sign-in is refused before anything is consumed; a bare device exchange (no sign-in) is the code's
        // own bearer and attaches to the code's person.
        const signedIn = await ctx.readSignedInPerson(req);
        if (signedIn !== null && signedIn !== enrollment.ownerSubjectId) {
          ctx.pdppError(res, 403, "forbidden", "This enrollment code belongs to another person. Make a new one while signed in as yourself.", "enrollment_code");
          return;
        }
        // Expiry is enforced for BOTH first enrollment and idempotent retry: a
        // consumed-but-expired code is no longer a valid retry target.
        if (Date.parse(enrollment.expiresAt) <= now.getTime()) {
          if (enrollment.status === "pending") {
            await ctx.deviceExporterStore.revokeEnrollmentCode(enrollment.enrollmentCodeId, now.toISOString());
          }
          ctx.pdppError(res, 410, "invalid_request", "Enrollment code has expired", "enrollment_code");
          return;
        }

        // A device MAY offer a scope alongside the code (a `connect`-style
        // collector's --recent/--all/--since). It is validated and resolved
        // against whatever the enrollment code already declared BEFORE any
        // state changes, so a malformed or widening request is rejected with
        // nothing consumed or written — same fail-closed posture as an
        // invalid enrollment_code. See `enrollment-scope-narrowing.ts`.
        const parsedScope = parseDeviceScopeRequest(body.collection_scope);
        if (!parsedScope.ok) {
          ctx.pdppError(res, 400, "invalid_request", parsedScope.message, "collection_scope");
          return;
        }
        const scopeVerdict = resolveEnrollmentScope({
          device: parsedScope.request,
          now: enrollment.createdAt,
          serverDeclared: enrollment.collectionScope,
        });
        if (!scopeVerdict.accepted) {
          ctx.pdppError(res, 400, "invalid_request", scopeVerdict.reason, "collection_scope");
          return;
        }

        // The one pin read for this request: both the retry path and first
        // redemption validate and register from this result.
        const enrollConnectorKey = ctx.canonicalConnectorKey(enrollment.connectorId) ?? enrollment.connectorId;
        const pin = ctx.readReferenceLocalConnectorCatalogManifestResult(enrollConnectorKey);

        if (await respondIfConsumedCodeReplay(ctx, res, enrollment, now, pin)) {
          return;
        }

        await performFirstEnrollment(ctx, req, res, body, enrollment, now, scopeVerdict.effective, parsedScope.request, pin);
      } catch (err) {
        respondEnrollError(ctx, res, err);
      }
    }
  );
}

// GET /_ref/device-exporters
export function mountRefDeviceExportersList(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.get(
    "/_ref/device-exporters",
    { contract: "refListDeviceExporters" },
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        res.json({
          data: await buildDeviceExporterDiagnostics(ctx, ctx.getOwnerSubjectId(req)),
          object: "list",
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// GET /_ref/device-exporters/source-instances
export function mountRefDeviceExporterSourceInstances(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.get(
    "/_ref/device-exporters/source-instances",
    { contract: "refListDeviceExporterSourceInstances" },
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const diagnostics = await buildDeviceExporterDiagnostics(ctx, ctx.getOwnerSubjectId(req));
        const requestedDeviceId =
          typeof req.query.device_id === "string" && (req.query.device_id as string).trim()
            ? (req.query.device_id as string).trim()
            : null;
        const requestedConnectorInstanceId =
          typeof req.query.connector_instance_id === "string" && (req.query.connector_instance_id as string).trim()
            ? (req.query.connector_instance_id as string).trim()
            : null;
        const data = (diagnostics as Array<{ source_instances: unknown[] }>)
          .flatMap((device) => device.source_instances)
          .filter((source) => {
            const s = source as { device_id: string };
            return !requestedDeviceId || s.device_id === requestedDeviceId;
          })
          .filter((source) => {
            const s = source as { connector_instance_id: string };
            return !requestedConnectorInstanceId || s.connector_instance_id === requestedConnectorInstanceId;
          });
        res.json({ data, object: "list" });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// GET /_ref/device-exporters/diagnostics
export function mountRefDeviceExporterDiagnostics(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.get(
    "/_ref/device-exporters/diagnostics",
    { contract: "refListDeviceExporterDiagnostics" },
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        res.json({
          data: await buildDeviceExporterDiagnostics(ctx, ctx.getOwnerSubjectId(req)),
          object: "list",
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// POST /_ref/device-exporters/:deviceId/revoke
export function mountRefDeviceExporterRevoke(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  const revoke = (onlyUnused: boolean) => async (req: RouteRequest, res: RouteResponse) => {
    try {
      const deviceId = decodeURIComponent(req.params.deviceId as string);
      const device = await ctx.deviceExporterStore.getDevice(deviceId);
      if (!device || device.ownerSubjectId !== ctx.getOwnerSubjectId(req)) {
        ctx.pdppError(res, 404, "not_found", "Device exporter not found");
        return;
      }
      const revokedAt = new Date().toISOString();
      if (!(await ctx.deviceExporterStore.revokeDevice(deviceId, revokedAt, onlyUnused))) {
        ctx.pdppError(res, 409, "invalid_request", "This collector is no longer an unused set-up.");
        return;
      }
      res.json({ device_id: deviceId, object: "device_exporter_revocation", revoked_at: revokedAt });
    } catch (err) {
      ctx.handleError(res, err);
    }
  };
  app.post(
    "/_ref/device-exporters/:deviceId/revoke",
    { contract: "refRevokeDeviceExporter" },
    ctx.requireOwnerSession,
    revoke(false)
  );
  // A separate path makes the unused precondition fail closed on older servers.
  app.post("/_ref/device-exporters/:deviceId/revoke/unused", ctx.requireOwnerSession, revoke(true));
}

// POST /_ref/device-exporters/:deviceId/self-revoke
//
// A device credential may revoke itself, never another device: auth is the
// device's own bearer token (not an owner session), and the path deviceId
// must match the credential that authenticated the request. This is the
// route `pdpp-local-collector logout` calls before deleting its local
// profile — without it, a local device has no way to close its own
// server-side lane, and logout could only ever delete local state while the
// device token stayed live against the reference deployment indefinitely.
export function mountRefDeviceExporterSelfRevoke(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.post(
    "/_ref/device-exporters/:deviceId/self-revoke",
    { contract: "refSelfRevokeDeviceExporter" },
    ctx.requireDeviceExporterCredential,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const deviceId = decodeURIComponent(req.params.deviceId as string);
        if (deviceId !== req.deviceExporter?.deviceId) {
          ctx.pdppError(res, 403, "permission_error", "Device credential is not valid for this device");
          return;
        }
        const revokedAt = new Date().toISOString();
        await ctx.deviceExporterStore.revokeDevice(deviceId, revokedAt);
        res.json({ device_id: deviceId, object: "device_exporter_revocation", revoked_at: revokedAt });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

async function markHeartbeatSourceInstance(input: {
  ctx: MountRefDeviceExportersContext;
  deviceId: string;
  receivedAt: string;
  req: RouteRequest;
  res: RouteResponse;
  source: unknown;
}): Promise<boolean> {
  const { ctx, deviceId, receivedAt, req, res, source } = input;
  const s = source as Record<string, unknown>;
  const sourceInstanceId = requireNonEmptyString(s.source_instance_id, "source_instance_id");
  const authorized = await resolveAuthorizedDeviceSource(ctx, req, res, deviceId, sourceInstanceId);
  if (!authorized) {
    return false;
  }

  const status = typeof s.status === "string" ? s.status : null;
  const recordsPending = typeof s.records_pending === "number" ? s.records_pending : null;
  const outboxDiagnostics = (s.outbox as unknown) ?? null;
  await ctx.deviceExporterStore.markSourceInstanceHeartbeat(deviceId, sourceInstanceId, {
    lastError: ctx.sanitizeDeviceExporterDiagnostic(s.last_error),
    outboxDiagnostics,
    receivedAt,
    recordsPending,
    status,
  });
  if (
    isDrainedHealthyLocalHeartbeat(status, recordsPending, outboxDiagnostics) &&
    authorized.connectorInstance.connectorInstanceId
  ) {
    await recoverDrainedPolicyBudgetGaps(
      ctx,
      authorized.sourceInstance.connectorId,
      authorized.connectorInstance.connectorInstanceId
    );
  }
  return true;
}

// POST /_ref/device-exporters/:deviceId/heartbeat
export function mountRefDeviceExporterHeartbeat(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.post(
    "/_ref/device-exporters/:deviceId/heartbeat",
    { contract: "refHeartbeatDeviceExporter" },
    ctx.requireDeviceExporterCredential,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const deviceId = decodeURIComponent(req.params.deviceId as string);
        if (deviceId !== req.deviceExporter?.deviceId) {
          ctx.pdppError(res, 403, "permission_error", "Device credential is not valid for this device");
          return;
        }
        const body = (req.body as Record<string, unknown>) || {};
        const receivedAt = new Date().toISOString();
        await ctx.deviceExporterStore.markDeviceHeartbeat(deviceId, {
          agentVersion: typeof body.agent_version === "string" ? body.agent_version : null,
          lastError: ctx.sanitizeDeviceExporterDiagnostic(body.last_error),
          receivedAt,
        });
        for (const source of normalizeHeartbeatSourceInstances(body)) {
          // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
          const accepted = await markHeartbeatSourceInstance({ ctx, deviceId, receivedAt, req, res, source });
          if (!accepted) {
            return;
          }
        }
        res.json({
          device_id: deviceId,
          object: "device_exporter_heartbeat",
          received_at: receivedAt,
          status: "accepted",
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// POST /_ref/device-exporters/:deviceId/ingest-batches
export function mountRefDeviceExporterIngestBatches(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.post(
    "/_ref/device-exporters/:deviceId/ingest-batches",
    { bodyLimit: HOSTED_INGEST_MAX_REQUEST_BYTES, contract: "refIngestDeviceExporterBatch" },
    ctx.requireDeviceExporterCredential,
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: this boundary deliberately keeps credential, identity, hash, and response precedence visible together.
    async (req: RouteRequest, res: RouteResponse) => {
      // Set once the device and source are authorized. Every later refusal is a
      // batch the server received for this connection and did not admit.
      let observedConnectorInstanceId: string | null = null;
      try {
        const deviceId = decodeURIComponent(req.params.deviceId as string);
        if (deviceId !== req.deviceExporter?.deviceId) {
          ctx.pdppError(res, 403, "permission_error", "Device credential is not valid for this device");
          return;
        }
        const body = (req.body as Record<string, unknown>) || {};
        const bodyDeviceId = requireNonEmptyString(body.device_id, "device_id");
        if (bodyDeviceId !== deviceId) {
          ctx.pdppError(res, 400, "invalid_request", "body device_id must match path deviceId", "device_id");
          return;
        }
        const sourceInstanceId = requireNonEmptyString(body.source_instance_id, "source_instance_id");
        const batchId = requireNonEmptyString(body.batch_id, "batch_id");
        const bodyHash = requireNonEmptyString(body.body_hash, "body_hash");
        const requestConnectorId = requireNonEmptyString(body.connector_id, "connector_id");
        if (!Number.isInteger(body.batch_seq) || (body.batch_seq as number) < 0) {
          ctx.pdppError(res, 400, "invalid_request", "batch_seq must be a non-negative integer", "batch_seq");
          return;
        }
        const authorized = await resolveAuthorizedDeviceSource(ctx, req, res, deviceId, sourceInstanceId);
        if (!authorized) {
          return;
        }
        const { sourceInstance, connectorInstance } = authorized;
        observedConnectorInstanceId = connectorInstance.connectorInstanceId;
        const sourceConnectorMatches = sameConnectorType(ctx, sourceInstance.connectorId, requestConnectorId);
        // Reservation identity and attempt facts use the canonical connector
        // key, not the URL/legacy alias supplied by the collector. This keeps
        // aliases on one CAS/reservation namespace while preserving the
        // source-binding authorization check above.
        const connectorId = ctx.canonicalConnectorKey(requestConnectorId) ?? requestConnectorId;
        const canonical = canonicalDeviceRecords(body.records);
        const collectorEnvelopeHash = canonicalCollectorEnvelopeHash(canonical.records, {
          batchId,
          batchSeq: body.batch_seq as number,
          connectorId: requestConnectorId,
          deviceId,
          sourceInstanceId,
        });
        if (!SHA256_HEX.test(bodyHash) || (bodyHash !== canonical.hash && bodyHash !== collectorEnvelopeHash)) {
          await observeRefusedBatch(connectorInstance.connectorInstanceId);
          ctx.pdppError(
            res,
            400,
            "device_batch_hash_mismatch",
            "body_hash does not match canonical records",
            "body_hash"
          );
          return;
        }

        await processDeviceIngestBatch(ctx, res, {
          batchId,
          batchSeq: body.batch_seq as number,
          bodyHash,
          connectorId,
          connectorInstance,
          deviceId,
          records: normalizeDeviceIngestRecords(canonical.records),
          sourceConnectorMatches,
          sourceInstanceId,
        });
      } catch (err) {
        // A batch refused after authorization is an observed attempt, and its
        // revision is its only durable effect. When that revision cannot be
        // recorded (or an earlier one in this request failed), the device gets
        // the retryable 503, never a definitive refusal the server cannot order.
        if (
          observedConnectorInstanceId &&
          (isCollectionRevisionUnavailable(err) || !(await recordedRefusal(observedConnectorInstanceId)))
        ) {
          res.setHeader("Retry-After", "1");
          ctx.pdppError(
            res,
            503,
            "device_ingest_retryable",
            "Device ingest is temporarily unavailable; retry the same batch"
          );
          return;
        }
        if (err instanceof ctx.DeviceBatchConflictError) {
          ctx.pdppError(
            res,
            409,
            "device_batch_conflict",
            "Device ingest batch identity conflicts with an existing batch"
          );
          return;
        }
        const code = (err as { code?: unknown } | null)?.code;
        if (
          code === "connector_instance_busy" ||
          code === "connector_instance_storage_stalled" ||
          code === "device_ingest_retryable" ||
          code === "record_index_busy" ||
          code === "semantic_work_busy" ||
          code === "semantic_attempt_unavailable" ||
          code === "transformer_work_busy"
        ) {
          res.setHeader("Retry-After", "1");
          ctx.pdppError(
            res,
            503,
            "device_ingest_retryable",
            "Device ingest is temporarily unavailable; retry the same batch"
          );
          return;
        }
        if (code === "invalid_request") {
          // These messages are authored by the device preflight boundary and
          // contain no payload values. Unknown errors, including reservation
          // and manifest/storage failures, must use the fixed retry envelope.
          ctx.handleError(res, err);
          return;
        }
        res.setHeader("Retry-After", "1");
        ctx.pdppError(
          res,
          503,
          "device_ingest_retryable",
          "Device ingest is temporarily unavailable; retry the same batch"
        );
      }
    }
  );
}

/**
 * Record a refused batch for an authorized connection, so it retires any
 * earlier local coverage proof (see collection-revision-store.ts). The caller
 * awaits this before it answers the device, so the device cannot send a later
 * terminal commit that the server orders before this event. Throws
 * `CollectionRevisionUnavailableError` when the revision is not recorded; the
 * route's catch then answers 503 instead of the refusal.
 */
async function observeRefusedBatch(connectorInstanceId: string): Promise<void> {
  await recordCollectionRevisionEvent(connectorInstanceId, {
    at: new Date().toISOString(),
    event: "batch_rejected",
  });
}

/** `observeRefusedBatch` for the route's catch: false (and a server log line) when the revision is not recorded. */
async function recordedRefusal(connectorInstanceId: string): Promise<boolean> {
  try {
    await observeRefusedBatch(connectorInstanceId);
    return true;
  } catch (error) {
    console.warn(
      `[device-exporters] refused batch not recorded; answering 503 connector_instance_id=${connectorInstanceId} code=${String((error as { code?: unknown } | null)?.code ?? "unknown")}`
    );
    return false;
  }
}

async function processDeviceIngestBatch(
  ctx: MountRefDeviceExportersContext,
  res: RouteResponse,
  params: {
    deviceId: string;
    connectorId: string;
    sourceInstanceId: string;
    batchId: string;
    bodyHash: string;
    batchSeq: number;
    /** The connection that the route has checked for this device. */
    connectorInstance: ConnectorInstanceRow;
    records: NormalizedDeviceRecord[];
    sourceConnectorMatches: boolean;
  }
): Promise<void> {
  const {
    deviceId,
    connectorId,
    sourceInstanceId,
    batchId,
    bodyHash,
    batchSeq,
    connectorInstance,
    records: submitted,
    sourceConnectorMatches,
  } = params;
  const { connectorInstanceId } = connectorInstance;
  const identity = { batchSeq, bodyHash, connectorId, connectorInstanceId, sourceInstanceId };
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: this boundary keeps reservation, durable prefix, derived repair, and terminal response precedence visible.
  await withDeviceIngestBatchAttempt(deviceId, batchId, async () => {
    // Reservation bookkeeping (lookup, ensure/refresh the `processing` row) is
    // self-serialized on BATCH identity by `withDeviceIngestBatchAttempt`
    // above (an in-process, batch-scoped lock) and by the store's own
    // durable exclusion (`ensureProcessingBatch`'s INSERT-conflict on
    // `(device_id, batch_id)`, `completeProcessingBatch`'s `SELECT ... FOR
    // UPDATE` + `durable_prefix_count = record_count` CAS) — it never needs
    // the connector-instance-wide fence. No connector-instance fence is held
    // across this bookkeeping, so it can never make an unrelated
    // same-instance writer (e.g. a concurrent blob upload) queue behind it,
    // matching `ingestRecords`'s identical reasoning for the HTTP batch
    // path. See harden-connector-instance-write-fence-transaction-native.
    maybeDeviceIngestStoreFault("before-get-batch-outcome");
    const existing = await ctx.deviceExporterStore.getBatchOutcome(deviceId, batchId);
    if (existing) {
      if (!deviceBatchIdentityMatches(existing, identity)) {
        await observeRefusedBatch(connectorInstanceId);
        ctx.pdppError(
          res,
          409,
          "device_batch_conflict",
          "Device ingest batch identity conflicts with an existing batch"
        );
        return;
      }
      if (existing.status === "accepted") {
        res.status(existing.httpStatus ?? 201).json(existing.response ?? {});
        return;
      }
    }

    // New malformed candidates retain the historical 400, but an existing
    // device/batch reservation owns conflict precedence.
    if (!sourceConnectorMatches) {
      await observeRefusedBatch(connectorInstanceId);
      ctx.pdppError(
        res,
        400,
        "invalid_request",
        "connector_id does not match source_instance_id. If you updated the desktop app, update the local collector: npm i -g @pdpp/local-collector@latest",
        "connector_id"
      );
      return;
    }

    // Accepted replays returned above intentionally do not consult the current
    // manifest or semantic backend. Every new/processing attempt does.
    const attemptContext = await compileDeviceAttemptContext(ctx, connectorId, submitted);
    // One record without a usable identity must not hold back the others or the
    // batches behind it. Keep it as a receipt the person can see, and go on.
    const refused = new Map(
      [...submitted.entries()].filter(([, record]) => !hasRecordIdentity(record, attemptContext.streams))
    );
    const refusedPositions = [...refused.keys()];
    const usablePositions = [...submitted.keys()].filter((position) => !refused.has(position));
    const records = submitted.filter((_, position) => !refused.has(position));
    if (refused.size > 0) {
      await observeRefusedBatch(connectorInstanceId);
      for (const [inputIndex, record] of refused) {
        // biome-ignore lint/performance/noAwaitInLoops: receipts are written one at a time, like records.
        await ctx.insertOrReplayRecordRejection({
          connectorId,
          connectorInstanceId,
          inputIndex,
          ownerSubjectId: connectorInstance.ownerSubjectId,
          rawLine: JSON.stringify(record.incomplete ?? record),
          reasonCode: "invalid_record_identity",
          stream: record.stream,
        });
      }
    }
    const phaseFaultRequestIdentity = Object.freeze({ batchId, deviceId });

    maybeDeviceIngestStoreFault("before-ensure-processing-batch");
    let reservation = await ctx.deviceExporterStore.ensureProcessingBatch({
      batchId,
      batchSeq,
      bodyHash,
      connectorId,
      connectorInstanceId,
      createdAt: new Date().toISOString(),
      deviceId,
      manifestFingerprint: attemptContext.manifestFingerprint,
      recordCount: records.length,
      refusedPositions,
      semanticCapabilityIdentity: attemptContext.semanticCapabilityIdentity,
      sourceInstanceId,
    });
    if (reservation.status === "accepted") {
      res.status(reservation.httpStatus ?? 201).json(reservation.response ?? {});
      return;
    }
    await maybeDeviceIngestPhaseFault("after-reservation", phaseFaultRequestIdentity);
    // A retry can find a processing row from a prior manifest/backend. Replace
    // its frozen facts and repair every final key below under the rebuilt
    // attempt context. The prefix counts positions in `records`. When another
    // manifest accepts other records, the store restarts it at 0 and names the
    // records that were saved: saving an equal record again, or one its owner
    // deleted, changes nothing, and one that is gone (its owner cleared the
    // stream) is not written back.
    const savedBefore = reservation.durablePrefixCount ?? 0;
    if (
      reservation.recordCount !== records.length ||
      reservation.manifestFingerprint !== attemptContext.manifestFingerprint ||
      reservation.semanticCapabilityIdentity !== attemptContext.semanticCapabilityIdentity
    ) {
      maybeDeviceIngestStoreFault("before-refresh-processing-attempt-context");
      reservation = await ctx.deviceExporterStore.refreshProcessingAttemptContext({
        batchId,
        batchSeq,
        bodyHash,
        connectorId,
        connectorInstanceId,
        deviceId,
        manifestFingerprint: attemptContext.manifestFingerprint,
        recordCount: records.length,
        refusedPositions,
        semanticCapabilityIdentity: attemptContext.semanticCapabilityIdentity,
        sourceInstanceId,
        submittedCount: submitted.length,
      });
    }
    // Hoisted so the catch boundary below can report how far the durable
    // prefix had advanced when the attempt failed — the single fact that
    // distinguishes a batch stuck with work remaining from one stranded
    // with every record already durable.
    const start = reservation.durablePrefixCount ?? 0;
    const savedPositions = new Set(reservation.recordPositions?.saved);
    const savedInputIndexes = new Set(
      usablePositions.flatMap((position, inputIndex) => (savedPositions.has(position) ? [inputIndex] : []))
    );
    // After a restart any record may be one that an earlier attempt saved, so each is read again for its index entries.
    const readAgainBefore = start < savedBefore || savedInputIndexes.size > 0 ? records.length : start;
    try {
      const storageTarget = referenceLocalDeviceStorageTarget(ctx, connectorId, connectorInstanceId);
      const attemptDeadline = performance.now() + batchAttemptDeadlineMs();
      const durableVersionByInputIndex = new Map<number, { resetGeneration: string | undefined; version: number }>();
      let conflicts = 0;
      let nextIndex = start;
      while (nextIndex < records.length) {
        const firstIndex = nextIndex;
        assertBatchAttemptBefore(attemptDeadline);
        // Each call saves the next record, or the next group of plain records,
        // under its own fresh, short-lived connector-instance
        // fence — no batch-long `coordinatorOwnership` is threaded
        // through, unlike the old design. `requireConnectionAdmission: true`
        // re-checks the connector-instance row still exists inside EACH
        // locked transaction, closing the delete/write TOCTOU
        // for every record in the batch, not only the first (mirrors
        // `ingestRecords`'s per-record HTTP-path fix). This is what keeps an
        // UNRELATED same-instance writer (e.g. a concurrent blob upload) from
        // queuing behind the whole batch's duration — see
        // harden-connector-instance-write-fence-transaction-native.
        // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
        const ingestOutcomes = await ctx.ingestDeviceRecords(storageTarget, records.slice(firstIndex), {
          attemptContext,
          deferIndexes: true,
          deviceReservation: {
            batchId,
            batchSeq,
            bodyHash,
            connectorId,
            connectorInstanceId,
            deviceId,
            inputIndex: firstIndex,
            manifestFingerprint: attemptContext.manifestFingerprint,
            savedInputIndexes,
            sourceInstanceId,
          },
          requireConnectionAdmission: true,
        });
        nextIndex += ingestOutcomes.length;
        // Captured for the final-plan's derived-index publish below: that
        // step needs to know the version EACH final key's content was
        // durably committed at, to gate lexical/semantic publication on it
        // still being current (see maintainRecordIndexesWithinPermit's
        // header). A no-op/unchanged write has no new version to capture —
        // the prior durable version for that key (if this input collapses
        // into a repeat within the same batch) or the reservation's replay
        // path already covers that case via prepareDeviceFinalRecords.
        for (const [offset, outcome] of ingestOutcomes.entries()) {
          if (outcome.conflict === true) {
            conflicts += 1;
          }
          if (typeof outcome.version === "number") {
            durableVersionByInputIndex.set(firstIndex + offset, {
              resetGeneration: outcome.resetGeneration,
              version: outcome.version,
            });
          }
        }
        await maybeDeviceIngestPhaseFault("after-durable-record", phaseFaultRequestIdentity, nextIndex - 1);
        assertBatchAttemptBefore(attemptDeadline);
      }
      await maybeDeviceIngestPhaseFault("after-durable-phase", phaseFaultRequestIdentity);

      // From here on every record is durable, so all that remains is derived
      // repair/publish plus the reservation's status transition.
      //
      // The deadline still bounds THIS phase on an attempt that arrived with
      // durable work to do (`start < records.length`): abandoning it is safe
      // and cheap, because the prefix cursor it just advanced means the retry
      // resumes strictly closer to done.
      //
      // It must NOT bound a RESUMED attempt that arrived already fully
      // durable (`start === records.length`). Such an attempt has nothing
      // left to abandon — it re-runs the same final-plan repair and embedding
      // publish every time — so aborting it strands the reservation
      // `processing` with a FULL durable prefix in exactly the state it
      // started in. Nothing reaps such a row, so the collector retried the
      // identical batch, blew the identical deadline, and 503'd again,
      // forever: a self-sustaining livelock that wedged ~45% of live batches
      // (one row reached 1058 attempts over ~8 hours). Letting the resumed
      // attempt run to `completeProcessingBatch` is what makes an
      // already-durable reservation self-heal, including rows wedged by an
      // earlier build. See `runFullPrefixDeadlineOracle`.
      const resumedFullyDurable = start >= records.length;
      const settleDeadline = resumedFullyDurable ? Number.POSITIVE_INFINITY : attemptDeadline;

      const finalPlan = finalDeviceRecordPlan(records, connectorInstanceId);
      assertBatchAttemptBefore(settleDeadline);
      // No `coordinatorOwnership` passthrough here either: `prepareDeviceFinalRecords`
      // acquires its own fresh fence ONLY when it actually has repair work to
      // do (a retry whose durable prefix already covered some final keys) —
      // see its own short-circuit for the common first-attempt case.
      const preparedFinalPlan = await ctx.prepareDeviceFinalRecords(
        storageTarget,
        finalPlan,
        attemptContext,
        readAgainBefore
      );
      assertBatchAttemptBefore(settleDeadline);
      // A repaired (retry-repaired) entry already carries its own fresh
      // `version` from `prepareDeviceFinalRecords`'s reread. A fresh
      // (non-repaired) entry's version comes from THIS attempt's own durable
      // loop above, keyed by its final `inputIndex` (finalDeviceRecordPlan
      // collapses duplicate keys to the last input index that wrote them).
      const authoritativeFinalPlan = preparedFinalPlan.map((entry) => ({
        ...entry,
        ...(typeof entry.version === "number" ? {} : durableVersionByInputIndex.get(entry.inputIndex)),
      }));
      // Derived indexing is acknowledged independently of durable acceptance,
      // matching ordinary HTTP ingest. The write-time dirty scope is the
      // crash-safe backstop if this process dies before the shared ordered
      // lane runs, or if index capacity is unavailable. This does NOT run
      // inside any connector-instance FENCE: `maintainRecordIndexes` uses its
      // own unrelated admission semaphore (`withIndexWork`), never the write
      // coordinator, so slow embedding cannot make an unrelated same-instance
      // writer queue behind it. It runs on the shared per-instance ordered
      // index LANE (`enqueueBatchIndexMaintenance`) every other writer uses
      // for throughput/scheduling. Correctness against a same-instance direct
      // writer racing this batch's publish comes from the single
      // `records.version` CAS in `maintainRecordIndexes`, not queue ordering.
      // Deliberately NO deadline check between the last publish and
      // `completeProcessingBatch`: once the publish loop is done the only
      // remaining step is the status transition, and throwing there would
      // strand a fully-durable reservation for no benefit.
      const response = {
        accepted_record_count: records.length,
        batch_id: batchId,
        body_hash: bodyHash,
        // Records an append-only stream kept as they were although this batch sent different data. A batch that
        // resumed after a stop counts only the records this attempt handled.
        ...(conflicts > 0 ? { conflicting_record_count: conflicts } : {}),
        connector_instance_id: connectorInstanceId,
        device_id: deviceId,
        object: "device_ingest_batch_result",
        rejected_record_count: submitted.length - records.length,
        source_instance_id: sourceInstanceId,
        status: "accepted",
      };
      // The accepted transition takes the batch's `batch_accepted` collection
      // revision in its own transaction, as each record write above took its
      // `batch_record` revision. It commits before the acknowledgement, and
      // the device sends its terminal commit only after this response, so the
      // commit always gets the later revision.
      maybeDeviceIngestStoreFault("before-complete-processing-batch");
      await ctx.deviceExporterStore.completeProcessingBatch({
        acceptedAt: new Date().toISOString(),
        batchId,
        batchSeq,
        bodyHash,
        connectorId,
        connectorInstanceId,
        deviceId,
        getCurrentSemanticCapabilityIdentity: () => ctx.getSemanticCapabilityIdentity(),
        httpStatus: 201,
        manifestFingerprint: attemptContext.manifestFingerprint,
        response,
        semanticCapabilityIdentity: attemptContext.semanticCapabilityIdentity,
        sourceInstanceId,
      });
      await maybeDeviceIngestPhaseFault("after-accepted-commit", phaseFaultRequestIdentity);
      // Start noncritical derived work only after the accepted transition has
      // committed. Its local-transformer child may fail-stop this process; it
      // must therefore never race ahead of the durable acknowledgement that
      // makes the collector's retry/replay contract safe.
      ctx
        .enqueueBatchIndexMaintenance(connectorInstanceId, authoritativeFinalPlan.length, async () => {
          const entries = authoritativeFinalPlan.flatMap(({ record, inputIndex, resetGeneration, version }) => {
            const { stream } = record as { stream?: unknown };
            if (attemptContext.retiredCoverageDiagnostic && stream === "coverage_diagnostics") {
              // The current signed manifest no longer declares this stream.
              // The dirty-scope reconciler removes any old index entries.
              return [];
            }
            // Without a version (the key was never actually written this attempt
            // and has no repair reread either) there is nothing to gate a publish
            // against, so there is nothing safe to publish. Left dirty for the
            // reconcile sweep.
            return typeof version === "number" ? [{ inputIndex, record, resetGeneration, version }] : [];
          });
          await ctx.maintainBatchRecordIndexes(storageTarget, entries, {
            attemptContext,
            concurrency: finalIndexPlanConcurrency(),
          });
        })
        .catch((err) => {
          const code =
            err &&
            typeof err === "object" &&
            "code" in err &&
            typeof err.code === "string" &&
            SAFE_ERROR_CODE.test(err.code)
              ? err.code
              : "index_maintenance_failed";
          console.warn(
            `[device-ingest] deferred index maintenance failed for ${connectorInstanceId}/${batchId}; ` +
              `the dirty scope remains for reconcile (code=${code})`
          );
        });
      res.status(201).json(response);
    } catch (err) {
      // Server-log-only diagnosability, mirroring the ingest-rejection
      // contract proven by rs-ingest-systemic-failure-server-log.test.ts.
      // The collector's 503 envelope is a fixed, bounded template by design
      // (see the redaction rationale below), which previously left the real
      // cause of a stuck device batch visible NOWHERE: no client detail, no
      // server line. That silence is how a livelock wedging ~45% of live
      // batches ran for hours with 219 ingest POSTs in 12 minutes and not a
      // single error/warn line to point at it. Identifiers only — never
      // record content.
      const cause = err as { code?: unknown; message?: unknown } | null;
      console.error(
        `[device-ingest] batch attempt failed device_id=${deviceId} batch_id=${batchId} ` +
          `connector_instance_id=${connectorInstanceId} batch_seq=${batchSeq} record_count=${records.length} ` +
          `durable_prefix_start=${start} code=${String(cause?.code ?? "unknown")}: ${String(cause?.message ?? "unknown")}`
      );
      // Once a processing reservation exists, no storage/index/model/SQL
      // diagnostic is safe to expose to a collector. The reservation remains
      // sticky and the fixed retry envelope lets the next attempt resume it.
      // Deliberately NO `cause`: the real error is already on the server log
      // above, and attaching it here would risk it reaching the collector.
      throw safeDeviceIngestAttemptError();
    }
  });
}

/**
 * The owner's confirmed settings: what a run on the server gets as START.connector_options, and the streams the source
 * leaves out, which no run asks for. Settings that cannot be read
 * do not fail the state read: a collector also asks here before it sends what waits in its queue. It starts no scan then.
 */
async function ownerOptionsForCollector(
  connectorInstanceId: string
): Promise<
  { connector_options: Record<string, unknown> | null; left_out_streams: string[] } | { connector_options_blocked: string }
> {
  try {
    const { connectorOptions, leftOut } = await resolveRunSettings({ connectorInstanceId });
    return { connector_options: connectorOptions, left_out_streams: [...leftOut].sort() };
  } catch (error) {
    if (error instanceof RunConfigBlockedError) {
      return { connector_options_blocked: error.reason };
    }
    throw error;
  }
}

// GET /_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/state
export function mountRefDeviceExporterSourceInstanceStateGet(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.get(
    "/_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/state",
    { contract: "refGetDeviceExporterSourceInstanceState" },
    ctx.requireDeviceExporterCredential,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const deviceId = decodeURIComponent(req.params.deviceId as string);
        if (deviceId !== req.deviceExporter?.deviceId) {
          ctx.pdppError(res, 403, "permission_error", "Device credential is not valid for this device");
          return;
        }
        const sourceInstanceId = decodeURIComponent(req.params.sourceInstanceId as string);
        const authorized = await resolveAuthorizedDeviceSource(ctx, req, res, deviceId, sourceInstanceId, {
          notFoundStatus: 404,
        });
        if (!authorized) {
          return;
        }
        const { sourceInstance, connectorInstance } = authorized;
        const storageTarget = referenceLocalDeviceStorageTarget(
          ctx,
          sourceInstance.connectorId,
          connectorInstance.connectorInstanceId
        );
        const projection = await ctx.getSyncState(storageTarget, { grantId: null, withVersion: true });
        res.json({
          connector_instance_id: connectorInstance.connectorInstanceId,
          ...(await ownerOptionsForCollector(connectorInstance.connectorInstanceId)),
          device_id: deviceId,
          object: "device_source_instance_state",
          // Read before each scan: a collector sends conditions and state changes only to a server that lists them.
          protocol_capabilities: [CONDITIONAL_RECORDS_CAPABILITY, STATE_CHANGES_CAPABILITY],
          source_instance_id: sourceInstanceId,
          state: projection.state ?? {},
          state_version: projection.state_version,
          updated_at: projection.updated_at ?? null,
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

function isPartNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** The part of a state change in a request body, or null when the body is not one. */
function parseStateChangesPart(body: Record<string, unknown>): StateChangesPart | null {
  const changes = optionalObject(body.changes);
  if (!changes || body.state !== undefined) {
    return null;
  }
  const { base_version, id, operations, part, parts } = changes;
  const named = typeof id === "string" && id.length > 0 && typeof base_version === "string";
  const counted = isPartNumber(part) && isPartNumber(parts) && part <= parts;
  return named && counted && Array.isArray(operations)
    ? ({ base_version, id, operations, part, parts } as StateChangesPart)
    : null;
}

async function putDeviceStateChanges(
  ctx: MountRefDeviceExportersContext,
  res: RouteResponse,
  input: {
    body: Record<string, unknown>;
    connectorInstance: ConnectorInstanceRow;
    deviceId: string;
    sourceInstance: SourceInstanceRow;
    sourceInstanceId: string;
  }
): Promise<void> {
  const { connectorInstance, deviceId, sourceInstance, sourceInstanceId } = input;
  const change = parseStateChangesPart(input.body);
  if (!change) {
    ctx.pdppError(
      res,
      400,
      "invalid_request",
      "changes must hold id, base_version, part, parts and operations, without state",
      "changes"
    );
    return;
  }
  try {
    // A part that could never apply is not stored.
    assertStateOperations(change.operations);
    const storageTarget = referenceLocalDeviceStorageTarget(
      ctx,
      sourceInstance.connectorId,
      connectorInstance.connectorInstanceId
    );
    const answer = await ctx.putSyncStateChanges(storageTarget, connectorInstance, change);
    res.json({
      connector_instance_id: connectorInstance.connectorInstanceId,
      device_id: deviceId,
      object: "device_source_instance_state",
      source_instance_id: sourceInstanceId,
      ...answer,
    });
  } catch (error) {
    if (error instanceof StateChangedError) {
      ctx.pdppError(res, 409, error.code, error.message, "base_version");
      return;
    }
    if (error instanceof StateOperationError) {
      ctx.pdppError(res, 400, "invalid_request", error.message, "operations");
      return;
    }
    throw error;
  }
}

// PUT /_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/state
export function mountRefDeviceExporterSourceInstanceStatePut(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.put(
    "/_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/state",
    { bodyLimit: HOSTED_INGEST_MAX_REQUEST_BYTES, contract: "refPutDeviceExporterSourceInstanceState" },
    ctx.requireDeviceExporterCredential,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const deviceId = decodeURIComponent(req.params.deviceId as string);
        if (deviceId !== req.deviceExporter?.deviceId) {
          ctx.pdppError(res, 403, "permission_error", "Device credential is not valid for this device");
          return;
        }
        const sourceInstanceId = decodeURIComponent(req.params.sourceInstanceId as string);
        const authorized = await resolveAuthorizedDeviceSource(ctx, req, res, deviceId, sourceInstanceId, {
          notFoundStatus: 404,
        });
        if (!authorized) {
          return;
        }
        const { sourceInstance, connectorInstance } = authorized;
        const body = req.body as Record<string, unknown> | null;
        if (body?.changes !== undefined) {
          await putDeviceStateChanges(ctx, res, { body, deviceId, ...authorized, sourceInstanceId });
          return;
        }
        const stateMap = optionalObject(body?.state);
        if (!stateMap) {
          ctx.pdppError(res, 400, "invalid_request", "state body must be an object map of streams to cursors", "state");
          return;
        }
        const storageTarget = referenceLocalDeviceStorageTarget(
          ctx,
          sourceInstance.connectorId,
          connectorInstance.connectorInstanceId
        );
        const projection = await ctx.putSyncState(storageTarget, stateMap, { grantId: null });
        res.json({
          connector_instance_id: connectorInstance.connectorInstanceId,
          device_id: deviceId,
          object: "device_source_instance_state",
          source_instance_id: sourceInstanceId,
          state: projection.state ?? {},
          updated_at: projection.updated_at ?? null,
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
  mountRefDeviceExporterTerminalCollection(app, ctx);
  mountRefDeviceExporterTerminalRunCommit(app, ctx);
  mountRefDeviceExporterRunStart(app, ctx);
}

// POST /_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/terminal-collection
// A collector reports this only after successful DONE, full batch drain, and
// coverage-checkpoint acknowledgement. It is intentionally not synthesized
// from accepted batches or heartbeats: neither proves which streams ran.
export function mountRefDeviceExporterTerminalCollection(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.post(
    "/_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/terminal-collection",
    ctx.requireDeviceExporterCredential,
    async (req: RouteRequest, res: RouteResponse) =>
      await handleLocalDeviceTerminalCollection({
        ctx,
        req,
        res,
        resolveAuthorizedSource: async (deviceId, sourceInstanceId) =>
          await resolveAuthorizedDeviceSource(ctx, req, res, deviceId, sourceInstanceId, { notFoundStatus: 404 }),
        sameConnectorType: (left, right) => sameConnectorType(ctx, left, right),
      })
  );
}

// POST /_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/terminal-run-commits
export function mountRefDeviceExporterTerminalRunCommit(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.post(
    "/_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/terminal-run-commits",
    { bodyLimit: HOSTED_INGEST_MAX_REQUEST_BYTES, contract: "refCommitDeviceExporterTerminalRun" },
    ctx.requireDeviceExporterCredential,
    async (req: RouteRequest, res: RouteResponse) =>
      await handleLocalDeviceTerminalRunCommit({
        ctx: {
          ...ctx,
          commitTerminalRun: ctx.commitTerminalRun ?? commitTerminalRun,
          findTerminalRunReceipt,
        },
        req,
        res,
        resolveAuthorizedSource: async (deviceId, sourceInstanceId) =>
          await resolveAuthorizedDeviceSource(ctx, req, res, deviceId, sourceInstanceId, { notFoundStatus: 404 }),
      })
  );
}

// POST /_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/run-starts
export function mountRefDeviceExporterRunStart(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.post(
    "/_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/run-starts",
    ctx.requireDeviceExporterCredential,
    async (req: RouteRequest, res: RouteResponse) =>
      await handleLocalDeviceRunStart({
        ctx: { ...ctx, issueRunSequence: issueCollectionRunSequence },
        req,
        res,
        resolveAuthorizedSource: async (deviceId, sourceInstanceId) =>
          await resolveAuthorizedDeviceSource(ctx, req, res, deviceId, sourceInstanceId, { notFoundStatus: 404 }),
      })
  );
}

// Shared body-parsing helpers for the two local-collector-gap routes.
// Extracted to reduce cognitive complexity of each handler.

interface GapBodyBase {
  connectorId: string;
  detailLocator: Record<string, unknown>;
  reason: string;
  source: { kind: string; device_id: string; source_instance_id: string };
  streamBoundary: string | null;
  streamName: string | null;
  syntheticStream: string;
}

function parseGapBodyBase(
  ctx: MountRefDeviceExportersContext,
  res: RouteResponse,
  body: Record<string, unknown>,
  sourceInstance: SourceInstanceRow,
  sourceInstanceId: string,
  deviceId: string
): GapBodyBase | null {
  const bodySourceInstanceId = requireNonEmptyString(body.source_instance_id, "source_instance_id");
  if (bodySourceInstanceId !== sourceInstanceId) {
    ctx.pdppError(
      res,
      400,
      "invalid_request",
      "body source_instance_id must match path sourceInstanceId",
      "source_instance_id"
    );
    return null;
  }
  const connectorId = requireNonEmptyString(body.connector_id, "connector_id");
  if (!sameConnectorType(ctx, sourceInstance.connectorId, connectorId)) {
    ctx.pdppError(
      res,
      400,
      "invalid_request",
      "connector_id does not match source_instance_id. If you updated the desktop app, update the local collector: npm i -g @pdpp/local-collector@latest",
      "connector_id"
    );
    return null;
  }
  const reason = requireNonEmptyString(body.reason, "reason");
  if (reason !== "policy_budget" && reason !== "connector_child_failure") {
    ctx.pdppError(
      res,
      400,
      "invalid_request",
      "reason must be one of: policy_budget, connector_child_failure",
      "reason"
    );
    return null;
  }
  const streamName =
    typeof body.stream === "string" && (body.stream as string).trim() ? (body.stream as string).trim() : null;
  const streamBoundary =
    typeof body.stream_boundary === "string" && (body.stream_boundary as string).trim()
      ? (body.stream_boundary as string).trim()
      : null;
  const syntheticStream = streamName ? `local-collector/${reason}/${streamName}` : `local-collector/${reason}`;
  const detailLocator: Record<string, unknown> = {
    kind: "local_collector_gap",
    reason,
    ...(streamName ? { stream: streamName } : {}),
    ...(streamBoundary ? { stream_boundary: streamBoundary } : {}),
  };
  const source = { device_id: deviceId, kind: "local_device", source_instance_id: sourceInstanceId };
  return { connectorId, detailLocator, reason, source, streamBoundary, streamName, syntheticStream };
}

function validateGapReportFields(
  ctx: MountRefDeviceExportersContext,
  res: RouteResponse,
  body: Record<string, unknown>
): { firstSeenAt: string; details: string | null } | null {
  const firstSeenAt = requireNonEmptyString(body.first_seen_at, "first_seen_at");
  if (Number.isNaN(Date.parse(firstSeenAt))) {
    ctx.pdppError(res, 400, "invalid_request", "first_seen_at must be an ISO timestamp", "first_seen_at");
    return null;
  }
  if (typeof body.retryable !== "boolean") {
    ctx.pdppError(res, 400, "invalid_request", "retryable must be a boolean", "retryable");
    return null;
  }
  if (!Number.isFinite(body.next_attempt_backoff_ms) || (body.next_attempt_backoff_ms as number) < 0) {
    ctx.pdppError(
      res,
      400,
      "invalid_request",
      "next_attempt_backoff_ms must be a non-negative number",
      "next_attempt_backoff_ms"
    );
    return null;
  }
  const details = ctx.sanitizeLocalCollectorGapDetails(body.details);
  return { details, firstSeenAt };
}

async function reportLocalCollectorGap(
  ctx: MountRefDeviceExportersContext,
  res: RouteResponse,
  base: GapBodyBase,
  fields: { firstSeenAt: string; details: string | null },
  body: Record<string, unknown>,
  deviceId: string,
  sourceInstanceId: string,
  connectorInstanceId: string
): Promise<void> {
  const { connectorId, reason, syntheticStream, detailLocator, source } = base;
  const { firstSeenAt, details } = fields;
  const firstSeenRunId =
    typeof body.first_seen_run_id === "string" && (body.first_seen_run_id as string).trim()
      ? (body.first_seen_run_id as string).trim()
      : null;
  const lastRunId =
    typeof body.last_run_id === "string" && (body.last_run_id as string).trim()
      ? (body.last_run_id as string).trim()
      : firstSeenRunId;
  const lastError = {
    first_seen_at: firstSeenAt,
    next_attempt_backoff_ms: body.next_attempt_backoff_ms,
    ...(details ? { details } : {}),
  };
  const store = ctx.getDefaultConnectorDetailGapStore();
  // A delivered failure report is an observed attempt: it retires any earlier
  // coverage proof for this connection. The gap and its revision commit in one
  // transaction; if the revision cannot be recorded, no gap is stored.
  const gap = await store.upsertPendingGap(
    {
      connectorId,
      connectorInstanceId,
      detailLocator,
      lastError,
      reason,
      // The route requires a boolean (validateGapReportFields); an explicit false is
      // kept in storage, never converted to a recoverable legacy NULL.
      ...(typeof body.retryable === "boolean" ? { retryable: body.retryable } : {}),
      source,
      stream: syntheticStream,
      ...(firstSeenRunId ? { discoveredRunId: firstSeenRunId } : {}),
      ...(lastRunId ? { lastRunId } : {}),
    },
    { collectionRevision: { at: new Date().toISOString(), event: "failure_report", runId: lastRunId } }
  );
  res.status(201).json({
    attempt_count: gap.attempt_count,
    connector_id: connectorId,
    connector_instance_id: connectorInstanceId,
    device_id: deviceId,
    first_seen_at: firstSeenAt,
    first_seen_run_id: firstSeenRunId,
    gap_id: gap.gap_id,
    last_run_id: gap.last_run_id ?? lastRunId,
    object: "device_local_collector_gap",
    reason,
    retryable: body.retryable,
    source_instance_id: sourceInstanceId,
    status: gap.status,
    stream: syntheticStream,
    updated_at: zoneStoredUtcTimestamp(gap.updated_at),
  });
}

async function recoverLocalCollectorGap(
  ctx: MountRefDeviceExportersContext,
  res: RouteResponse,
  base: GapBodyBase,
  recoveredRunId: string | null,
  deviceId: string,
  sourceInstanceId: string,
  connectorInstanceId: string
): Promise<void> {
  const { connectorId, reason, syntheticStream, detailLocator, source } = base;
  const store = ctx.getDefaultConnectorDetailGapStore();
  const gap = await store.upsertPendingGap({
    connectorId,
    connectorInstanceId,
    detailLocator,
    lastError: { recovered_at: new Date().toISOString(), recovered_by: "local_collector" },
    reason,
    source,
    stream: syntheticStream,
    ...(recoveredRunId ? { discoveredRunId: recoveredRunId, lastRunId: recoveredRunId } : {}),
  });
  const recovered = await store.markGapStatus(gap.gap_id, "recovered", {
    ...(recoveredRunId ? { runId: recoveredRunId } : {}),
  });
  res.status(200).json({
    attempt_count: recovered.attempt_count,
    connector_id: connectorId,
    connector_instance_id: connectorInstanceId,
    device_id: deviceId,
    first_seen_at: null,
    first_seen_run_id: recovered.discovered_run_id ?? null,
    gap_id: recovered.gap_id,
    last_run_id: recovered.last_run_id ?? recoveredRunId,
    object: "device_local_collector_gap",
    reason,
    retryable: false,
    source_instance_id: sourceInstanceId,
    status: recovered.status,
    stream: syntheticStream,
    updated_at: zoneStoredUtcTimestamp(recovered.updated_at),
  });
}

// POST /_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/local-collector-gaps
export function mountRefDeviceExporterLocalCollectorGaps(app: AppLike, ctx: MountRefDeviceExportersContext): void {
  app.post(
    "/_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/local-collector-gaps",
    ctx.requireDeviceExporterCredential,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const deviceId = decodeURIComponent(req.params.deviceId as string);
        if (deviceId !== req.deviceExporter?.deviceId) {
          ctx.pdppError(res, 403, "permission_error", "Device credential is not valid for this device");
          return;
        }
        const sourceInstanceId = decodeURIComponent(req.params.sourceInstanceId as string);
        const authorized = await resolveAuthorizedDeviceSource(ctx, req, res, deviceId, sourceInstanceId, {
          notFoundStatus: 404,
        });
        if (!authorized) {
          return;
        }
        const { sourceInstance, connectorInstance } = authorized;

        const body = (req.body as Record<string, unknown>) || {};
        const base = parseGapBodyBase(ctx, res, body, sourceInstance, sourceInstanceId, deviceId);
        if (!base) {
          return;
        }
        const fields = validateGapReportFields(ctx, res, body);
        if (!fields) {
          return;
        }

        await reportLocalCollectorGap(
          ctx,
          res,
          base,
          fields,
          body,
          deviceId,
          sourceInstanceId,
          connectorInstance.connectorInstanceId
        );
      } catch (err) {
        if (err && (err as { code?: string }).code === "invalid_request") {
          ctx.pdppError(res, 400, "invalid_request", (err as Error).message, (err as { param?: string }).param || null);
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );
}

// POST /_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/local-collector-gaps/recovered
export function mountRefDeviceExporterLocalCollectorGapsRecovered(
  app: AppLike,
  ctx: MountRefDeviceExportersContext
): void {
  app.post(
    "/_ref/device-exporters/:deviceId/source-instances/:sourceInstanceId/local-collector-gaps/recovered",
    ctx.requireDeviceExporterCredential,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const deviceId = decodeURIComponent(req.params.deviceId as string);
        if (deviceId !== req.deviceExporter?.deviceId) {
          ctx.pdppError(res, 403, "permission_error", "Device credential is not valid for this device");
          return;
        }
        const sourceInstanceId = decodeURIComponent(req.params.sourceInstanceId as string);
        const authorized = await resolveAuthorizedDeviceSource(ctx, req, res, deviceId, sourceInstanceId, {
          notFoundStatus: 404,
        });
        if (!authorized) {
          return;
        }
        const { sourceInstance, connectorInstance } = authorized;

        const body = (req.body as Record<string, unknown>) || {};
        const base = parseGapBodyBase(ctx, res, body, sourceInstance, sourceInstanceId, deviceId);
        if (!base) {
          return;
        }

        const recoveredRunId =
          typeof body.recovered_run_id === "string" && (body.recovered_run_id as string).trim()
            ? (body.recovered_run_id as string).trim()
            : null;
        await recoverLocalCollectorGap(
          ctx,
          res,
          base,
          recoveredRunId,
          deviceId,
          sourceInstanceId,
          connectorInstance.connectorInstanceId
        );
      } catch (err) {
        if (err && (err as { code?: string }).code === "invalid_request") {
          ctx.pdppError(res, 400, "invalid_request", (err as Error).message, (err as { param?: string }).param || null);
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );
}
