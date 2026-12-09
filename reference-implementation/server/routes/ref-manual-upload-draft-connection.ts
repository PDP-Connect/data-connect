// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Reference-only owner-session manual/upload DRAFT-connection creation.
//
// File-import connectors declare setup.modality="manual_or_upload" and an
// import_dir_env_var in their manifest. The owner uploads one exported artifact;
// this route stores it under a connection-scoped import directory and creates
// an invisible draft connection. The run orchestrator later injects that
// directory as the connector-declared env var. First successful ingest flips
// the draft to active through the existing ingest lifecycle.

import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { closeSync, createWriteStream, openSync } from "node:fs";
import { link, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import {
  type ManualUploadValidationResult,
  validateManualUploadArtifactByKind,
  validateManualUploadArtifactFromFileByKind,
} from "../polyfill-connectors-runtime.ts";
import { getCurrentBootEpoch } from "../../lib/spine.ts";
import {
  type ConnectorManifestLike,
  displayNameForConnector,
  manualUploadSetupFromManifest,
} from "../connection-setup-plan.ts";
import { cleanUnclaimedManualImportSets } from "../manual-import-set-deletion.ts";
import {
  type PersonScope,
  personScopeForConnectionOwner,
  personScopeFromCheckedSubject,
  type SystemScope,
} from "../person-scope.ts";
import { MAX_MANUAL_IMPORT_FILES, manualUploadMaxBytes, manualUploadSingleFileMessage } from "../manual-upload-limits.ts";
import type { MiddlewareHandler, PdppErrorFn, RouteArg } from "./_route-contract.ts";

import {
  claimManualImportSet,
  findManualImportSet,
  MANUAL_IMPORT_SET_TTL_MS,
  manualImportSetDirectory,
  manualImportSetHash,
  markManualImportSetCleaned,
  markManualImportSetReady,
  markReleasedImportSetCleaned,
  releaseAllRetryableImportSets,
  releaseManualImportSet,
  releaseRetryableImportSets,
} from "../stores/manual-import-set-store.ts";
import type {
  PostgresManualUploadArtifactStore,
  SqliteManualUploadArtifactStore,
} from "../stores/manual-upload-artifact-store.ts";

const PATH_SEP_RE = /[\\/]/;
const UNSAFE_FILENAME_CHARS_RE = /[^\w .-]/g;
const CONNECTION_ID_RE = /^cin_[A-Za-z0-9_-]+$/;
const ARTIFACT_ID_RE = /^mua_[A-Za-z0-9_-]+$/;
const MANUAL_UPLOAD_STREAM_CONTENT_TYPE = "application/vnd.pdpp.manual-upload";

interface RouteRequest {
  readonly body?: unknown;
  is?: (type: string) => string | false;
  ownerSession?: { readonly sub?: string | null } | null;
  readonly params: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, unknown>>;
}

interface RouteResponse {
  getHeader: (name: string) => string | number | string[] | undefined;
  json: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => RouteResponse;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

interface TraceContext {
  readonly request_id: string;
  readonly scenario_id: string;
  readonly trace_id: string;
}

interface ConnectorInstance {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly displayName?: string | null;
  readonly ownerSubjectId?: string | null;
  readonly sourceBinding?: Record<string, unknown> | null;
  readonly sourceBindingKey?: string | null;
  readonly sourceKind?: string | null;
  readonly status: string;
}

interface ConnectorInstanceStore {
  get: (connectorInstanceId: string) => Promise<ConnectorInstance | null> | ConnectorInstance | null;
  upsert: (record: {
    ownerSubjectId: string;
    connectorId: string;
    displayName: string;
    status: string;
    sourceKind: string;
    sourceBindingKey: string;
    sourceBinding: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
  }) => Promise<ConnectorInstance> | ConnectorInstance;
}

export interface ManualUploadDraftSourceBinding {
  readonly acquisition_method: "owner_artifact";
  readonly import_dir: string;
  readonly import_dir_env_var: string;
  readonly import_validation?: unknown;
  readonly kind: "manual_upload_draft";
  readonly staged_upload?: boolean;
  readonly uploaded_file_name?: string;
}

// import_dir/import_dir_env_var are read on every run (connection-scoped-run-env.ts,
// buildControllerManualUploadRunEnvResolver), not just at setup — they must
// survive promotion.
export interface ManualUploadDurableSourceBinding {
  readonly acquisition_method: "owner_artifact";
  readonly import_dir: string;
  readonly import_dir_env_var: string;
  readonly import_validation?: unknown;
  readonly kind: "manual_upload";
  readonly promoted_at: string;
  readonly promoted_from: "manual_upload_draft";
  readonly uploaded_file_name?: string;
}

// Pure — no I/O. `staged_upload` does not carry over: it meant "no file
// staged yet," no longer true once records have ingested.
export function promoteManualUploadDraftBinding(
  draftBinding: ManualUploadDraftSourceBinding,
  now: string
): ManualUploadDurableSourceBinding {
  return {
    acquisition_method: draftBinding.acquisition_method,
    import_dir: draftBinding.import_dir,
    import_dir_env_var: draftBinding.import_dir_env_var,
    kind: "manual_upload",
    promoted_at: now,
    promoted_from: "manual_upload_draft",
    ...(draftBinding.import_validation === undefined ? {} : { import_validation: draftBinding.import_validation }),
    ...(draftBinding.uploaded_file_name === undefined ? {} : { uploaded_file_name: draftBinding.uploaded_file_name }),
  };
}

interface AcquisitionBatch {
  readonly acceptedCount?: number | null;
  readonly artifactSha256?: string | null;
  readonly batchId: string;
  readonly connectorInstanceId: string;
  readonly duplicateCount?: number | null;
  readonly eventTimeEnd?: string | null;
  readonly eventTimeStart?: string | null;
  readonly failedCount?: number | null;
  readonly mediaCoverage?: unknown;
  readonly parsedCount?: number | null;
  readonly skippedCount?: number | null;
  readonly sourceFormat?: string | null;
  readonly status: string;
  readonly uploadedFileName?: string | null;
  readonly warnings?: readonly string[] | null;
}

interface AcquisitionBatchStore {
  get: (scope: PersonScope, id: string) => Promise<AcquisitionBatch | null> | AcquisitionBatch | null;
  insertOwnerArtifactBatch: (scope: PersonScope, record: {
    acquisitionMethod: "owner_artifact";
    artifactSha256: string | null;
    batchId?: string;
    connectorId: string;
    connectorInstanceId: string;
    eventTimeEnd?: string | null;
    eventTimeStart?: string | null;
    mediaCoverage?: unknown;
    ownerSubjectId?: string;
    parsedCount?: number | null;
    parserVersion?: string | null;
    receipt?: unknown;
    sourceFormat?: string | null;
    status?: string;
    uploadedFileName?: string | null;
    warnings?: readonly string[];
  }) => Promise<AcquisitionBatch> | AcquisitionBatch;
}

interface ManualUploadArtifact {
  readonly acquisitionBatchId?: string | null;
  readonly artifactId: string;
  readonly artifactSha256?: string | null;
  readonly connectorId: string;
  readonly connectorInstanceId?: string | null;
  readonly createdAt?: string | null;
  readonly error?: unknown;
  readonly fileName: string;
  readonly fileSizeBytes?: number | null;
  readonly finalPath?: string | null;
  readonly ownerEpoch?: string | null;
  readonly ownerSubjectId: string;
  readonly stagingPath: string;
  readonly status: "uploaded" | "validating" | "staged" | "duplicate" | "failed";
  readonly updatedAt?: string | null;
  readonly validation?: ManualUploadValidationResult | null;
}

interface ManualUploadArtifactStore {
  claimExpiredStaging: (
    system: SystemScope,
    artifactId: string,
    cutoff: string,
    now: string
  ) => Promise<boolean> | boolean;
  deleteInFlight: (scope: PersonScope, artifactId: string) => Promise<void> | void;
  claimStagedForSet: (scope: PersonScope, id: string, ownerEpoch: string | null) => Promise<boolean> | boolean;
  claimForSweep: (
    system: SystemScope,
    artifactId: string,
    currentEpoch: string | null,
    nowIso: string
  ) => Promise<boolean> | boolean;
  get: (scope: PersonScope, artifactId: string) => Promise<ManualUploadArtifact | null> | ManualUploadArtifact | null;
  getForSweep: (system: SystemScope, artifactId: string) => Promise<ManualUploadArtifact | null> | ManualUploadArtifact | null;
  insert: (scope: PersonScope, record: {
    artifactId: string;
    connectorId: string;
    connectorInstanceId?: string | null;
    fileName: string;
    ownerEpoch?: string | null;
    ownerSubjectId?: string;
    stagingPath: string;
    status?: "uploaded" | "validating" | "staged" | "duplicate" | "failed";
  }) => Promise<ManualUploadArtifact | null> | ManualUploadArtifact | null;
  listByConnection: (
    scope: PersonScope,
    connectorInstanceId: string,
    options?: { limit?: number }
  ) => Promise<ManualUploadArtifact[]> | ManualUploadArtifact[];
  listInFlightNotOwnedByEpoch: (
    system: SystemScope,
    currentEpoch: string | null
  ) => Promise<ManualUploadArtifact[]> | ManualUploadArtifact[];
  update: (
    scope: PersonScope,
    artifactId: string,
    patch: {
      acquisitionBatchId?: string | null;
      artifactSha256?: string | null;
      connectorInstanceId?: string | null;
      error?: unknown;
      fileSizeBytes?: number | null;
      finalPath?: string | null;
      status?: "uploaded" | "validating" | "staged" | "duplicate" | "failed";
      validation?: ManualUploadValidationResult | null;
    }
  ) => Promise<ManualUploadArtifact | null> | ManualUploadArtifact | null;
}

export interface MountRefManualUploadDraftConnectionContext {
  canonicalConnectorKey: (value: string | null | undefined) => string | null;
  createRequestAcquisitionBatchStore: () => AcquisitionBatchStore;
  createRequestConnectorInstanceStore: () => ConnectorInstanceStore;
  createRequestManualUploadArtifactStore: () => ManualUploadArtifactStore;
  createTraceContext: (input?: { scenarioId?: string }) => TraceContext;
  emitSpineEvent: (event: Record<string, unknown>) => Promise<unknown>;
  ensureRequestId: (res: RouteResponse) => string;
  getOwnerSubjectId: (req: unknown) => string;
  handleError: (res: unknown, err: unknown) => void;
  importBaseDir: string;
  now?: () => string;
  onManualUploadValidationTask?: (task: Promise<void>, artifactId: string) => void;
  pdppError: PdppErrorFn;
  requireOwnerSession: MiddlewareHandler;
  resolveActiveConnectorManifest?: (connectorId: string) => Promise<ConnectorManifestLike | null>;
  resolveCatalogConnectorManifest?: (connectorId: string) => Promise<ConnectorManifestLike | null>;
  resolveRegisteredConnectorManifest: (connectorId: string) => Promise<ConnectorManifestLike>;
  setReferenceTraceId: (res: RouteResponse, traceId: string) => void;
}

function buildAuditTrace(ctx: MountRefManualUploadDraftConnectionContext, res: RouteResponse): TraceContext {
  const trace = ctx.createTraceContext();
  const requestId = ctx.ensureRequestId(res);
  ctx.setReferenceTraceId(res, trace.trace_id);
  return { request_id: requestId, scenario_id: trace.scenario_id, trace_id: trace.trace_id };
}

async function emitManualUploadAudit(
  ctx: MountRefManualUploadDraftConnectionContext,
  req: RouteRequest,
  res: RouteResponse,
  args: {
    connectionId?: string | null;
    connectorId?: string | null;
    error?: unknown;
    operation: "create" | "validate";
    outcome: "failed" | "succeeded";
    ownerSubjectId?: string | null;
  }
): Promise<void> {
  const trace = buildAuditTrace(ctx, res);
  const ownerSubjectId = args.ownerSubjectId ?? req.ownerSession?.sub ?? null;
  const code = (args.error as { code?: unknown } | null)?.code;
  await ctx.emitSpineEvent({
    actor_id: ownerSubjectId ?? "owner_session",
    actor_type: "owner_session",
    data: {
      connection_id: args.connectionId ?? null,
      connector_id: args.connectorId ?? null,
      operation: args.operation,
      outcome: args.outcome,
      ...(args.error ? { error: { code: typeof code === "string" ? code : "api_error" } } : {}),
    },
    event_type: `owner.connection.manual_upload_draft.${args.operation}`,
    object_id: args.connectionId ?? "unknown_connection",
    object_type: "connection",
    request_id: trace.request_id,
    scenario_id: trace.scenario_id,
    status: args.outcome,
    subject_id: ownerSubjectId,
    subject_type: "subject",
    trace_id: trace.trace_id,
  });
}

async function resolveManualUploadConnectorManifest(
  ctx: MountRefManualUploadDraftConnectionContext,
  connectorId: string
): Promise<ConnectorManifestLike> {
  try {
    return await ctx.resolveRegisteredConnectorManifest(connectorId);
  } catch (error) {
    const maybeCode = error && typeof error === "object" ? (error as { code?: unknown }).code : null;
    if (maybeCode !== "not_found" || !ctx.resolveActiveConnectorManifest) {
      throw error;
    }
    const activeManifest = await ctx.resolveActiveConnectorManifest(connectorId);
    if (activeManifest) {
      return activeManifest;
    }
    const catalogManifest = await ctx.resolveCatalogConnectorManifest?.(connectorId);
    if (catalogManifest) {
      return catalogManifest;
    }
    throw error;
  }
}

function errorWithCode(code: string): { code: string } {
  return { code };
}

function optionalConnectionId(req: RouteRequest): string | null {
  const raw = firstQueryValue(req.query?.connection_id);
  return raw && CONNECTION_ID_RE.test(raw) ? raw : null;
}

function suggestedDisplayNameFromValidation(validation: ManualUploadValidationResult | null): string | null {
  const sourceIdentity = validation && "source_identity" in validation ? validation.source_identity : null;
  const suggested =
    sourceIdentity && typeof sourceIdentity.suggested_display_name === "string"
      ? sourceIdentity.suggested_display_name.trim().replace(/\s+/g, " ")
      : "";
  return suggested.length > 0 && suggested.length <= 120 ? suggested : null;
}

function cleanRequestedDisplayName(raw: unknown): string | null {
  const clean = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  return clean.length > 0 && clean.length <= 120 ? clean : null;
}

function displayNameFromRequestedOrSuggested(
  raw: unknown,
  validation: ManualUploadValidationResult | null,
  fallback: string
): string {
  return cleanRequestedDisplayName(raw) ?? suggestedDisplayNameFromValidation(validation) ?? fallback;
}

function requestedOrSuggestedDisplayName(
  req: RouteRequest,
  validation: ManualUploadValidationResult | null,
  fallback: string
): string {
  return displayNameFromRequestedOrSuggested(firstQueryValue(req.query?.display_name), validation, fallback);
}

async function rejectManualUploadRequest(
  ctx: MountRefManualUploadDraftConnectionContext,
  req: RouteRequest,
  res: RouteResponse,
  args: {
    connectorId: string;
    errorCode: string;
    httpStatus: number;
    message: string;
    operation?: "create" | "validate" | undefined;
    ownerSubjectId: string | null;
    param?: string;
  }
): Promise<null> {
  await emitManualUploadAudit(ctx, req, res, {
    connectorId: args.connectorId,
    error: errorWithCode(args.errorCode),
    operation: args.operation ?? "create",
    outcome: "failed",
    ownerSubjectId: args.ownerSubjectId,
  });
  ctx.pdppError(res, args.httpStatus, args.errorCode, args.message, args.param);
  return null;
}

async function requireManualUploadSetup(
  ctx: MountRefManualUploadDraftConnectionContext,
  req: RouteRequest,
  res: RouteResponse,
  args: {
    connectorId: string;
    manifest: ConnectorManifestLike;
    operation?: "create" | "validate" | undefined;
    ownerSubjectId: string | null;
  }
) {
  const setup = manualUploadSetupFromManifest(args.manifest);
  if (setup?.importDirEnvVar) {
    return setup;
  }
  return await rejectManualUploadRequest(ctx, req, res, {
    connectorId: args.connectorId,
    errorCode: "manual_upload_unsupported",
    httpStatus: 409,
    message: `Connector '${args.connectorId}' does not declare a supported manual/upload setup.`,
    operation: args.operation,
    ownerSubjectId: args.ownerSubjectId,
  });
}

/** The signed-in owner the route already resolved from the session (`ctx.getOwnerSubjectId(req)`), as a scope. */
function ownerScope(ownerSubjectId: string): PersonScope {
  return personScopeFromCheckedSubject(ownerSubjectId, "owner_session");
}

interface StagingClaim {
  artifactId: string;
  scope: PersonScope;
  stagingPath: string;
}

async function claimManualUploadStaging(
  ctx: MountRefManualUploadDraftConnectionContext,
  args: { connectorId: string; fileName: string; ownerSubjectId: string; connectorInstanceId?: string | null }
): Promise<StagingClaim> {
  const artifactId = `mua_${randomBytes(18).toString("base64url")}`;
  const stagingPath = join(ctx.importBaseDir, "_staging", safePathSegment(args.connectorId), artifactId, args.fileName);
  const scope = ownerScope(args.ownerSubjectId);
  // Commit the claim before creating the directory so the sweep can treat an old unclaimed path as abandoned.
  const artifact = await ctx.createRequestManualUploadArtifactStore().insert(scope, {
    artifactId,
    connectorId: args.connectorId,
    connectorInstanceId: args.connectorInstanceId ?? null,
    fileName: args.fileName,
    ownerEpoch: currentBootEpochId(),
    stagingPath,
    status: "uploaded",
  });
  if (!artifact) {
    throw new Error("Could not start staging the upload.");
  }
  return { artifactId, scope, stagingPath };
}

async function discardStagingClaim(
  ctx: MountRefManualUploadDraftConnectionContext,
  claim: StagingClaim
): Promise<void> {
  await removeStagingArtifact(claim.stagingPath);
  await ctx.createRequestManualUploadArtifactStore().deleteInFlight(claim.scope, claim.artifactId);
}

/**
 * Shared streaming-upload primitive for every manual-upload route that
 * accepts a raw file body (staged-artifact, validation-preview, and the
 * legacy draft-connection create path): the request body is written to a
 * bounded TEMP staging path via `writeUploadBodyToPath` (streamed, hashed
 * incrementally, never buffered whole) and then validated via
 * `validateStagedArtifact`'s fd-backed dispatch — the same path
 * `/manual-upload-staged-artifact` already used exclusively. No caller of
 * this function reads the body as a buffer.
 *
 * The caller owns the returned staging claim's lifecycle: on a `valid`
 * result, the create path publishes it into an import set and the preview
 * path only uses its metadata. Both discard the staging claim when done.
 */
async function stageAcceptedUpload(
  ctx: MountRefManualUploadDraftConnectionContext,
  req: RouteRequest,
  res: RouteResponse,
  args: {
    connectorId: string;
    operation?: "create" | "validate" | undefined;
    ownerSubjectId: string;
    setup: NonNullable<ReturnType<typeof manualUploadSetupFromManifest>>;
  }
): Promise<
  | (StagingClaim & {
      fileName: string;
      sha256: string;
      validation: ManualUploadValidationResult | null;
    })
  | null
> {
  const fileName = normalizeFileName(firstQueryValue(req.query?.file_name));
  if (!fileName) {
    return await rejectManualUploadRequest(ctx, req, res, {
      connectorId: args.connectorId,
      errorCode: "import_file_name_rejected",
      httpStatus: 400,
      message: "A safe import file name is required.",
      operation: args.operation,
      ownerSubjectId: args.ownerSubjectId,
      param: "file_name",
    });
  }
  if (!fileNameIsAccepted(fileName, args.setup.acceptedFileNames, args.setup.acceptedFileExtensions)) {
    return await rejectManualUploadRequest(ctx, req, res, {
      connectorId: args.connectorId,
      errorCode: "import_file_name_rejected",
      httpStatus: 400,
      message: acceptedFileMessage(fileName, args.setup.acceptedFileNames, args.setup.acceptedFileExtensions),
      operation: args.operation,
      ownerSubjectId: args.ownerSubjectId,
      param: "file_name",
    });
  }

  const claim = await claimManualUploadStaging(ctx, {
    connectorId: args.connectorId,
    fileName,
    ownerSubjectId: args.ownerSubjectId,
  });
  const { stagingPath } = claim;
  const maxFileBytes = args.setup.validation?.maxFileBytes ?? null;
  let handoff = false;
  try {
    let written: { fileSizeBytes: number; sha256: string };
    try {
      written = await writeUploadBodyToPath(req.body, stagingPath, maxFileBytes);
    } catch (err) {
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      if ((err as { code?: unknown })?.code === "manual_upload_too_large") {
        return await rejectManualUploadRequest(ctx, req, res, {
          connectorId: args.connectorId,
          errorCode: "import_file_too_large",
          httpStatus: 413,
          message: maxFileBytes
            ? `This connector accepts browser uploads up to ${maxFileBytes} bytes.`
            : "This import file is too large.",
          operation: args.operation,
          ownerSubjectId: args.ownerSubjectId,
          param: "import_file",
        });
      }
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      if ((err as { code?: unknown })?.code === "import_file_required") {
        return await rejectManualUploadRequest(ctx, req, res, {
          connectorId: args.connectorId,
          errorCode: "import_file_required",
          httpStatus: 400,
          message: "A non-empty import file body must be provided.",
          operation: args.operation,
          ownerSubjectId: args.ownerSubjectId,
        });
      }
      throw err;
    }

    const validation = await validateStagedArtifact(
      { fileSha256: written.sha256, fileSizeBytes: written.fileSizeBytes, stagingPath },
      args.setup.validation?.kind ?? null,
      args.setup.validation?.fileBacked ?? false,
      fileName,
      maxFileBytes
    );
    if (validation && validation.status !== "valid") {
      return await rejectManualUploadRequest(ctx, req, res, {
        connectorId: args.connectorId,
        errorCode: `import_file_${validation.status}`,
        httpStatus: validation.status === "too_large" ? 413 : 400,
        message: validation.remediation ?? "Choose a supported import file.",
        operation: args.operation,
        ownerSubjectId: args.ownerSubjectId,
        param: "import_file",
      });
    }
    handoff = true;
    return { ...claim, fileName, sha256: written.sha256, validation };
  } finally {
    if (!handoff) {
      await discardStagingClaim(ctx, claim);
    }
  }
}

function manualUploadTooLargeError(maxFileBytes: number): Error & { code?: string; maxFileBytes?: number } {
  const err = new Error(`Import file exceeds ${maxFileBytes} bytes.`) as Error & {
    code?: string;
    maxFileBytes?: number;
  };
  err.code = "manual_upload_too_large";
  err.maxFileBytes = maxFileBytes;
  return err;
}

function isAsyncIterableBody(value: unknown): value is AsyncIterable<Buffer | Uint8Array | string> {
  return Boolean(value && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function");
}

/**
 * Streams `body` to `path` (O_EXCL create, never overwrites), hashing and
 * byte-capping incrementally, and returns once the file is durably closed.
 *
 * The stream's own `'error'` event (ENOSPC, EIO, a permission revoked
 * mid-write, or the O_EXCL create itself failing with EEXIST) is caught via
 * `stream.finished()` from `node:stream/promises`, attached to `out`
 * IMMEDIATELY after creation -- before any `write()` call, and therefore
 * before any chance of a synchronous or near-synchronous error. This is not
 * a cosmetic detail: Node delivers a write-stream error to BOTH the
 * `end(callback)` completion callback AND as a standalone `'error'` event;
 * a stream with zero `'error'` listeners treats that event as an uncaught
 * exception regardless of whether some other code path also observed the
 * same failure via a callback. The prior version of this function only
 * awaited `end()`'s callback -- exactly the "handled by one path, still
 * uncaught via the other" shape -- verified directly against
 * `createWriteStream("/dev/full")`: the `end()` callback correctly received
 * ENOSPC AND a `process.on("uncaughtException", ...)` handler also fired
 * for the identical error, killing the process. `finished()` is Node's
 * documented single-settlement primitive for exactly this stream-lifecycle
 * class (it internally attaches the 'error'/'close'/'finish' listeners
 * itself and resolves/rejects exactly once), so it closes this class of bug
 * rather than working around one specific symptom.
 */
async function writeUploadBodyToPath(
  body: unknown,
  path: string,
  maxFileBytes: number | null
): Promise<{ fileSizeBytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let fileSizeBytes = 0;
  await mkdir(dirname(path), { mode: 0o700, recursive: true });
  // HTTP request chunks are often larger than Node's default 16 KiB stream
  // queue. A bounded 1 MiB queue amortizes drain handshakes while retaining
  // the same backpressure and never buffering the whole upload.
  const out = createWriteStream(path, { flags: "wx", highWaterMark: 1024 * 1024, mode: 0o600 });
  // Attached before any write -- see the doc comment above for why this
  // ordering is load-bearing, not stylistic.
  const settled = finished(out);
  let doneCleanly = false;
  try {
    const writeChunk = async (raw: Buffer | Uint8Array | string) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      fileSizeBytes += chunk.length;
      if (maxFileBytes !== null && fileSizeBytes > maxFileBytes) {
        throw manualUploadTooLargeError(maxFileBytes);
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        await once(out, "drain");
      }
    };

    if (isAsyncIterableBody(body)) {
      for await (const raw of body) {
        await writeChunk(raw);
      }
      // A genuinely empty stream (zero chunks, or chunks totaling zero
      // bytes) never trips writeChunk's own checks -- it just writes
      // nothing. Mirror the buffer path's explicit empty-body rejection so
      // both bodies of this shared primitive enforce the same contract;
      // without this, an empty streamed upload would silently "succeed"
      // with a zero-byte staged file instead of failing closed.
      if (fileSizeBytes === 0) {
        throw Object.assign(new Error("A non-empty import file body must be provided."), {
          code: "import_file_required",
        });
      }
    } else {
      const fileBytes = bodyAsBuffer(body);
      if (!(fileBytes && fileBytes.length > 0)) {
        throw Object.assign(new Error("A non-empty import file body must be provided."), {
          code: "import_file_required",
        });
      }
      await writeChunk(fileBytes);
    }

    out.end();
    await settled;
    doneCleanly = true;
    return { fileSizeBytes, sha256: hash.digest("hex") };
  } finally {
    if (!doneCleanly) {
      out.destroy();
      // `settled` has already rejected (a stream error) or will reject once
      // `destroy()`'s abort propagates; either way it must never be left
      // unawaited/unhandled here, or Node will report an unhandled
      // rejection for the SAME promise `finished()` already attached
      // listeners for.
      await settled.catch(() => undefined);
      await rm(path, { force: true }).catch(() => undefined);
    }
  }
}

function manualUploadArtifactNextStep(artifact: ManualUploadArtifact): Record<string, unknown> {
  const connectionId = artifact.connectorInstanceId ?? null;
  if (artifact.status === "staged" && artifact.finalPath && connectionId) {
    return {
      kind: "run_connection",
      method: "POST",
      body: { run_admission: "setup", import_set_id: artifact.acquisitionBatchId },
      reason: "The import file is staged and ready to run.",
      url: `/_ref/connections/${encodeURIComponent(connectionId)}/run`,
    };
  }
  if (artifact.status === "staged") {
    return { kind: "complete_set" };
  }
  if (artifact.status === "duplicate" && connectionId) {
    return {
      kind: "show_status",
      method: "GET",
      reason: "This exact artifact is already known. Review the existing coverage receipt.",
      url: `/_ref/connections/${encodeURIComponent(connectionId)}/setup-status`,
    };
  }
  if (artifact.status === "failed") {
    return {
      kind: "choose_another_file",
      method: "GET",
      reason: "The import file failed validation.",
      url: `/_ref/connectors/${encodeURIComponent(artifact.connectorId)}/manual-upload-setup`,
    };
  }
  return {
    kind: "poll_artifact",
    method: "GET",
    reason: "The import file is uploaded and server-side validation is continuing.",
    url: `/_ref/manual-upload/artifacts/${encodeURIComponent(artifact.artifactId)}`,
  };
}

function publicArtifact(artifact: ManualUploadArtifact): Record<string, unknown> {
  const connectionId = artifact.connectorInstanceId ?? null;
  return {
    artifact_id: artifact.artifactId,
    batch_id: artifact.acquisitionBatchId ?? null,
    connection_id: connectionId,
    connector_id: artifact.connectorId,
    connector_instance_id: connectionId,
    error: artifact.error ?? null,
    file_name: artifact.fileName,
    next_step: manualUploadArtifactNextStep(artifact),
    object: "manual_upload_artifact",
    size_bytes: artifact.fileSizeBytes ?? null,
    status: artifact.status,
    validation: artifact.validation ?? null,
  };
}

async function createManualUploadDraftConnection(
  ctx: MountRefManualUploadDraftConnectionContext,
  args: {
    connectorId: string;
    displayName: string;
    artifact: Pick<ManualUploadArtifact, "fileName" | "validation">;
    ownerSubjectId: string;
    setup: NonNullable<ReturnType<typeof manualUploadSetupFromManifest>>;
  }
): Promise<ConnectorInstance> {
  const store = ctx.createRequestConnectorInstanceStore();
  const sourceBindingKey = `manual_upload_draft_${randomBytes(24).toString("hex")}`;
  const importDir = join(ctx.importBaseDir, safePathSegment(args.connectorId), sourceBindingKey);

  const now = ctx.now ? ctx.now() : new Date().toISOString();
  await mkdir(importDir, { recursive: true });
  return store.upsert({
    connectorId: args.connectorId,
    createdAt: now,
    displayName: args.displayName,
    ownerSubjectId: args.ownerSubjectId,
    sourceBinding: {
      acquisition_method: "owner_artifact",
      import_dir: importDir,
      import_dir_env_var: args.setup.importDirEnvVar,
      import_validation: args.artifact.validation ?? null,
      uploaded_file_name: args.artifact.fileName,
      kind: "manual_upload_draft",
      staged_upload: true,
    },
    sourceBindingKey,
    sourceKind: "manual",
    status: "draft",
    updatedAt: now,
  });
}

/**
 * Dispatches by the manifest's declared `validation.file_backed` capability,
 * never by `kind` itself: `fileBacked` routes through
 * validateManualUploadArtifactFromFileByKind (a caller-owned fd, never a
 * whole-file readFile); everything else stays on the buffer-based
 * validateManualUploadArtifactByKind path. This function has no knowledge of
 * which `kind` strings exist or which connector any of them names — both
 * dispatchers live in packages/polyfill-connectors/src/manual-upload-validation.ts,
 * the connector-owned registry that is the only place in the codebase
 * allowed to both know the `kind` space and import connector validation
 * modules directly.
 *
 * artifact.artifactSha256 was already computed while STREAMING the upload
 * to disk (writeUploadBodyToPath, hashed incrementally during the write) —
 * reused here rather than rehashing, so the file-backed path never reads
 * the whole artifact even to compute its own hash a second time.
 */
async function validateStagedArtifact(
  args: {
    fileSha256: string;
    fileSizeBytes: number | null;
    stagingPath: string;
  },
  kind: string | null,
  fileBacked: boolean,
  fileName: string,
  maxFileBytes: number | null
): Promise<ManualUploadValidationResult | null> {
  if (!kind) return null;
  if (fileBacked) {
    const fileSize = args.fileSizeBytes ?? (await stat(args.stagingPath)).size;
    const fd = openSync(args.stagingPath, "r");
    try {
      return await validateManualUploadArtifactFromFileByKind(kind, fd, fileSize, {
        fileName,
        filePath: args.stagingPath,
        fileSha256: args.fileSha256,
        maxFileBytes,
      });
    } finally {
      closeSync(fd);
    }
  }
  const fileBytes = await readFile(args.stagingPath);
  return validateManualUploadArtifactByKind(kind, fileBytes, { fileName, maxFileBytes });
}

/**
 * Removes the whole per-artifact `_staging/<connectorId>/<artifactId>/`
 * directory, not just the uploaded file inside it -- `rm(stagingPath)`
 * alone leaves the now-empty directory behind forever (the same orphan bug
 * the successful rename() path already avoids by removing
 * `dirname(stagingPath)`; every terminal branch must do the same, not just
 * the success path). Best-effort: a cleanup failure must never fail the
 * artifact's own status transition.
 */
async function removeStagingArtifact(stagingPath: string): Promise<void> {
  await rm(dirname(stagingPath), { force: true, recursive: true }).catch(() => undefined);
}

async function publishManualImportSet(
  ctx: MountRefManualUploadDraftConnectionContext,
  args: {
    connectorId: string;
    ownerSubjectId: string;
    displayNameRaw?: string | null;
    targetConnectionId?: string | null;
    manifest: ConnectorManifestLike;
    setup: NonNullable<ReturnType<typeof manualUploadSetupFromManifest>>;
  },
  artifacts: readonly (Pick<ManualUploadArtifact, "artifactSha256" | "fileName" | "stagingPath" | "validation"> & {
    artifactId?: string;
  })[]
): Promise<{ batchId: string; connectionId: string | null; duplicate: boolean; alreadyImported: boolean }> {
  const pairs = artifacts.map((artifact) => [artifact.fileName, artifact.artifactSha256 ?? ""] as const);
  if (!pairs.length || pairs.some(([, hash]) => !hash) || new Set(pairs.map(([name]) => name)).size !== pairs.length) {
    throw Object.assign(new Error("Choose files with distinct filenames."), { code: "import_file_name_rejected" });
  }
  // `args.ownerSubjectId` is the signed-in owner the route already resolved from the session.
  const scope = ownerScope(args.ownerSubjectId);
  const identity = {
    connectorId: args.connectorId,
    hash: manualImportSetHash(pairs),
    targetConnectionId: args.targetConnectionId ?? null,
  };
  const target = args.targetConnectionId
    ? await loadManualUploadTargetConnection(ctx, {
        connectorId: args.connectorId,
        ownerSubjectId: args.ownerSubjectId,
        targetConnectionId: args.targetConnectionId,
      })
    : null;
  const selectedIdentity = target ? { ...identity, targetConnectionId: target.connectorInstanceId } : null;
  if (selectedIdentity) await cleanRetryableManualImportSetsFor(scope, ctx.importBaseDir, selectedIdentity);
  const id = await claimManualImportSet(scope, identity);
  if (!id) {
    const existing = selectedIdentity ? await findManualImportSet(scope, selectedIdentity) : null;
    return {
      batchId: existing?.set_id ?? "",
      connectionId: existing?.connection_id ?? null,
      duplicate: true,
      alreadyImported: Boolean(existing?.imported),
    };
  }

  const directory = manualImportSetDirectory(ctx.importBaseDir, id);
  const artifactStore = ctx.createRequestManualUploadArtifactStore();
  try {
    const first = artifacts[0]!;
    const validation = artifacts.length === 1 ? (first.validation ?? null) : null;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await Promise.all(artifacts.map((artifact) => link(artifact.stagingPath, join(directory, artifact.fileName))));
    const connection =
      target ??
      (await createManualUploadDraftConnection(ctx, {
        connectorId: args.connectorId,
        displayName: displayNameFromRequestedOrSuggested(
          args.displayNameRaw,
          validation,
          displayNameForConnector(args.connectorId, args.manifest)
        ),
        ownerSubjectId: args.ownerSubjectId,
        setup: args.setup,
        artifact: first,
      }));
    const connectionId = connection.connectorInstanceId;
    await ctx.createRequestAcquisitionBatchStore().insertOwnerArtifactBatch(scope, {
      acquisitionMethod: "owner_artifact",
      artifactSha256: null,
      batchId: id,
      connectorId: args.connectorId,
      connectorInstanceId: connectionId,
      eventTimeEnd: validation?.date_range.end ?? null,
      eventTimeStart: validation?.date_range.start ?? null,
      mediaCoverage: validation && "media_coverage" in validation ? validation.media_coverage : null,
      ownerSubjectId: args.ownerSubjectId,
      parsedCount: artifacts.length === 1 && validation ? parsedCountFromValidation(validation) : null,
      parserVersion: args.manifest.version ?? null,
      receipt: artifacts.length === 1 && validation ? receiptFromValidation(validation, first.fileName) : null,
      sourceFormat: validation?.detected_format ?? null,
      status: "validated",
      uploadedFileName: artifacts.length === 1 ? first.fileName : null,
      warnings: validation && "warnings" in validation ? validation.warnings : [],
    });
    if (!(await markManualImportSetReady(scope, id, connectionId))) {
      throw new Error("The import expired before it was ready to run.");
    }
    await Promise.all(
      artifacts.map(async (artifact) => {
        if (!artifact.artifactId) return;
        await artifactStore.update(scope, artifact.artifactId, {
          acquisitionBatchId: id,
          connectorInstanceId: connectionId,
          finalPath: join(directory, artifact.fileName),
          status: "staged",
          validation: artifact.validation ?? null,
        });
      })
    );
    return { batchId: id, connectionId, duplicate: false, alreadyImported: false };
  } catch (err) {
    if (await releaseManualImportSet(scope, id)) {
      await rm(directory, { force: true, recursive: true });
      await markManualImportSetCleaned(scope, id);
    }
    throw err;
  }
}

/** One person's retryable sets: the files of each released set are removed and the set is marked cleaned. */
export async function cleanRetryableManualImportSetsFor(
  scope: PersonScope,
  baseDir: string,
  identity: Parameters<typeof releaseRetryableImportSets>[1],
  now?: string
): Promise<void> {
  const released = await releaseRetryableImportSets(scope, identity, now);
  await Promise.all(
    released.map(async ({ set_id }) => {
      await rm(manualImportSetDirectory(baseDir, set_id), { force: true, recursive: true });
      await markManualImportSetCleaned(scope, set_id);
    })
  );
}

/** Every person's retryable sets: the retention sweep, which no request starts. */
export async function cleanRetryableManualImportSets(scope: SystemScope, baseDir: string, now?: string): Promise<void> {
  const released = await releaseAllRetryableImportSets(scope, now);
  await Promise.all(
    released.map(async ({ set_id }) => {
      await rm(manualImportSetDirectory(baseDir, set_id), { force: true, recursive: true });
      await markReleasedImportSetCleaned(scope, set_id);
    })
  );
}

// Clean unclaimed published sets and per-artifact staging left behind by uploads or checks.
export async function cleanExpiredManualUploadStaging(
  scope: SystemScope,
  baseDir: string,
  artifactStore: Pick<
    SqliteManualUploadArtifactStore | PostgresManualUploadArtifactStore,
    "getForSweep" | "claimExpiredStaging"
  >,
  now = Date.now()
): Promise<void> {
  await cleanUnclaimedManualImportSets(scope, baseDir);
  const cutoff = new Date(now - MANUAL_IMPORT_SET_TTL_MS).toISOString();
  const nowIso = new Date(now).toISOString();
  const staging = join(baseDir, "_staging");
  const namespaces = await readdir(staging, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  await Promise.all(
    namespaces
      .filter((entry) => entry.isDirectory())
      .map(async ({ name }) => {
        const namespace = join(staging, name);
        const entries = await readdir(namespace, { withFileTypes: true });
        await Promise.all(
          entries
            .filter((entry) => entry.isDirectory())
            .map(async (entry) => {
              const directory = join(namespace, entry.name);
              // Older source deletes quarantined sets here. New deletes leave
              // any failed removal in _sets, where claim ownership is checked.
              const isDeleteTrash = name === "_deleted_sources" && entry.name.startsWith("source-");
              if (!isDeleteTrash) {
                const info = await stat(directory).catch((err: NodeJS.ErrnoException) => {
                  if (err.code === "ENOENT") return null;
                  throw err;
                });
                if (!info || info.mtimeMs > now - MANUAL_IMPORT_SET_TTL_MS) return;
              }
              const artifact = await artifactStore.getForSweep(scope, entry.name);
              if (artifact && dirname(artifact.stagingPath) === directory) {
                if (artifact.status === "uploaded" || artifact.status === "validating") {
                  return;
                }
                // Take the deferred artifact out of circulation before removing its bytes.
                // A simultaneous finalizer may already own it, even if the read above saw "staged".
                if (
                  artifact.status === "staged" &&
                  !artifact.finalPath &&
                  !(await artifactStore.claimExpiredStaging(scope, artifact.artifactId, cutoff, nowIso))
                ) {
                  return;
                }
              }
              await rm(directory, { recursive: true, force: true });
            })
        );
      })
  );
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: staging is the transaction boundary for validation, dedupe, target-source resolution, file movement, and artifact status updates.
async function validateAndStageArtifact(
  ctx: MountRefManualUploadDraftConnectionContext,
  args: {
    artifactId: string;
    connectorId: string;
    deferPublication?: boolean;
    displayNameRaw?: string | null;
    fileName: string;
    manifest: ConnectorManifestLike;
    ownerSubjectId: string;
    setup: NonNullable<ReturnType<typeof manualUploadSetupFromManifest>>;
    targetConnectionId?: string | null;
  }
): Promise<void> {
  const artifactStore = ctx.createRequestManualUploadArtifactStore();
  const scope = ownerScope(args.ownerSubjectId);
  const artifact = await artifactStore.get(scope, args.artifactId);
  if (!artifact) {
    return;
  }
  await artifactStore.update(scope, args.artifactId, { error: null, status: "validating" });
  try {
    const validation = await validateStagedArtifact(
      {
        fileSha256: artifact.artifactSha256 ?? "",
        fileSizeBytes: artifact.fileSizeBytes ?? null,
        stagingPath: artifact.stagingPath,
      },
      args.setup.validation?.kind ?? null,
      args.setup.validation?.fileBacked ?? false,
      args.fileName,
      args.setup.validation?.maxFileBytes ?? null
    );
    if (validation && validation.status !== "valid") {
      await artifactStore.update(scope, args.artifactId, {
        error: {
          code: `import_file_${validation.status}`,
          message: validation.remediation ?? "Choose a supported import file.",
        },
        status: "failed",
        validation,
      });
      await removeStagingArtifact(artifact.stagingPath);
      return;
    }

    if (args.deferPublication) {
      await artifactStore.update(scope, args.artifactId, { status: "staged", validation });
      return;
    }

    const result = await publishManualImportSet(ctx, args, [{ ...artifact, validation }]);
    if (result.duplicate) {
      await artifactStore.update(scope, args.artifactId, {
        acquisitionBatchId: result.connectionId ? result.batchId : null,
        connectorInstanceId: result.connectionId,
        error: { code: "import_file_duplicate", already_imported: result.alreadyImported },
        status: "duplicate",
        validation,
      });
    }
    await removeStagingArtifact(artifact.stagingPath);
  } catch (err) {
    await artifactStore.update(scope, args.artifactId, {
      error: {
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        code: (err as { code?: unknown })?.code === "manual_upload_too_large" ? "import_file_too_large" : "api_error",
        message: err instanceof Error ? err.message : "Manual upload validation failed.",
      },
      status: "failed",
    });
    // A real error partway through this function (e.g. the target-
    // connection-required throw) previously left the staged file AND its
    // per-artifact directory behind with no cleanup at all -- unlike the
    // three success/failed/duplicate branches above. force:true makes this
    // a safe no-op if publishing already released the staged bytes.
    await removeStagingArtifact(artifact.stagingPath);
    throw err;
  }
}

async function sendValidationPreviewResponse(
  ctx: MountRefManualUploadDraftConnectionContext,
  req: RouteRequest,
  res: RouteResponse,
  args: {
    acquisitionStore: AcquisitionBatchStore;
    connectorId: string;
    displayName: string;
    fileName: string;
    ownerSubjectId: string;
    validation: ManualUploadValidationResult | null;
    sha256: string;
    targetConnectionId: string | null;
  }
): Promise<void> {
  let duplicateBatch: AcquisitionBatch | null = null;
  if (args.targetConnectionId && (!args.validation || args.validation.status === "valid")) {
    const set = await findManualImportSet(
      ownerScope(args.ownerSubjectId),
      {
        connectorId: args.connectorId,
        hash: manualImportSetHash([[args.fileName, args.sha256]]),
        targetConnectionId: args.targetConnectionId,
      },
      true
    );
    duplicateBatch = set ? await args.acquisitionStore.get(ownerScope(args.ownerSubjectId), set.set_id) : null;
  }
  await emitManualUploadAudit(ctx, req, res, {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    connectionId: duplicateBatch?.connectorInstanceId ?? null,
    connectorId: args.connectorId,
    operation: "validate",
    outcome: "succeeded",
    ownerSubjectId: args.ownerSubjectId,
  });
  res.status(200).json({
    connector_id: args.connectorId,
    display_name: args.displayName,
    duplicate: duplicateBatch
      ? {
          batch_id: duplicateBatch.batchId,
          connection_id: duplicateBatch.connectorInstanceId,
          receipt: publicBatchReceipt(duplicateBatch),
          status: duplicateBatch.status,
        }
      : null,
    next_step: duplicateBatch
      ? {
          kind: "show_status",
          method: "GET",
          reason: "This exact artifact is already known. Review the existing coverage receipt.",
          url: `/_ref/connections/${encodeURIComponent(duplicateBatch.connectorInstanceId)}/setup-status`,
        }
      : {
          kind: "confirm_import",
          method: "POST",
          reason: "Review the preview, then import this file if it matches the source you expected.",
          url: `/_ref/connectors/${encodeURIComponent(args.connectorId)}/manual-upload-draft-connection`,
        },
    object: "manual_upload_validation_preview",
    uploaded_file_name: args.fileName,
    validation:
      duplicateBatch && args.validation
        ? {
            ...args.validation,
            remediation:
              args.validation.remediation ??
              "This exact file was already imported. Review the existing coverage receipt instead of importing it again.",
            status: "duplicate",
          }
        : args.validation,
  });
}

function readImportDirFromConnection(instance: ConnectorInstance | null): string | null {
  const binding = instance?.sourceBinding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return null;
  }
  return typeof binding.import_dir === "string" && binding.import_dir.length > 0 ? binding.import_dir : null;
}

async function resolveManualUploadTargetConnection(
  ctx: MountRefManualUploadDraftConnectionContext,
  req: RouteRequest,
  res: RouteResponse,
  args: {
    connectorId: string;
    ownerSubjectId: string;
    operation?: "create" | "validate" | undefined;
    store: ConnectorInstanceStore;
    targetConnectionId: string;
  }
): Promise<ConnectorInstance | null> {
  const instance = await args.store.get(args.targetConnectionId);
  if (!instance || instance.ownerSubjectId !== args.ownerSubjectId) {
    return await rejectManualUploadRequest(ctx, req, res, {
      connectorId: args.connectorId,
      errorCode: "connector_instance_not_found",
      httpStatus: 404,
      message: `Connection '${args.targetConnectionId}' does not exist for this owner.`,
      operation: args.operation,
      ownerSubjectId: args.ownerSubjectId,
      param: "connection_id",
    });
  }
  if (instance.connectorId !== args.connectorId) {
    return await rejectManualUploadRequest(ctx, req, res, {
      connectorId: args.connectorId,
      errorCode: "connector_instance_connector_mismatch",
      httpStatus: 409,
      message: `Connection '${args.targetConnectionId}' belongs to '${instance.connectorId}', not '${args.connectorId}'.`,
      operation: args.operation,
      ownerSubjectId: args.ownerSubjectId,
      param: "connection_id",
    });
  }
  if (!new Set(["active", "draft"]).has(instance.status)) {
    return await rejectManualUploadRequest(ctx, req, res, {
      connectorId: args.connectorId,
      errorCode: "connector_instance_inactive",
      httpStatus: 409,
      message: `Connection '${args.targetConnectionId}' is '${instance.status}', not active.`,
      operation: args.operation,
      ownerSubjectId: args.ownerSubjectId,
      param: "connection_id",
    });
  }
  if (instance.sourceKind !== "manual" || !readImportDirFromConnection(instance)) {
    return await rejectManualUploadRequest(ctx, req, res, {
      connectorId: args.connectorId,
      errorCode: "manual_upload_connection_required",
      httpStatus: 409,
      message: `Connection '${args.targetConnectionId}' is not a manual-upload connection.`,
      operation: args.operation,
      ownerSubjectId: args.ownerSubjectId,
      param: "connection_id",
    });
  }
  return instance;
}

async function loadManualUploadTargetConnection(
  ctx: MountRefManualUploadDraftConnectionContext,
  args: {
    connectorId: string;
    ownerSubjectId: string;
    targetConnectionId: string;
  }
): Promise<ConnectorInstance> {
  const instance = await ctx.createRequestConnectorInstanceStore().get(args.targetConnectionId);
  if (!instance || instance.ownerSubjectId !== args.ownerSubjectId) {
    throw Object.assign(new Error(`Connection '${args.targetConnectionId}' does not exist for this owner.`), {
      code: "connector_instance_not_found",
    });
  }
  if (instance.connectorId !== args.connectorId) {
    throw Object.assign(
      new Error(
        `Connection '${args.targetConnectionId}' belongs to '${instance.connectorId}', not '${args.connectorId}'.`
      ),
      { code: "connector_instance_connector_mismatch" }
    );
  }
  if (!new Set(["active", "draft"]).has(instance.status)) {
    throw Object.assign(new Error(`Connection '${args.targetConnectionId}' is '${instance.status}', not active.`), {
      code: "connector_instance_inactive",
    });
  }
  if (instance.sourceKind !== "manual" || !readImportDirFromConnection(instance)) {
    throw Object.assign(new Error(`Connection '${args.targetConnectionId}' is not a manual-upload connection.`), {
      code: "manual_upload_connection_required",
    });
  }
  return instance;
}

function mountGetSetup(app: AppLike, ctx: MountRefManualUploadDraftConnectionContext): void {
  app.get(
    "/_ref/connectors/:connectorId/manual-upload-setup",
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      const rawConnectorId = decodeURIComponent(req.params.connectorId as string);
      const connectorId = ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId;
      try {
        const manifest = await resolveManualUploadConnectorManifest(ctx, connectorId);
        const setup = manualUploadSetupFromManifest(manifest);
        if (!setup?.importDirEnvVar) {
          ctx.pdppError(
            res,
            409,
            "manual_upload_unsupported",
            `Connector '${connectorId}' does not declare a supported manual/upload setup.`
          );
          return;
        }
        res.status(200).json({
          accepted_file_extensions: setup.acceptedFileExtensions,
          accepted_file_names: setup.acceptedFileNames,
          acquisition_methods: setup.acquisitionMethods.map((method) => ({
            detail: method.detail,
            help_url: method.helpUrl,
            label: method.label,
            platform: method.platform,
            posture: method.posture,
          })),
          connector_id: connectorId,
          description: setup.description,
          display_name: displayNameForConnector(connectorId, manifest),
          service_name: serviceNameFromManifest(manifest),
          help_text: setup.helpText,
          help_url: setup.helpUrl,
          label: setup.label,
          large_file_fallback: setup.largeFileFallback,
          max_file_bytes: setup.validation?.maxFileBytes ?? null,
          object: "manual_upload_setup",
          validation_expectations: setup.validationExpectations,
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

/**
 * The service as the manifest names it (`source.display.name`, "WhatsApp"), apart from the
 * connector's own label (`display_name`, "WhatsApp (chat export)"). Null when it states none.
 */
function serviceNameFromManifest(manifest: unknown): string | null {
  const name = (manifest as { source?: { display?: { name?: unknown } | null } | null } | null)?.source?.display?.name;
  return typeof name === "string" && name.trim() ? name.trim() : null;
}

function mountPostValidationPreview(app: AppLike, ctx: MountRefManualUploadDraftConnectionContext): void {
  app.post(
    "/_ref/connectors/:connectorId/manual-upload-validation-preview",
    { bodyLimit: manualUploadMaxBytes() },
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      const rawConnectorId = decodeURIComponent(req.params.connectorId as string);
      const connectorId = ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId;
      let ownerSubjectId: string | null = null;
      let staging: StagingClaim | null = null;
      try {
        ownerSubjectId = ctx.getOwnerSubjectId(req);
        const manifest = await resolveManualUploadConnectorManifest(ctx, connectorId);
        const setup = await requireManualUploadSetup(ctx, req, res, {
          connectorId,
          manifest,
          operation: "validate",
          ownerSubjectId,
        });
        if (!setup) {
          return;
        }
        if (req.is?.(MANUAL_UPLOAD_STREAM_CONTENT_TYPE) === false) {
          await rejectManualUploadRequest(ctx, req, res, {
            connectorId,
            errorCode: "manual_upload_stream_required",
            httpStatus: 415,
            message: `Use Content-Type: ${MANUAL_UPLOAD_STREAM_CONTENT_TYPE} for manual-upload previews.`,
            operation: "validate",
            ownerSubjectId,
            param: "content-type",
          });
          return;
        }
        const upload = await stageAcceptedUpload(ctx, req, res, {
          connectorId,
          operation: "validate",
          ownerSubjectId,
          setup,
        });
        if (!upload) {
          return;
        }
        staging = upload;
        const targetConnectionId = optionalConnectionId(req);
        let targetConnection: ConnectorInstance | null = null;
        if (targetConnectionId) {
          targetConnection = await resolveManualUploadTargetConnection(ctx, req, res, {
            connectorId,
            operation: "validate",
            ownerSubjectId,
            store: ctx.createRequestConnectorInstanceStore(),
            targetConnectionId,
          });
          if (!targetConnection) {
            return;
          }
        }
        // The preview response only needs validation metadata.
        await discardStagingClaim(ctx, staging);
        staging = null;
        await sendValidationPreviewResponse(ctx, req, res, {
          acquisitionStore: ctx.createRequestAcquisitionBatchStore(),
          connectorId,
          displayName:
            targetConnection?.displayName ??
            requestedOrSuggestedDisplayName(req, upload.validation, displayNameForConnector(connectorId, manifest)),
          fileName: upload.fileName,
          ownerSubjectId,
          sha256: upload.sha256,
          targetConnectionId,
          validation: upload.validation,
        });
      } catch (err) {
        ctx.handleError(res, err);
      } finally {
        if (staging) {
          await discardStagingClaim(ctx, staging);
        }
      }
    }
  );
}

function mountGetStagedArtifact(app: AppLike, ctx: MountRefManualUploadDraftConnectionContext): void {
  app.get(
    "/_ref/manual-upload/artifacts/:artifactId",
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      const artifactId = decodeURIComponent(req.params.artifactId as string);
      let ownerSubjectId: string | null = null;
      try {
        ownerSubjectId = ctx.getOwnerSubjectId(req);
        if (!ARTIFACT_ID_RE.test(artifactId)) {
          ctx.pdppError(res, 404, "manual_upload_artifact_not_found", `Upload artifact '${artifactId}' was not found.`);
          return;
        }
        const artifact = await ctx.createRequestManualUploadArtifactStore().get(ownerScope(ownerSubjectId), artifactId);
        if (!artifact || artifact.ownerSubjectId !== ownerSubjectId) {
          ctx.pdppError(res, 404, "manual_upload_artifact_not_found", `Upload artifact '${artifactId}' was not found.`);
          return;
        }
        res.status(200).json(publicArtifact(artifact));
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

function mountPostStagedArtifact(app: AppLike, ctx: MountRefManualUploadDraftConnectionContext): void {
  app.post(
    "/_ref/connectors/:connectorId/manual-upload-staged-artifact",
    { bodyLimit: manualUploadMaxBytes() },
    ctx.requireOwnerSession,
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: this route coordinates streaming upload, owner target validation, staging, and async validation handoff in one request boundary.
    async (req: RouteRequest, res: RouteResponse) => {
      const rawConnectorId = decodeURIComponent(req.params.connectorId as string);
      const connectorId = ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId;
      let ownerSubjectId: string | null = null;
      let staging: StagingClaim | null = null;
      let maxFileBytesForError: number | null = null;
      try {
        ownerSubjectId = ctx.getOwnerSubjectId(req);
        const manifest = await resolveManualUploadConnectorManifest(ctx, connectorId);
        const setup = await requireManualUploadSetup(ctx, req, res, {
          connectorId,
          manifest,
          ownerSubjectId,
        });
        if (!setup) {
          return;
        }
        maxFileBytesForError = setup.validation?.maxFileBytes ?? null;
        if (req.is?.(MANUAL_UPLOAD_STREAM_CONTENT_TYPE) === false) {
          await rejectManualUploadRequest(ctx, req, res, {
            connectorId,
            errorCode: "manual_upload_stream_required",
            httpStatus: 415,
            message: `Use Content-Type: ${MANUAL_UPLOAD_STREAM_CONTENT_TYPE} for staged manual uploads.`,
            ownerSubjectId,
            param: "content-type",
          });
          return;
        }

        const fileName = normalizeFileName(firstQueryValue(req.query?.file_name));
        if (!fileName) {
          await rejectManualUploadRequest(ctx, req, res, {
            connectorId,
            errorCode: "import_file_name_rejected",
            httpStatus: 400,
            message: "A safe import file name is required.",
            ownerSubjectId,
            param: "file_name",
          });
          return;
        }
        if (!fileNameIsAccepted(fileName, setup.acceptedFileNames, setup.acceptedFileExtensions)) {
          await rejectManualUploadRequest(ctx, req, res, {
            connectorId,
            errorCode: "import_file_name_rejected",
            httpStatus: 400,
            message: acceptedFileMessage(fileName, setup.acceptedFileNames, setup.acceptedFileExtensions),
            ownerSubjectId,
            param: "file_name",
          });
          return;
        }

        const rawDisplayName = firstQueryValue(req.query?.display_name);
        const targetConnectionId = optionalConnectionId(req);
        let targetConnection: ConnectorInstance | null = null;
        if (targetConnectionId) {
          targetConnection = await resolveManualUploadTargetConnection(ctx, req, res, {
            connectorId,
            operation: "create",
            ownerSubjectId,
            store: ctx.createRequestConnectorInstanceStore(),
            targetConnectionId,
          });
        }
        if (targetConnectionId && !targetConnection) {
          return;
        }

        staging = await claimManualUploadStaging(ctx, {
          connectorId,
          fileName,
          ownerSubjectId,
          connectorInstanceId: targetConnection?.connectorInstanceId ?? null,
        });
        const { artifactId, stagingPath } = staging;
        const written = await writeUploadBodyToPath(req.body, stagingPath, setup.validation?.maxFileBytes ?? null);
        const artifact = await ctx.createRequestManualUploadArtifactStore().update(staging.scope, artifactId, {
          artifactSha256: written.sha256,
          fileSizeBytes: written.fileSizeBytes,
        });
        if (!artifact) {
          throw new Error("Could not finish staging the upload.");
        }

        const validationTask = new Promise<void>((resolve, reject) => {
          setImmediate(() => {
            validateAndStageArtifact(ctx, {
              artifactId,
              connectorId,
              deferPublication: firstQueryValue(req.query?.defer_publication) === "true",
              displayNameRaw: rawDisplayName,
              fileName,
              manifest,
              ownerSubjectId: ownerSubjectId as string,
              setup,
              targetConnectionId,
            }).then(resolve, reject);
          });
        });
        // Keep the original promise available to lifecycle owners, including tests.
        // The observer can report rejection even though the HTTP response is already 202.
        staging = null;
        validationTask.catch(() => undefined);
        ctx.onManualUploadValidationTask?.(validationTask, artifactId);

        await emitManualUploadAudit(ctx, req, res, {
          // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
          connectionId: targetConnection?.connectorInstanceId ?? null,
          connectorId,
          operation: "create",
          outcome: "succeeded",
          ownerSubjectId,
        });
        res.status(202).json(publicArtifact(artifact));
      } catch (err) {
        if (staging) await discardStagingClaim(ctx, staging);
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        if ((err as { code?: unknown })?.code === "manual_upload_too_large" && ownerSubjectId) {
          await rejectManualUploadRequest(ctx, req, res, {
            connectorId,
            errorCode: "import_file_too_large",
            httpStatus: 413,
            message: maxFileBytesForError
              ? `This connector accepts browser uploads up to ${maxFileBytesForError} bytes.`
              : "This import file is too large.",
            ownerSubjectId,
            param: "import_file",
          });
          return;
        }
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        if ((err as { code?: unknown })?.code === "import_file_required" && ownerSubjectId) {
          await rejectManualUploadRequest(ctx, req, res, {
            connectorId,
            errorCode: "import_file_required",
            httpStatus: 400,
            message: "A non-empty import file body must be provided.",
            ownerSubjectId,
            param: "import_file",
          });
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );
}

function mountPostManualImportSet(app: AppLike, ctx: MountRefManualUploadDraftConnectionContext): void {
  app.post(
    "/_ref/connectors/:connectorId/manual-upload-set",
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse): Promise<void> => {
      const rawConnectorId = decodeURIComponent(req.params.connectorId as string);
      const connectorId = ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId;
      const ownerSubjectId = ctx.getOwnerSubjectId(req);
      if (req.is?.("application/json") === false) {
        ctx.pdppError(res, 415, "manual_upload_invalid_set", "Choose the files again.");
        return;
      }
      const body = req.body as { artifact_ids?: unknown; discard?: unknown } | null;
      const ids = body?.artifact_ids;
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > MAX_MANUAL_IMPORT_FILES ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => typeof id !== "string" || !ARTIFACT_ID_RE.test(id))
      ) {
        ctx.pdppError(res, 400, "manual_upload_invalid_set", "Choose the export file again.");
        return;
      }
      const artifactStore = ctx.createRequestManualUploadArtifactStore();
      const scope = ownerScope(ownerSubjectId);
      const pending: ManualUploadArtifact[] = [];
      const locked: ManualUploadArtifact[] = [];
      const cleanUnpublished = () =>
        Promise.all(
          locked.splice(0).map(async (artifact) => {
            const current = await artifactStore.get(scope, artifact.artifactId);
            if (current?.status === "validating")
              await artifactStore.update(scope, artifact.artifactId, { status: "failed" });
            await removeStagingArtifact(artifact.stagingPath);
          })
        );
      try {
        const artifacts = await Promise.all(ids.map((id: string) => artifactStore.get(scope, id)));
        for (const artifact of artifacts) {
          if (
            artifact &&
            artifact.ownerSubjectId === ownerSubjectId &&
            artifact.connectorId === connectorId &&
            (artifact.status === "staged" || artifact.status === "failed") &&
            !artifact.finalPath
          ) {
            pending.push(artifact);
          }
        }
        if (pending.length !== ids.length) {
          ctx.pdppError(res, 404, "manual_upload_artifact_not_found", "Choose the files again.");
          return;
        }
        for (const artifact of pending.sort((a, b) => a.artifactId.localeCompare(b.artifactId))) {
          if (artifact.status !== "staged") continue;
          // Acquire in a stable order. A replay or overlapping set cannot remove the winner's bytes.
          // biome-ignore lint/performance/noAwaitInLoops: the lock order must stay deterministic.
          if (!(await artifactStore.claimStagedForSet(scope, artifact.artifactId, currentBootEpochId()))) {
            ctx.pdppError(res, 409, "import_file_duplicate", "These files were already uploaded.");
            return;
          }
          locked.push(artifact);
        }
        if (body?.discard === true) {
          await cleanUnpublished();
          res.status(200).json({ discarded: true });
          return;
        }
        const manifest = await resolveManualUploadConnectorManifest(ctx, connectorId);
        const setup = await requireManualUploadSetup(ctx, req, res, { connectorId, manifest, ownerSubjectId });
        if (!setup) return;
        if (pending.length > 1) {
          await cleanUnpublished();
          ctx.pdppError(
            res, 400, "manual_upload_invalid_set",
            manualUploadSingleFileMessage(displayNameForConnector(connectorId, manifest))
          );
          return;
        }
        const failed = pending.find((artifact) => artifact.status === "failed");
        if (failed) {
          await cleanUnpublished();
          const error = failed.error as { code?: string; message?: string } | null;
          ctx.pdppError(
            res,
            400,
            error?.code ?? "manual_upload_invalid_set",
            error?.message ?? "Choose a different export."
          );
          return;
        }

        const targetConnectionId = optionalConnectionId(req);
        if (pending.some((artifact) => (artifact.connectorInstanceId ?? null) !== targetConnectionId)) {
          ctx.pdppError(res, 400, "manual_upload_invalid_set", "Choose the files again for this source.");
          return;
        }
        const result = await publishManualImportSet(
          ctx,
          {
            connectorId,
            ownerSubjectId,
            manifest,
            setup,
            targetConnectionId,
            displayNameRaw: firstQueryValue(req.query?.display_name),
          },
          pending
        );
        await cleanUnpublished();
        if (result.duplicate && !result.connectionId) {
          ctx.pdppError(res, 409, "import_file_duplicate", "These files were already uploaded.");
          return;
        }
        res.status(result.duplicate ? 200 : 201).json({
          connection_id: result.connectionId,
          import_set_id: result.batchId,
          duplicate: result.duplicate,
          already_imported: result.alreadyImported,
        });
      } catch (err) {
        ctx.handleError(res, err);
      } finally {
        await cleanUnpublished();
      }
    }
  );
}

function mountPostDraftConnection(app: AppLike, ctx: MountRefManualUploadDraftConnectionContext): void {
  app.post(
    "/_ref/connectors/:connectorId/manual-upload-draft-connection",
    { bodyLimit: manualUploadMaxBytes() },
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      const rawConnectorId = decodeURIComponent(req.params.connectorId as string);
      const connectorId = ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId;
      let ownerSubjectId: string | null = null;
      let staging: StagingClaim | null = null;
      try {
        ownerSubjectId = ctx.getOwnerSubjectId(req);
        const manifest = await resolveManualUploadConnectorManifest(ctx, connectorId);
        const setup = await requireManualUploadSetup(ctx, req, res, {
          connectorId,
          manifest,
          ownerSubjectId,
        });
        if (!setup) {
          return;
        }
        if (req.is?.(MANUAL_UPLOAD_STREAM_CONTENT_TYPE) === false) {
          await rejectManualUploadRequest(ctx, req, res, {
            connectorId,
            errorCode: "manual_upload_stream_required",
            httpStatus: 415,
            message: `Use Content-Type: ${MANUAL_UPLOAD_STREAM_CONTENT_TYPE} for manual uploads.`,
            ownerSubjectId,
            param: "content-type",
          });
          return;
        }
        const upload = await stageAcceptedUpload(ctx, req, res, { connectorId, ownerSubjectId, setup });
        if (!upload) {
          return;
        }
        staging = upload;

        const displayName = requestedOrSuggestedDisplayName(
          req,
          upload.validation,
          displayNameForConnector(connectorId, manifest)
        );
        const targetConnectionId = optionalConnectionId(req);
        const target = targetConnectionId
          ? await resolveManualUploadTargetConnection(ctx, req, res, {
              connectorId,
              ownerSubjectId,
              operation: "create",
              targetConnectionId,
              store: ctx.createRequestConnectorInstanceStore(),
            })
          : null;
        if (targetConnectionId && !target) return;

        const result = await publishManualImportSet(
          ctx,
          {
            connectorId,
            ownerSubjectId,
            manifest,
            setup,
            targetConnectionId,
            displayNameRaw: displayName,
          },
          [
            {
              artifactSha256: upload.sha256,
              fileName: upload.fileName,
              stagingPath: upload.stagingPath,
              validation: upload.validation,
            },
          ]
        );
        const connectionId = result.connectionId;
        if (result.duplicate && !connectionId) {
          ctx.pdppError(res, 409, "import_file_duplicate", "This file was already uploaded.");
          return;
        }
        if (!connectionId) throw new Error("The import did not return a source.");
        const batch = await ctx.createRequestAcquisitionBatchStore().get(ownerScope(ownerSubjectId), result.batchId);
        await emitManualUploadAudit(ctx, req, res, {
          connectionId,
          connectorId,
          operation: "create",
          outcome: "succeeded",
          ownerSubjectId,
        });
        res.status(result.duplicate ? 200 : 201).json({
          already_imported: result.alreadyImported,
          batch_id: result.batchId,
          connection_id: connectionId,
          connector_id: connectorId,
          connector_instance_id: connectionId,
          display_name: target?.displayName ?? displayName,
          next_step: result.duplicate
            ? {
                kind: "show_status",
                method: "GET",
                url: `/_ref/connections/${encodeURIComponent(connectionId)}/setup-status`,
              }
            : {
                kind: "run_connection",
                method: "POST",
                body: { run_admission: "setup", import_set_id: result.batchId },
                url: `/_ref/connections/${encodeURIComponent(connectionId)}/run`,
              },
          object: result.duplicate ? "manual_upload_known_artifact" : "manual_upload_draft_connection",
          receipt: batch ? publicBatchReceipt(batch) : null,
          status: result.duplicate ? batch?.status : (target?.status ?? "draft"),
          uploaded_file_name: upload.fileName,
          validation:
            result.duplicate && upload.validation ? { ...upload.validation, status: "duplicate" } : upload.validation,
        });
      } catch (err) {
        ctx.handleError(res, err);
      } finally {
        if (staging) {
          await discardStagingClaim(ctx, staging);
        }
      }
    }
  );
}

function fileNameIsAccepted(
  fileName: string,
  acceptedNames: readonly string[],
  acceptedExtensions: readonly string[]
): boolean {
  const lower = fileName.toLowerCase();
  if (acceptedNames.length > 0 && new Set(acceptedNames.map((value) => value.toLowerCase())).has(lower)) {
    return true;
  }
  if (acceptedExtensions.length > 0 && acceptedExtensions.some((ext) => lower.endsWith(ext.toLowerCase()))) {
    return true;
  }
  return acceptedNames.length === 0 && acceptedExtensions.length === 0;
}

function acceptedFileMessage(
  fileName: string,
  acceptedNames: readonly string[],
  acceptedExtensions: readonly string[]
): string {
  const accepted = [
    ...acceptedNames,
    ...acceptedExtensions.map((extension) => `*${extension.startsWith(".") ? extension : `.${extension}`}`),
  ];
  return accepted.length > 0
    ? `File name '${fileName}' is not accepted. Expected: ${accepted.join(", ")}.`
    : `File name '${fileName}' is not accepted.`;
}

function parsedCountFromValidation(validation: ManualUploadValidationResult): number | null {
  if ("estimated_records" in validation && typeof validation.estimated_records === "number") {
    return validation.estimated_records;
  }
  if ("estimated_points" in validation && "estimated_segments" in validation) {
    return validation.estimated_points + validation.estimated_segments;
  }
  return null;
}

function receiptFromValidation(
  validation: ManualUploadValidationResult,
  uploadedFileName: string
): Record<string, unknown> {
  return {
    date_range: validation.date_range,
    detected_format: validation.detected_format,
    parsed_count: parsedCountFromValidation(validation),
    status: validation.status,
    uploaded_file_name: uploadedFileName,
    ...("estimated_points" in validation
      ? {
          estimated_points: validation.estimated_points,
          estimated_segments: validation.estimated_segments,
        }
      : {}),
    ...("estimated_messages" in validation
      ? {
          estimated_attachments: validation.estimated_attachments,
          estimated_chats: validation.estimated_chats,
          estimated_messages: validation.estimated_messages,
          estimated_participants: validation.estimated_participants,
        }
      : {}),
    ...("source_identity" in validation ? { source_identity: validation.source_identity } : {}),
  };
}

function publicBatchReceipt(batch: AcquisitionBatch): Record<string, unknown> {
  return {
    accepted_count: batch.acceptedCount ?? null,
    acquisition_method: "owner_artifact",
    batch_id: batch.batchId,
    date_range: {
      end: batch.eventTimeEnd ?? null,
      start: batch.eventTimeStart ?? null,
    },
    detected_format: batch.sourceFormat ?? null,
    duplicate_count: batch.duplicateCount ?? null,
    failed_count: batch.failedCount ?? null,
    media_coverage: batch.mediaCoverage ?? null,
    parsed_count: batch.parsedCount ?? null,
    skipped_count: batch.skippedCount ?? null,
    status: batch.status,
    uploaded_file_name: batch.uploadedFileName ?? null,
    warnings: batch.warnings ?? [],
  };
}

function firstQueryValue(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    return value[0];
  }
  return null;
}

function bodyAsBuffer(body: unknown): Buffer | null {
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (typeof body === "string" && body.length > 0) {
    return Buffer.from(body, "binary");
  }
  return null;
}

function normalizeFileName(raw: string | null | undefined): string | null {
  if (!raw || PATH_SEP_RE.test(raw) || /[\x00-\x1f\x7f:]/.test(raw)) {
    return null;
  }
  return raw.trim().length > 0 && raw !== "." && raw !== ".." ? raw : null;
}

function safePathSegment(raw: string): string {
  const segment = raw.replace(UNSAFE_FILENAME_CHARS_RE, "_").replace(PATH_SEP_RE, "_").trim();
  return segment.length > 0 ? segment : "connector";
}

/** This process's boot epoch, identifying the owner of any in-flight upload
 *  it starts. Null before the controller singleton stamps an epoch (and in
 *  tests that never boot one), which the sweep reads as "no live owner to
 *  protect", making every in-flight row eligible. */
function currentBootEpochId(): string | null {
  return getCurrentBootEpoch()?.boot_epoch ?? null;
}

/**
 * Crash/restart recovery (H5): terminalizes manual-upload artifacts left
 * stuck at `uploaded` or `validating` by a process that died mid-upload or
 * mid-validation (crash, OOM, `kill -9`, an unclean deploy restart) --
 * without this sweep, such a row sits in a non-terminal status FOREVER
 * (nothing else ever revisits it), and its staged file sits on disk
 * forever too, since only a completing validateAndStageArtifact call ever
 * cleans up staging.
 *
 * Mirrors reconcileOrphanedRunsAtBoot's shape (terminalize orphaned
 * in-flight state from a prior process incarnation, once, at startup,
 * before routes accept traffic) but is deliberately simpler: manual-upload
 * artifacts have no distributed run-tracking/spine-event coordination to
 * replay, just a DB row plus a staged file, so a single query + a bounded
 * per-row cleanup loop is the whole mechanism.
 *
 * Multi-process safety: `listInFlightNotOwnedByEpoch` alone is a read, not
 * a lease -- two server processes booting concurrently against the same DB
 * (or one process re-running this sweep) would both list the SAME orphaned
 * row and both blindly `update(...)` it, an unconditional write race with
 * no winner/loser distinction (whichever update lands last wins, but both
 * think they own the cleanup, and both would attempt
 * `removeStagingArtifact` on the same path -- harmless since it's
 * idempotent, but the DOUBLE-CLAIM itself is the actual defect: nothing
 * before this fix prevented it). `claimForSweep` closes this with an
 * atomic compare-and-swap UPDATE (`WHERE artifact_id = ? AND status IN
 * (in-flight) AND owner_epoch is not the current epoch`, executed by the
 * SAME primitive every other conditional row transition in this codebase
 * already uses -- a WHERE-guarded UPDATE, checked by affected-row-count)
 * that also stamps `owner_epoch` to THIS process's epoch on a win. Only
 * the process whose UPDATE actually matched (returns true) proceeds to
 * terminalize + clean up that row; a process that loses the race (0 rows
 * affected, because a sibling already claimed it and stamped its own
 * epoch) skips it entirely rather than re-terminalizing or re-deleting.
 * The owner epoch never decides ownership by itself -- it only decides
 * which rows are ELIGIBLE to be claimed; the claim itself is what decides
 * who owns the cleanup.
 *
 * Why the owner epoch and not a wall-clock age: eligibility has to answer
 * "can any live process still finish this row?", and a duration is only a
 * guess at that. A 10-minute cutoff (what this used to use) is wrong in
 * both directions -- it sweeps a genuinely live upload that merely took
 * longer than the guess, failing it out from under a running validation,
 * and it leaves a genuinely dead one sitting non-terminal until the guess
 * elapses. The epoch is exact rather than approximate: an in-flight
 * artifact whose `owner_epoch` is not the current one is provably
 * orphaned, because the process that could have finished it is by
 * definition gone. Conversely, rows this process creates while it is
 * running carry the CURRENT epoch and are therefore never swept -- they
 * are live, and excluding them is the whole point. The old window only
 * approximated that exclusion. A NULL `owner_epoch` (a row written before
 * the column existed) is treated as orphaned: no live process claims it.
 *
 * The age-based sweep handles old directories with no claim, including
 * leftovers from servers that used to create files before claiming them.
 */
export async function reconcileAbandonedManualUploadArtifactsAtBoot(
  system: SystemScope,
  ctx: Pick<MountRefManualUploadDraftConnectionContext, "createRequestManualUploadArtifactStore" | "now">,
  options: { ownerEpoch?: string | null } = {}
): Promise<{ swept: number }> {
  const currentEpoch = options.ownerEpoch === undefined ? currentBootEpochId() : options.ownerEpoch;
  const nowIso = ctx.now ? ctx.now() : new Date().toISOString();
  const artifactStore = ctx.createRequestManualUploadArtifactStore();
  const stuck = await artifactStore.listInFlightNotOwnedByEpoch(system, currentEpoch);
  let swept = 0;
  for (const artifact of stuck) {
    // biome-ignore lint/performance/noAwaitInLoops: bounded, infrequent (startup-only) sweep; sequential updates keep each artifact's DB+disk cleanup atomic relative to the next.
    const claimed = await artifactStore.claimForSweep(system, artifact.artifactId, currentEpoch, nowIso);
    if (!claimed) {
      // Lost the race to a concurrent sweeper (another process, or a
      // second boot-time call): that owner is responsible for this row's
      // terminalization and staging cleanup now.
      continue;
    }
    // biome-ignore lint/performance/noAwaitInLoops: see above.
    await artifactStore.update(personScopeForConnectionOwner(system, artifact.ownerSubjectId), artifact.artifactId, {
      error: {
        code: "manual_upload_interrupted",
        message: "This import was interrupted by a server restart. Upload the file again to retry.",
      },
      status: "failed",
    });
    // biome-ignore lint/performance/noAwaitInLoops: see above.
    await removeStagingArtifact(artifact.stagingPath);
    swept += 1;
  }
  return { swept };
}

export function mountRefManualUploadDraftConnection(
  app: AppLike,
  ctx: MountRefManualUploadDraftConnectionContext
): void {
  mountGetSetup(app, ctx);
  mountGetStagedArtifact(app, ctx);
  mountPostStagedArtifact(app, ctx);
  mountPostManualImportSet(app, ctx);
  mountPostValidationPreview(app, ctx);
  mountPostDraftConnection(app, ctx);
}
