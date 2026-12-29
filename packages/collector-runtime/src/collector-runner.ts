// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Local collector runner.
 *
 * Generalizes the local device exporter pattern: pair with a provider via
 * device-scoped enrollment, advertise runtime capabilities, run a connector
 * through the existing connector runtime, and upload records/blobs/run-events
 * through the device-scoped ingest routes.
 *
 * Spec: openspec/changes/introduce-local-collector-runner
 *
 * Boundary: this is reference/control-plane behavior. The Resource Server
 * stays read/query-only. Collector enrollment, heartbeat, ingest, and
 * diagnostics flow through the device-exporter scoped routes already
 * declared in `reference-implementation/server/index.js`.
 *
 * Capability gate: every collector run starts with a placement decision
 * against the COLLECTOR_RUNTIME_CAPABILITIES profile. Connectors whose
 * required bindings are not advertised by the collector runtime fail
 * before spawn with a typed `RuntimeCapabilityMismatchError` — see
 * `runtime-capabilities.ts`.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { EmittedMessage, RunCoverageVerdict, StartMessage, StreamScope } from "@pdpp/connector-protocol";
import {
  COLLECTION_PROFILE_VERSIONS,
  CONDITIONAL_RECORDS_CAPABILITY,
  collectionProfileDeclarationError,
  JsonlLineReader,
  OBSERVATION_CAPABILITY,
  RUN_COVERAGE_V1_CAPABILITY,
  stringifyForJsonl,
  validateHostBlobMessage,
  validateStreamEvidenceCounts,
} from "@pdpp/connector-protocol";
import { buildAgentVersion } from "./collector-build-info.ts";
import type { CollectorObservation } from "./collector-observation.ts";
import {
  assertCollectorDoneStatus,
  createCollectorObservation,
  MISSING_COLLECTOR_DONE,
} from "./collector-observation.ts";
import type { CollectorRunLock } from "./collector-run-lock.ts";
import { acquireCollectorRunLock } from "./collector-run-lock.ts";
import { compareStrings } from "./compare-strings.ts";
import type { BlobUploadPayload } from "./local-device-blob-capture.ts";
import { isBlobUploadPayload, isOptionalBlobJsonPointer } from "./local-device-blob-capture.ts";
import type { LocalDeviceBlobSpool } from "./local-device-blob-spool.ts";
import { LocalDeviceBlobSpoolMissingError, LocalDeviceBlobSpoolUnreadableError } from "./local-device-blob-spool.ts";
import type {
  EnrollmentExchangeResponse,
  HeartbeatLastError,
  HeartbeatOutboxDiagnostics,
  HeartbeatReadingDiagnostics,
  SourceInstanceStateResponse,
  TerminalCollectionFact,
  TerminalCoverageFact,
  TerminalRunCommitRequest,
} from "./local-device-client.ts";
import {
  LocalDeviceClient,
  LocalDeviceHttpError,
  LocalDeviceReceiptValidationError,
  LocalDeviceRequestTimeoutError,
} from "./local-device-client.ts";
import type { LocalDeviceRecordEnvelope } from "./local-device-envelope.ts";
import {
  buildLocalDeviceIngestBatchRequest,
  buildLocalDeviceRecordEnvelope,
  canonicalRecordKey,
  hashCanonicalJson,
  ingestWireRecord,
  isConditionalRecord,
  recordConditions,
  recordDeliveryDigests,
} from "./local-device-envelope.ts";
import { migrateLegacyConnectorIdSpelling } from "./local-device-legacy-connector-id.ts";
import type {
  DeliveryDestination,
  LocalDeviceOutboxItem,
  LocalDeviceOutboxSummary,
  RunStartPlace,
  TerminalRunAck,
} from "./local-device-outbox.ts";
import { buildLocalDeviceOutboxId, LocalDeviceOutbox, SERVER_PAUSE_MARK } from "./local-device-outbox.ts";
import { LocalObservationStoreError } from "./observation-store.ts";
import type { IngestRequestLimits } from "./record-batch-send.ts";
import {
  DEFAULT_INGEST_REQUEST_LIMITS,
  RecordsHeldBackError,
  requestBytes,
  sendRecordBatch,
} from "./record-batch-send.ts";
import { resolveConnectorCommand } from "./resolve-tsx-binary.ts";
import type { ConnectorPlacementInput, RuntimeBindingName } from "./runtime-capabilities.ts";
import { assertPlacementOrThrow, COLLECTOR_RUNTIME_CAPABILITIES } from "./runtime-capabilities.ts";
import type { StateChangesPart } from "./state-changes.ts";
import {
  canSendAsOperations,
  packStateOperations,
  STATE_CHANGES_CAPABILITY,
  stateDifference,
} from "./state-changes.ts";

/**
 * Build-derived agent version reported on every heartbeat this runner emits,
 * resolved once at module load. Populates `device_exporters.agent_version` so an
 * owner can see which collector build a host is running — and catch stale-build
 * drift — without inspecting `dist/` mtimes on the machine. A built artifact
 * reports its real revision; an unbuilt source/`tsx` run reports `…+source`.
 * Redaction-safe: a version string plus a short revision token, never a path or
 * secret. See `collector-build-info.ts`.
 */
const COLLECTOR_AGENT_VERSION = buildAgentVersion();

/**
 * Maximum stderr bytes retained from a connector child before the runner
 * truncates and notes the drop. Connector failures should surface in the
 * exit-code error message; large local backfills can otherwise emit
 * progress logs that would balloon the runner's heap before the child
 * exits. 256 KiB keeps a meaningful tail without becoming a memory risk.
 */
export const COLLECTOR_STDERR_MAX_BYTES = 256 * 1024;

const COLLECTOR_GAP_DETAILS_MAX_CHARS = 300;

const OBSERVATION_TYPE_TEXT_RE = /"type"\s*:\s*"OBSERVATION"/u;
const MANIFEST_FINGERPRINT_RE = /^[a-f0-9]{64}$/u;
const ARTIFACT_DIGEST_RE = /^sha256:[a-f0-9]{64}$/u;
const KEYED_SECRET_RE =
  // biome-ignore lint/style/useUnicodeRegex: Preserve ASCII word boundaries and case folding for existing input.
  /\b(?<marker>authorization|bearer|token|password|passwd|cookie|secret|otp|api[_-]?key)\b\s*[:=]\s*["']?[^"',\s}]+/gi;
const OTP_RE = /\b\d{6}\b/gu;
const LONG_OPAQUE_RE = /\b[A-Za-z0-9_-]{24,}\b/gu;
const CONNECTOR_PROTOCOL_DEBUG_DIR_ENV = "PDPP_DEBUG_CONNECTOR_PROTOCOL_DIR";
/**
 * Matches the REDACTED, PERSISTED `last_error` text a dead-letter row was
 * already written with — the only place this regex may still be used. Once a
 * row is dead-lettered, `failOutboxItem`'s sanitized message string is all
 * that survives in SQLite; there is no structured status/code left to
 * inspect, so `requeueTransientLocalDeviceDeadLetters` (the next-run
 * self-heal path, driven by {@link LocalDeviceOutbox.requeueDeadLetters})
 * has no choice but to pattern-match the legacy persisted prose. A LIVE
 * failure (still holding its original `Error` instance) must classify via
 * {@link classifyLocalDeviceFailure} instead — see the note there for why
 * prose-matching a live error is the wrong layer.
 */
const TRANSIENT_LOCAL_DEVICE_DEAD_LETTER_CLASS_RE =
  // biome-ignore lint/style/useUnicodeRegex: Preserve ASCII word boundaries and case folding for existing input.
  /^(?:local device request failed: (?:408|429|5\d\d)(?:\b|$)|local device request timed out after\b|fetch failed\b|ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND)/i;

/**
 * Stored refusals of a source that was not active (see
 * {@link isInactiveSourceRefusal}). Rows that an earlier version set aside for
 * this reason go out again on the first run whose check-in the server accepts,
 * because only then is the source back.
 */
const INACTIVE_SOURCE_DEAD_LETTER_CLASS_RE =
  /^local device request failed: 403 permission_error param=source_instance_id(?:\s|$)/u;

/**
 * True when the server refused because the person removed or paused the source.
 * The batch itself is good and goes out when the source is back. A refused
 * device sign-in is a 403 too, but names no `source_instance_id`.
 */
function isInactiveSourceRefusal(error: unknown): error is LocalDeviceHttpError {
  return (
    error instanceof LocalDeviceHttpError &&
    error.status === 403 &&
    error.code === "permission_error" &&
    error.param === "source_instance_id"
  );
}

/**
 * Transport-level error codes that indicate the request never reached (or
 * never got a response from) the server — the same vocabulary
 * `describeThrownTransportError` (`http-retry.ts`) documents: Node's
 * `fetch` reports every connect/DNS/reset/timeout fault as a contentless
 * `TypeError: fetch failed` and puts the real fault on `.cause.code`.
 * Structured, not prose — matched against `.code`, never `.message`.
 */
const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/**
 * Classify a LIVE (still-thrown) local-device failure as explicit-transient
 * using structured fields only — never the error's message text.
 *
 * `failOutboxItem` previously ran `TRANSIENT_LOCAL_DEVICE_DEAD_LETTER_CLASS_RE`
 * against the same sanitized message it was about to persist. That is
 * brittle in both directions: (1) a connector or proxy that folds an
 * unrelated string containing "503" or "ETIMEDOUT" into an error message
 * would be misclassified as transient even though nothing structured says
 * so, and (2) `LocalDeviceHttpError` already carries a typed `status`
 * (`408`/`429`/`5xx`) and `LocalDeviceRequestTimeoutError` is its own typed
 * class — re-deriving that from prose throws away information the error
 * object already has. This function reads only typed fields:
 * `LocalDeviceHttpError.status`, `LocalDeviceRequestTimeoutError`'s type
 * itself, and a bounded walk of `.cause.code` for network-transport faults
 * (mirroring `describeThrownTransportError`'s walk). It does NOT match on
 * `error.message`/`error.code` string content and does NOT broaden to any
 * error type outside these three structured shapes — an unrecognized error
 * (including a network error whose `.cause` lacks a known `.code`) is
 * classified non-transient, so it still exhausts `maxAttempts` and
 * dead-letters rather than retrying forever.
 */
function classifyLocalDeviceFailure(error: unknown): boolean {
  if (error instanceof LocalDeviceHttpError) {
    return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status < 600);
  }
  if (error instanceof LocalDeviceRequestTimeoutError) {
    return true;
  }
  let cause: unknown = error instanceof Error ? error.cause : null;
  for (let depth = 0; depth < 3 && cause instanceof Error; depth += 1) {
    const { code } = cause as Error & { code?: unknown };
    if (typeof code === "string" && TRANSIENT_NETWORK_ERROR_CODES.has(code)) {
      return true;
    }
    ({ cause } = cause);
  }
  return false;
}

/**
 * Default policy bounds for durable outbox drains. These are intentionally
 * conservative; callers may override via `CollectorRunConfig.outboxPolicy`.
 *
 * - `leaseMs`: how long a claimed row stays leased before
 *   `recoverExpiredLeases` reclaims it. Must exceed worst-case ingest RTT.
 * - `drainBatchSize`: rows claimed per drain iteration.
 * - `maxDrainIterations`: hard ceiling so a single runner invocation can
 *   never spin forever on a poisoned outbox; remaining work surfaces via
 *   heartbeat and the next invocation continues.
 * - `maxDrainDurationMs`: wall-clock budget for a single drain pass.
 *   When exceeded, the drain stops cleanly between iterations and the
 *   remaining ready rows surface via the next runner invocation. Combined
 *   with `maxDrainIterations` this prevents a poisoned-but-fast outbox
 *   from monopolizing a runner invocation.
 * - `maxRunDurationMs`: how long one runner invocation goes on sending while
 *   much is waiting. Up to this limit a drain continues past
 *   `maxDrainDurationMs` and `maxDrainIterations` for as long as the server
 *   keeps taking work; both then count from the last row it took. Ten minutes,
 *   because the documented systemd unit ends a run after 15
 *   (`TimeoutStartSec=900`): when the limit falls just before a scan, the two
 *   drains after the scan still have their usual two minutes each, 14 in all.
 *   Without it, no drain outlasts `maxDrainDurationMs`.
 * - `retryBackoffMs`: bounded backoff base; per-attempt grows linearly.
 * - `maxAttempts`: after this many failed attempts, the row dead-letters
 *   so it stops occupying drain bandwidth. Does not apply to an error the
 *   server explicitly marked retryable (see `maxRetryAfterMs`) — those stay
 *   durably `ready`/backed-off instead of consuming this terminal budget,
 *   because the server already told the client authoritatively to retry.
 *   A refusal because the source was removed or paused does not count either:
 *   the drain ends, and the row waits for the source to come back.
 * - `maxRetryAfterMs`: ceiling on how long a single explicit-retryable
 *   failure (`device_ingest_retryable`/408/429/5xx/timeout — see
 *   `TRANSIENT_LOCAL_DEVICE_DEAD_LETTER_CLASS_RE`) is allowed to back off
 *   before the next attempt, honoring the server's `Retry-After` up to this
 *   bound. Keeps a large or malicious `Retry-After` from stalling the row
 *   past one drain's `maxDrainDurationMs` budget indefinitely.
 * - `maxQueueDepth`: ceiling on pending-or-retrying outbox depth per
 *   source instance. When pending work crosses this ceiling the runner
 *   skips spawning a new connector child and surfaces an honest
 *   `blocked` heartbeat instead of growing the backlog further. The
 *   already-pending work continues to drain on subsequent invocations.
 * - `maxEnqueuedBatchesPerRun`: how much of a long history one invocation
 *   takes. After this many record batches with a record the server has not
 *   had before, the runner stops the child, records a retryable policy-budget
 *   gap, drains already-queued work, and refuses to commit checkpoint state
 *   for the interrupted scan. The next invocation scans from the same
 *   position and passes by what was delivered, so it sends the next part.
 *   Batches with only changed records do not end the scan: some records change
 *   in every run and would use up the limit each time. They are sent during
 *   the scan instead, so no more than this many batches wait in the queue.
 */
export interface CollectorOutboxPolicy {
  drainBatchSize: number;
  leaseMs: number;
  maxAttempts: number;
  maxDrainDurationMs: number;
  maxDrainIterations: number;
  maxEnqueuedBatchesPerRun: number;
  maxQueueDepth: number;
  maxRetryAfterMs: number;
  maxRunDurationMs?: number;
  /** Above this size, the saved place of the streams goes out in messages of its own. The server takes 50 MB at most. */
  maxStateMessageBytes?: number;
  retryBackoffMs: number;
}

function resolveCollectorOutboxPolicy(overrides: Partial<CollectorOutboxPolicy> = {}): CollectorOutboxPolicy {
  const policy = { ...DEFAULT_COLLECTOR_OUTBOX_POLICY };
  const configured = process.env.PDPP_COLLECTOR_MAX_ENQUEUED_BATCHES_PER_RUN;
  if (configured !== undefined) {
    const cap = parseNonNegativeInt(configured);
    if (cap === null || cap === 0) {
      throw new RangeError("PDPP_COLLECTOR_MAX_ENQUEUED_BATCHES_PER_RUN must be a positive integer");
    }
    policy.maxEnqueuedBatchesPerRun = cap;
  }
  return { ...policy, ...overrides };
}

export const DEFAULT_COLLECTOR_OUTBOX_POLICY: Readonly<CollectorOutboxPolicy> = Object.freeze({
  drainBatchSize: 4,
  leaseMs: 300_000,
  maxAttempts: 5,
  maxDrainDurationMs: 120_000,
  maxDrainIterations: 256,
  maxEnqueuedBatchesPerRun: 10_000,
  maxQueueDepth: 10_000,
  maxRetryAfterMs: 60_000,
  maxRunDurationMs: 600_000,
  maxStateMessageBytes: 32_000_000,
  retryBackoffMs: 30_000,
});

/**
 * Run-time bound on retained acknowledged (`succeeded`) outbox rows.
 *
 * Retain the newest acknowledged payloads inside both the count and byte caps
 * for one source instance, without an age floor. The server holds the durable
 * copy of these batches, checkpoints, and uploads. Never prune undelivered work
 * or an open gap, even if the server acknowledged the gap. The byte bound is
 * on retained payloads, not on the database file or any pending work.
 *
 * `keepRecentCount` (10,000) is the runner's own per-run / per-source bound:
 * {@link CollectorOutboxPolicy.maxEnqueuedBatchesPerRun} and
 * {@link CollectorOutboxPolicy.maxQueueDepth} are both `10_000`, so the retained
 * acknowledged tail is held to roughly one run's enqueue budget / one queue's
 * depth worth of rows — the amount of in-flight work the runner already permits
 * — rather than an arbitrary fraction of it. It caps retention more than an
 * order of magnitude below the ~170k-row incident while keeping ample recent
 * history for after-the-fact inspection.
 *
 * The automatic path never writes a backup file — it runs every drain and a
 * multi-GB backup every 15 minutes is exactly the disk pressure this bound is
 * meant to relieve. The manual CLI keeps its backup-before-`--apply` behavior
 * and its optional `--older-than-days` age window for one-shot operator
 * compaction; the run-time prune uses both bounds with the same
 * single-transaction, `succeeded`-only delete.
 */
export interface CollectorAutoPrunePolicy {
  /** When false, the run-time prune is skipped entirely. */
  enabled: boolean;
  /** Also cap the retained acknowledged payload bytes per source instance. */
  keepRecentBytes: number;
  /** Bound the prunable acknowledged tail by row count, regardless of age. */
  keepRecentCount: number;
}

export const DEFAULT_COLLECTOR_AUTO_PRUNE_POLICY: Readonly<CollectorAutoPrunePolicy> = Object.freeze({
  enabled: true,
  keepRecentBytes: 256 * 1024 * 1024,
  keepRecentCount: 10_000,
});

/**
 * Resolve the effective auto-prune policy from (in increasing precedence) the
 * built-in default, an explicit run-config override, and environment overrides.
 * Operators get a no-rebuild override path:
 *
 * - `PDPP_COLLECTOR_AUTO_PRUNE=0|false|off|no` disables the run-time prune.
 * - `PDPP_COLLECTOR_AUTO_PRUNE_KEEP_BYTES=<int>` overrides the payload byte bound.
 * - `PDPP_COLLECTOR_AUTO_PRUNE_KEEP_COUNT=<int>` overrides the count bound.
 *
 * Invalid or absent env values fall through to the lower-precedence value
 * rather than throwing, so a malformed override never breaks a collector run.
 */
export function resolveCollectorAutoPrunePolicy(
  override?: Partial<CollectorAutoPrunePolicy>,
  env: NodeJS.ProcessEnv = process.env
): CollectorAutoPrunePolicy {
  const policy: CollectorAutoPrunePolicy = {
    ...DEFAULT_COLLECTOR_AUTO_PRUNE_POLICY,
    ...(override ?? {}),
  };

  const enabledRaw = env.PDPP_COLLECTOR_AUTO_PRUNE;
  if (typeof enabledRaw === "string" && enabledRaw.trim() !== "") {
    policy.enabled = !DISABLED_ENV_VALUES.has(enabledRaw.trim().toLowerCase());
  }

  const keepBytes = parseNonNegativeInt(env.PDPP_COLLECTOR_AUTO_PRUNE_KEEP_BYTES);
  if (keepBytes !== null) {
    policy.keepRecentBytes = keepBytes;
  }
  const keepCount = parseNonNegativeInt(env.PDPP_COLLECTOR_AUTO_PRUNE_KEEP_COUNT);
  if (keepCount !== null) {
    policy.keepRecentCount = keepCount;
  }

  return policy;
}

const DISABLED_ENV_VALUES = new Set(["0", "false", "off", "no"]);

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (typeof raw !== "string" || raw.trim() === "") {
    return null;
  }
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Run the bounded auto-prune for one source instance after a clean drain.
 *
 * Returns the prune outcome so the run result can surface it for diagnostics.
 * Retention is scoped to the source instance and has no age floor.
 * {@link LocalDeviceOutbox.pruneSent} only prunes acknowledged non-gap rows.
 */
export function autoPruneSucceededOutbox(input: {
  outbox: Pick<LocalDeviceOutbox, "pruneSent">;
  policy: CollectorAutoPrunePolicy;
  sourceInstanceId: string;
}): CollectorAutoPruneResult {
  if (!input.policy.enabled) {
    return { enabled: false, matched: 0, pruned: 0 };
  }
  const result = input.outbox.pruneSent({
    dryRun: false,
    keepSetAside: true,
    keepBytes: input.policy.keepRecentBytes,
    keepCount: input.policy.keepRecentCount,
    sourceInstanceId: input.sourceInstanceId,
  });
  return { enabled: true, matched: result.matched, pruned: result.pruned };
}

function requeueTransientLocalDeviceDeadLetters(input: {
  outbox: LocalDeviceOutbox;
  sourceInstanceId: string;
}): number {
  let requeued = 0;
  for (const errorClassPattern of [TRANSIENT_LOCAL_DEVICE_DEAD_LETTER_CLASS_RE, INACTIVE_SOURCE_DEAD_LETTER_CLASS_RE]) {
    requeued += input.outbox.requeueDeadLetters({
      errorClassPattern,
      sourceInstanceId: input.sourceInstanceId,
    }).requeued;
  }
  return requeued;
}

export interface CollectorAutoPruneResult {
  /** False when the policy disabled the run-time prune (no prune attempted). */
  enabled: boolean;
  /** Succeeded rows that matched the bounded prune predicate. */
  matched: number;
  /** Succeeded rows actually deleted this pass. */
  pruned: number;
}

/**
 * Run-time policy for reclaiming the outbox freelist with an in-place `VACUUM`.
 *
 * {@link autoPruneSucceededOutbox} DELETEs over-retention `succeeded` rows, but
 * with `auto_vacuum = NONE` the freed pages stay in the file forever as
 * freelist — this is why the memory-pressure investigation found a 35 GB local
 * outbox whose live rows were only ~2 GB (94% freelist). That bloated file is
 * not a leak in the node heap (the collector's anonymous RSS stays ~100 MB),
 * but every collector run pulls the outbox pages the kernel touches into the
 * service cgroup's *file* page cache, so a 35 GB file lets the cgroup's
 * reclaimable cache climb toward `MemoryHigh` and inflates the reported
 * `MemoryPeak`. Returning the freelist to the filesystem keeps the on-disk file
 * — and therefore the cache the cgroup can accumulate from outbox I/O — bounded.
 *
 * The auto-compact is deliberately rare and guarded by the caller
 * ({@link autoCompactOutboxIfBloated}):
 *
 * - It runs only when `reclaimableBytes >= minReclaimableBytes`, so a healthy
 *   small outbox never pays for a whole-file rebuild.
 * - It runs only on a quiet lane (no `ready`/`leased`/`dead_letter` work),
 *   mirroring the manual `compact` CLI's refuse-when-unsent guard. `VACUUM` is
 *   lossless — it copies every row, succeeded or not, so it can never drop
 *   unsent work — but holding it to a drained lane keeps it a quiet-state
 *   maintenance op rather than something racing a live drain.
 *
 * It changes no cursor, checkpoint, or record semantics: it only returns
 * already-deleted pages to the OS.
 */
export interface CollectorAutoCompactPolicy {
  /** When false, the run-time auto-compact is skipped entirely. */
  enabled: boolean;
  /**
   * Only rebuild when the outbox freelist is at least this many bytes. The
   * default is high enough that a healthy outbox never triggers a whole-file
   * `VACUUM`, but low enough to reclaim long before the file reaches the
   * tens-of-GB bloat the incident produced.
   */
  minReclaimableBytes: number;
}

export const DEFAULT_COLLECTOR_AUTO_COMPACT_POLICY: Readonly<CollectorAutoCompactPolicy> = Object.freeze({
  enabled: true,
  minReclaimableBytes: 512 * 1024 * 1024,
});

/**
 * Resolve the effective auto-compact policy from (in increasing precedence) the
 * built-in default, an explicit run-config override, and environment overrides.
 * Operators get a no-rebuild override path:
 *
 * - `PDPP_COLLECTOR_AUTO_COMPACT=0|false|off|no` disables the run-time compact.
 * - `PDPP_COLLECTOR_AUTO_COMPACT_MIN_RECLAIM_BYTES=<int>` overrides the byte
 *   threshold (use `0` to compact whenever any freelist exists).
 *
 * Invalid or absent env values fall through to the lower-precedence value
 * rather than throwing, so a malformed override never breaks a collector run.
 */
export function resolveCollectorAutoCompactPolicy(
  override?: Partial<CollectorAutoCompactPolicy>,
  env: NodeJS.ProcessEnv = process.env
): CollectorAutoCompactPolicy {
  const policy: CollectorAutoCompactPolicy = {
    ...DEFAULT_COLLECTOR_AUTO_COMPACT_POLICY,
    ...(override ?? {}),
  };

  const enabledRaw = env.PDPP_COLLECTOR_AUTO_COMPACT;
  if (typeof enabledRaw === "string" && enabledRaw.trim() !== "") {
    policy.enabled = !DISABLED_ENV_VALUES.has(enabledRaw.trim().toLowerCase());
  }

  const minBytes = parseNonNegativeInt(env.PDPP_COLLECTOR_AUTO_COMPACT_MIN_RECLAIM_BYTES);
  if (minBytes !== null) {
    policy.minReclaimableBytes = minBytes;
  }

  return policy;
}

/**
 * Reclaim the outbox freelist with an in-place `VACUUM` when the file is bloated
 * and the lane is quiet. No-op (and never opens a write transaction) unless all
 * guards pass, so the common healthy-run path pays only two cheap `PRAGMA`
 * reads.
 *
 * Guards, in order:
 *   1. Policy disabled → skipped.
 *   2. Reclaimable freelist below `minReclaimableBytes` → not worth a whole-file
 *      rebuild this run; the next over-threshold run reclaims it.
 *   3. Any non-`succeeded` row (`ready`/`leased`/`dead_letter`) present → defer
 *      so the rebuild stays a quiet-state op, matching the manual CLI guard.
 *
 * `VACUUM` is lossless and touches no cursor/checkpoint/record state, so the
 * only observable effect is a smaller on-disk file (and therefore less outbox
 * page cache charged to the service cgroup on later runs).
 */
export function autoCompactOutboxIfBloated(input: {
  outbox: Pick<LocalDeviceOutbox, "compact" | "countNonSucceeded" | "pageStats">;
  policy: CollectorAutoCompactPolicy;
}): CollectorAutoCompactResult {
  if (!input.policy.enabled) {
    return {
      compacted: false,
      enabled: false,
      reason: "disabled",
      reclaimedBytes: 0,
    };
  }
  const before = input.outbox.pageStats();
  if (before.reclaimableBytes < input.policy.minReclaimableBytes) {
    return {
      compacted: false,
      enabled: true,
      reason: "below_threshold",
      reclaimedBytes: 0,
    };
  }
  if (input.outbox.countNonSucceeded() > 0) {
    return {
      compacted: false,
      enabled: true,
      reason: "lane_not_quiet",
      reclaimedBytes: 0,
    };
  }
  const result = input.outbox.compact();
  return {
    compacted: true,
    enabled: true,
    reason: "compacted",
    reclaimedBytes: result.reclaimedBytes,
  };
}

export interface CollectorAutoCompactResult {
  /** True when a `VACUUM` rebuild actually ran this pass. */
  compacted: boolean;
  /** False when the policy disabled the run-time compact (no compact attempted). */
  enabled: boolean;
  /** Why the compact ran or was skipped. */
  reason: "disabled" | "below_threshold" | "lane_not_quiet" | "compacted";
  /** Bytes returned to the filesystem (0 unless `compacted`). */
  reclaimedBytes: number;
}

export interface CollectorEnrollmentConfig {
  baseUrl: string;
  code: string;
  /**
   * Narrowing-only scope request forwarded verbatim to the enroll route.
   * `undefined` sends no `collection_scope` field ("no preference"); an
   * explicit `null` requests a full pass. See `EnrollmentExchangeRequest`.
   */
  collectionScope?: { since?: string; source_roots?: string[] } | null;
  deviceLabel?: string;
}

export async function enrollCollector(config: CollectorEnrollmentConfig): Promise<EnrollmentExchangeResponse> {
  const client = new LocalDeviceClient({ baseUrl: config.baseUrl });
  return await client.exchangeEnrollment({
    ...(config.collectionScope === undefined ? {} : { collection_scope: config.collectionScope }),
    enrollment_code: config.code,
    ...(config.deviceLabel ? { deviceLabel: config.deviceLabel } : {}),
  });
}

/**
 * An owner-declared collection boundary, as the collector sees it.
 *
 * Structurally mirrors `@pdpp/reference-contract`'s `CollectionScope` (which
 * owns the normalization/fingerprint/proof-validity rules the RI and
 * conformance tooling share). It is restated here rather than imported because
 * the published collector bundle deliberately carries no dependency on the
 * reference contract — the same reason connectors restate other wire shapes.
 * The server is the authority for what a scope MEANS; the collector's job is to
 * receive it and stay inside it.
 */
export interface CollectionScope {
  readonly since?: string | null;
  readonly source_roots?: readonly string[] | null;
}

/**
 * Reserved `connector_state` key carrying the connection's owner-declared
 * boundary down to the collector on the existing state read.
 *
 * `$`-prefixed so it can never collide with a manifest stream name. It is NOT a
 * stream cursor and must be stripped before `START.state` is built, or the
 * connector would receive it as one.
 */
export const COLLECTION_SCOPE_STATE_KEY = "$collection_scope";

/**
 * Extract the server-declared boundary from the prior-state projection.
 *
 * The scope is delivered on the SAME read that already fetches stream cursors,
 * so a scoped run needs no extra round-trip and no new endpoint. A connection
 * that declared nothing yields `null` — an honest full pass.
 */
export function readCollectionScopeFromState(
  priorState: Readonly<Record<string, unknown>> | null | undefined
): CollectionScope | null {
  const entry = priorState?.[COLLECTION_SCOPE_STATE_KEY];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return null;
  }
  const { scope } = entry as { scope?: unknown };
  if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
    return null;
  }
  const { since, source_roots } = scope as CollectionScope;
  return {
    ...(typeof since === "string" ? { since } : {}),
    ...(Array.isArray(source_roots) ? { source_roots: [...source_roots] } : {}),
  };
}

/**
 * `CollectorConnectorSpec`'s fields beyond the placement-gate contract.
 * Split out and intersected with `ConnectorPlacementInput` (rather than
 * folded into one interface) to keep the placement-gate contract itself
 * minimal and independently reusable — see {@link CollectorConnectorSpec}.
 */
interface CollectorConnectorSpecExtra {
  readonly args: readonly string[];
  /** Release identity of the executable used for this run. */
  readonly artifactDigest?: string;
  /** Argv for the connector entrypoint (typically tsx + connector index.ts). */
  readonly command: string;
  /** Stable connector id used for ingest envelopes. */
  readonly connector_id: string;
  /** Streams with a valid, non-empty manifest `coverage_stores` inventory. */
  readonly coverageStoreStreams?: readonly string[];
  /** True when any manifest stream declares a `coverage_stores` member. */
  readonly declaresCoverageStores?: boolean;
  /** Diagnostic descriptors from the same accepted manifest bytes as placement. */
  readonly diagnosticDescriptors?: unknown;
  /**
   * Whether the connector declared it ENFORCES path roots at enumeration time.
   * Gates whether a roots boundary may be reported as `scoped` coverage; a
   * connector that has not implemented root pruning gets its roots scope
   * declassified rather than falsely claimed.
   */
  readonly enforcesSourceRoots?: boolean;
  /** Optional extra env passed to the connector child process. */
  readonly env?: NodeJS.ProcessEnv;
  /** Streams the owner left out of this source. A record of one is not stored, also when the connector sends it. */
  readonly leftOutStreams?: readonly string[];
  /** Fingerprint of the verified manifest used for this run. */
  readonly manifestFingerprint?: string;
  /** The settings the connector takes from its environment (see `LocalCollectorDefinition.option_names`). */
  readonly optionNames?: readonly string[];
  /** Optional stream resources for scoped connector runs. */
  readonly resources?: Readonly<Record<string, readonly string[]>>;
  /** Set only when an accepted base profile inventories every requested stream. */
  readonly runCoverageVersion?: 1;
  /**
   * The owner-declared collection boundary this run must stay inside, as
   * resolved from the durable per-connection scope. `null`/absent is a full
   * pass — itself a declared boundary, recorded as `unscoped` on the evidence.
   */
  readonly scope?: CollectionScope | null;
  /** Streams whose enumeration honors source roots. */
  readonly sourceRootScopableStreams?: readonly string[];
  /** Streams the collector should request from the connector. */
  readonly streams: readonly string[];
  /** Optional explicit stream backfills requested from the connector. */
  readonly streamsToBackfill?: readonly string[];
  /**
   * Streams the connector declared a `since` can be PROVEN against (mirrors the
   * manifest's `consent_time_field`; see `LocalCollectorDefinition`). Streams
   * outside this set remain in the requested inventory and are collected whole
   * under a scoped run rather than being narrowed against a field they do not
   * have.
   */
  readonly timeScopableStreams?: readonly string[];
}

export type CollectorConnectorSpec = ConnectorPlacementInput & CollectorConnectorSpecExtra;

export interface CollectorRunConfig {
  /**
   * Optional cooperative cancellation signal. When aborted, the runner
   * tears down the connector child process, stops draining the queue at
   * the next safe boundary, and surfaces an AbortError. Honored at the
   * pre-spawn capability gate, the prior-state read, child stdout
   * consumption, and between queue drain iterations.
   */
  abortSignal?: AbortSignal;
  /**
   * Override the run-time auto-compact (freelist `VACUUM`) of the durable
   * outbox. Defaults to {@link DEFAULT_COLLECTOR_AUTO_COMPACT_POLICY}; environment
   * overrides ({@link resolveCollectorAutoCompactPolicy}) take final precedence so
   * an operator can disable or retune it on a deployed host without a rebuild.
   */
  autoCompact?: Partial<CollectorAutoCompactPolicy>;
  /**
   * Override the run-time auto-prune of acknowledged (`succeeded`) outbox
   * rows. Defaults to {@link DEFAULT_COLLECTOR_AUTO_PRUNE_POLICY}; environment
   * overrides ({@link resolveCollectorAutoPrunePolicy}) take final precedence so
   * an operator can disable or retune it on a deployed host without a rebuild.
   */
  autoPrune?: Partial<CollectorAutoPrunePolicy>;
  baseUrl: string;
  batchSize?: number;
  /**
   * Stable identity of this plain checkpoint operation, scoped to the source,
   * connector and caller-supplied run ID. A supervisor reconstructing the same
   * pass must reuse this ID; a genuinely new scan must use a fresh one. If
   * omitted, each invocation starts a new pass. Transport retries of an
   * enqueued operation always use the existing durable row, even on restart.
   * The configured outbox retention bounds retries of acknowledged rows.
   */
  checkpointOperationId?: string;
  /**
   * Stable identifier for the runner instance holding outbox leases. When
   * omitted, a fresh UUID is generated per invocation. Tests and host
   * supervisors that need predictable lease holders (e.g. for assertions
   * about which holder must acknowledge) can pin this.
   */
  collectorHolderId?: string;
  connector: CollectorConnectorSpec;
  /**
   * Ids of queued rows of which the caller holds a copy, as `recover --apply` does. Only in these rows may a record
   * over the server's own limit be given up. Without it such a record stays in the queue.
   */
  copiedRowIds?: ReadonlySet<string>;
  deviceId: string;
  deviceToken: string;
  /**
   * Absolute, symlink-resolved (`fs.realpathSync`'d) root directory the
   * connector child process runs under: its spawn `cwd`, the base for
   * `node_modules/.bin` PATH lookup (this directory's `.bin` and its
   * grandparent's `.bin`, matching a package nested two levels under an npm
   * workspace root), and the boundary a relative `connector.args` entrypoint
   * must resolve beneath.
   *
   * There is no default and no fallback to `process.cwd()`: the runtime
   * itself never inspects ambient shell state or import order to find this
   * path. Resolving, realpath'ing, and validating it is the composition
   * layer's job (the CLI's `run`/`connect`/`setup` commands) — see
   * `resolveExecutionRoot` in `pdpp-local-collector.ts`. This closes the
   * implicit-cwd-as-API-contract gap: a caller's shell location and import
   * order used to silently become part of the runtime's behavior.
   */
  executionRoot: string;
  /** Other request limits than {@link DEFAULT_INGEST_REQUEST_LIMITS}, for tests. No command sets them. */
  ingestLimits?: IngestRequestLimits;
  /**
   * Optional observer invoked for every protocol message the connector
   * child emits (RECORD, STATE, PROGRESS, DONE, etc.), in emission order,
   * before the message is applied to the durable outbox. Purely a
   * read-only tap for live progress reporting (e.g. the CLI's terminal
   * output) — it MUST NOT be relied on for correctness, is never awaited,
   * and any error it throws is swallowed so a reporting bug cannot break
   * the run.
   */
  onMessage?: (message: EmittedMessage) => void;
  /**
   * Path to the durable SQLite outbox. The legacy `queuePath` field is
   * accepted as a fallback when this is omitted so existing call sites
   * (CLI, tests) keep working as the implementation cuts over.
   */
  outboxPath?: string;
  /**
   * Override drain/retry bounds. Defaults to {@link DEFAULT_COLLECTOR_OUTBOX_POLICY}.
   */
  outboxPolicy?: Partial<CollectorOutboxPolicy>;
  queuePath: string;
  /**
   * Optional stable id for THIS run. When provided alongside `baseUrl`
   * and `deviceToken`, the connector subprocess gets PDPP_RUN_ID,
   * PDPP_REFERENCE_BASE_URL, and PDPP_LOCAL_DEVICE_TOKEN in its env so
   * the runtime can register the launched browser's CDP page-target
   * wsUrl with the reference server's run-target registry.
   *
   * Omit to disable streaming-target registration entirely (the
   * connector run is unaffected, but operator-side streaming will not
   * resolve a wsUrl for this run). Best-effort throughout: a missing
   * runId is the honest no-op mode.
   */
  runId?: string;
  sourceInstanceId: string;
}

export interface CollectorRunResult {
  /**
   * True when another run of the same source was still at work. This one then
   * did nothing: it read no source, sent nothing and left the queue alone.
   */
  anotherRunActive?: true;
  /**
   * Transient local-device request dead letters requeued before the pre-scan
   * drain. Terminal dead letters stay dead-lettered and are not counted here.
   */
  autoRecoveredTransientDeadLetters: number;
  done: Extract<EmittedMessage, { type: "DONE" }> | null;
  enqueuedBatches: number;
  /**
   * Map of stream → cursor for STATE messages flushed to the server this pass.
   * Null when STATE was buffered but the flush was skipped because the
   * outbox still held undrained record work, or when no in-scope STATE
   * was emitted. An already acknowledged plain checkpoint from an explicitly
   * replayed operation is not a fresh flush and also returns null.
   */
  flushedState: Readonly<Record<string, unknown>> | null;
  /**
   * Outbox summary after this invocation's drain. Operators use it to
   * decide between rescheduling (pending/retrying > 0) and idle.
   */
  outboxSummary: LocalDeviceOutboxSummary;
  /** Prior state replayed into the START message (empty when first run). */
  priorState: Readonly<Record<string, unknown>>;
  /**
   * Outcome of this pass's run-time auto-prune of acknowledged (`succeeded`)
   * outbox rows. `enabled: false` means the prune was turned off; otherwise
   * `pruned` is how many over-retention succeeded rows this drain reclaimed.
   * Surfaced so operators and tests can see the bound working without
   * inspecting the SQLite file. Never reflects ready/leased/retrying/dead-letter
   * rows — those are not prune candidates.
   */
  prunedSent: CollectorAutoPruneResult;
  /** Source read result, independent of the upload drain. */
  reading?: HeartbeatReadingDiagnostics;
  recordsQueued: number;
  /**
   * Number of leases recovered before scan/spawn. Non-zero means the
   * previous runner instance crashed mid-drain and left work claimed.
   */
  recoveredLeases: number;
  satisfiedBindings: readonly RuntimeBindingName[];
  /**
   * True when a spawned connector was stopped by the per-run scan enqueue
   * budget. Already-emitted records remain durable; checkpoint state is
   * intentionally not committed because the scan boundary is incomplete.
   */
  scanBudgetExceeded: boolean;
  sentBatches: number;
  /**
   * True when the runner skipped scanning a source for new work because
   * durable work was already pending/retrying/leased/dead-letter for the
   * source instance. The connector child does not spawn in this case.
   */
  skippedScanForBacklog: boolean;
  /** True when the runner failed to persist accumulated STATE after a successful drain. */
  statePutFailed: boolean;
  /**
   * Highest number of unflushed RECORDs the streaming buffer held at once.
   * Bounded by `batchSize`; exposed so memory-bounding behavior can be
   * asserted in tests without inspecting heap usage directly.
   */
  streamingBufferHighWaterMark: number;
}

export class CollectorStateReadError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "CollectorStateReadError";
  }
}

/**
 * Generalization of the codex local-device exporter loop.
 *
 * Pre-spawn: gates the connector against the collector runtime
 * capability profile. If a required binding is absent, throws
 * `RuntimeCapabilityMismatchError` before any child process or
 * heartbeat is created.
 *
 * Spawn: runs the connector entrypoint as a child process, feeding
 * START on stdin and parsing emitted protocol messages off stdout.
 *
 * Post-spawn: builds device-scoped envelopes, enqueues them in the
 * durable outbox, drains acknowledged work against the device-exporter
 * ingest endpoint, and heartbeats start/healthy.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ordered durable-run lifecycle; splitting it would hide checkpoint and heartbeat ordering.
export async function runCollectorConnector(config: CollectorRunConfig): Promise<CollectorRunResult> {
  const policy = resolveCollectorOutboxPolicy(config.outboxPolicy);
  const autoPrunePolicy = resolveCollectorAutoPrunePolicy(config.autoPrune);
  const autoCompactPolicy = resolveCollectorAutoCompactPolicy(config.autoCompact);
  const holderId = config.collectorHolderId ?? randomUUID();
  const outboxPath = config.outboxPath ?? config.queuePath;
  const startedAtMs = Date.now();
  const outbox = new LocalDeviceOutbox({ path: outboxPath });
  let runLock: CollectorRunLock | null = null;
  try {
    runLock = acquireCollectorRunLock(outboxPath, config.sourceInstanceId);
    if (!runLock) {
      return anotherRunActiveResult(outbox, config.sourceInstanceId);
    }
  } finally {
    if (!runLock) {
      outbox.close();
    }
  }
  const client = new LocalDeviceClient({
    baseUrl: config.baseUrl,
    deviceId: config.deviceId,
    deviceToken: config.deviceToken,
  });

  // Tracks whether the pre-scan "starting" heartbeat has been sent. The
  // corrective heartbeat below only fires once it has, so a failure that
  // happens *before* "starting" (notably the state-read block, which emits its
  // own honest "blocked") keeps its deliberate status instead of being
  // overwritten by an outbox-derived one.
  let startingHeartbeatSent = false;
  let recordObserved = false;
  // A failed state read emits the definitive terminal heartbeat for this pass.
  // Never replace it with a generic corrective status in the outer catch.
  let definitiveBlockedHeartbeatSent = false;
  let observation: CollectorObservation | undefined;
  try {
    outbox.noteRunStart(config.sourceInstanceId);
    // Preflight refusals are attempts for this lane too. They run inside the try
    // so the catch below opens the failure barrier for each of them.
    const profileDeclarationError = collectionProfileDeclarationError(
      config.connector.collectionProfileVersion ?? "0.1.0",
      config.connector.protocol_capabilities,
      config.connector.declaresCoverageStores === true
    );
    if (profileDeclarationError !== null) {
      throw new Error(`Invalid Collection Profile declaration: ${profileDeclarationError}`);
    }
    if (
      config.connector.runCoverageVersion === 1 &&
      !(
        MANIFEST_FINGERPRINT_RE.test(config.connector.manifestFingerprint ?? "") &&
        ARTIFACT_DIGEST_RE.test(config.connector.artifactDigest ?? "")
      )
    ) {
      throw new Error("optional store evidence requires a bound manifest fingerprint and artifact digest");
    }
    throwIfAborted(config.abortSignal);
    if (config.connector.collectionProfileVersion === "0.2.0") {
      try {
        observation = createCollectorObservation({
          baseUrl: config.baseUrl,
          connectorId: config.connector.connector_id,
          declared: config.connector.protocol_capabilities.includes(OBSERVATION_CAPABILITY),
          descriptorInput: config.connector.diagnosticDescriptors,
          deviceId: config.deviceId,
          queuePath: outboxPath,
          sourceInstanceId: config.sourceInstanceId,
        });
      } catch (error) {
        if (!(error instanceof LocalObservationStoreError && error.code === "storage_unavailable")) {
          throw error;
        }
        // Use the existing refusing capability profile on a device that
        // cannot establish the isolated owner-local store.
      }
    }
    const runtime = observation
      ? {
          ...COLLECTOR_RUNTIME_CAPABILITIES,
          protocolCapabilities: new Set([
            ...COLLECTOR_RUNTIME_CAPABILITIES.protocolCapabilities,
            OBSERVATION_CAPABILITY,
          ]),
        }
      : COLLECTOR_RUNTIME_CAPABILITIES;
    const satisfiedBindings = assertPlacementOrThrow(config.connector, runtime);

    // Work queued before connector ids were manifest keys carries the old
    // spelling; the drain sends what is stored, so fix it before anything drains.
    migrateLegacyConnectorIdSpelling(outbox, {
      connectorId: config.connector.connector_id,
      sourceInstanceId: config.sourceInstanceId,
    });
    const initialSummary = outbox.summary({
      sourceInstanceId: config.sourceInstanceId,
    });
    await client.heartbeat({
      agent_version: COLLECTOR_AGENT_VERSION,
      connector_id: config.connector.connector_id,
      outbox: buildHeartbeatOutboxDiagnostics(initialSummary, {
        backlogOpen: countOpenBacklogGaps(outbox, config.sourceInstanceId),
        reading: outbox.readingDiagnostics(config.sourceInstanceId),
      }),
      records_pending: pendingOutboxWorkCount(initialSummary),
      source_instance_id: config.sourceInstanceId,
      status: "starting",
    });
    startingHeartbeatSent = true;

    const autoRecoveredTransientDeadLetters = requeueTransientLocalDeviceDeadLetters({
      outbox,
      sourceInstanceId: config.sourceInstanceId,
    });
    // This run holds the source's lock, so a lease left in the queue belongs to a run that is gone.
    const recoveredLeases = outbox.releaseForNewRun({ sourceInstanceId: config.sourceInstanceId });
    // Shared by every drain of this run, so that a pause the server asked for
    // in one of them also holds in the next.
    // A pause that an earlier run was asked for holds in this one too.
    const pacing: DrainPacing = {
      resumeAtMs: Date.parse(outbox.serverPauseEndsAt(config.sourceInstanceId) ?? "") || 0,
    };
    const drainOutbox = () =>
      drainCollectorOutbox({
        ...(config.abortSignal ? { abortSignal: config.abortSignal } : {}),
        client,
        connectorId: config.connector.connector_id,
        ...sendingOptions(config),
        holderId,
        outbox,
        pacing,
        policy,
        sendUntilMs: startedAtMs + (policy.maxRunDurationMs ?? 0),
        sourceInstanceId: config.sourceInstanceId,
      });
    // The run id the server orders this run by, and the one its terminal
    // record names. Registered before the scan, so every record the scan
    // admits is ordered after any earlier run's proof.
    const runId = config.runId ?? randomUUID();
    // A position left by an earlier run must not reach a server that was
    // restored or replaced since: it would hide the records that server lost.
    const checkedDestination = hasWaitingPosition(outbox, config.sourceInstanceId)
      ? await checkDestinationOfWaitingPosition({ client, config, outbox, runId })
      : null;
    const preScanDrain = checkedDestination === "unverified" ? NOTHING_DRAINED : await drainOutbox();

    const postDrainSummary = outbox.summary({
      sourceInstanceId: config.sourceInstanceId,
    });
    const skipResult = await maybeSkipScanForBacklog({
      autoPrunePolicy,
      autoRecoveredTransientDeadLetters,
      client,
      config,
      outbox,
      policy,
      postDrainSummary,
      preScanDrain,
      recoveredLeases,
      satisfiedBindings,
    });
    if (skipResult) {
      return skipResult;
    }

    const priorStateProjection = await readPriorStateOrBlock({
      client,
      config,
      onBlocked: () => {
        definitiveBlockedHeartbeatSent = true;
      },
      recordsPending: pendingOutboxWorkCount(postDrainSummary),
    });
    const priorState = priorStateProjection.state;
    // This run makes its change from the state just read. A part that the server has not accepted is not in it.
    outbox.deleteUnsentStateChanges({ sourceInstanceId: config.sourceInstanceId });
    const destination =
      checkedDestination ??
      (await bindRunToDestination({
        client,
        config,
        connectorInstanceId: priorStateProjection.connectorInstanceId,
        outbox,
        runId,
      }));

    await client.heartbeat({
      agent_version: COLLECTOR_AGENT_VERSION,
      connector_id: config.connector.connector_id,
      outbox: buildHeartbeatOutboxDiagnostics(postDrainSummary, {
        backlogOpen: countOpenBacklogGaps(outbox, config.sourceInstanceId),
        reading: outbox.readingDiagnostics(config.sourceInstanceId),
      }),
      records_pending: pendingOutboxWorkCount(postDrainSummary),
      source_instance_id: config.sourceInstanceId,
      status: "starting",
    });
    startingHeartbeatSent = true;

    // The SERVER is the authority on the declared boundary: it is persisted with
    // the connection and delivered on the state read, so it cannot be widened by
    // a local flag or lost when the CLI process goes away. A caller-supplied
    // scope only applies when the connection declared none.
    const declaredScope = readCollectionScopeFromState(priorState) ?? config.connector.scope ?? null;
    const scopedConfig: CollectorRunConfig = {
      ...config,
      connector: {
        ...config.connector,
        leftOutStreams: priorStateProjection.leftOutStreams,
        scope: declaredScope,
        streams: priorStateProjection.streams,
      },
    };
    // Names that start with "$" are the server's own. With no other one there is no saved place.
    if (Object.keys(priorState ?? {}).every((name) => name.startsWith("$"))) {
      outbox.forgetRefusedRecords(config.sourceInstanceId);
    }
    const streamResult = await streamConnectorIntoOutbox({
      ...(config.abortSignal ? { abortSignal: config.abortSignal } : {}),
      batchSize: config.batchSize ?? 100,
      config: scopedConfig,
      drainOutbox,
      ...(observation ? { observation } : {}),
      onRecordObserved: () => {
        recordObserved = true;
      },
      outbox,
      policy,
      ...(priorStateProjection.connectorOptions ? { connectorOptions: priorStateProjection.connectorOptions } : {}),
      priorState,
      runId,
      storesConditionalRecords: priorStateProjection.storesConditionalRecords,
      trustDeliveredRecords: destination !== "unverified",
    });
    const { done, bufferedState } = streamResult;
    // Items that a connector says it skipped are a matter of coverage. The read still reached its end.
    const readToTheEnd = done?.status === "succeeded" ? "complete" : "incomplete";
    const reading = outbox.noteReading(
      config.sourceInstanceId,
      streamResult.scanBudgetExceeded ? "limited" : readToTheEnd,
      streamResult.recordsQueued > 0
    );
    const enqueueResult = {
      enqueuedBatches: streamResult.enqueuedBatches,
      recordsQueued: streamResult.recordsQueued,
    };

    const recordDrain = await drainOutbox();

    const afterRecordsSummary = outbox.summary({
      sourceInstanceId: config.sourceInstanceId,
    });
    const durableAdmission =
      recordDrain.failed === 0 &&
      afterRecordsSummary.ready === 0 &&
      afterRecordsSummary.leased === 0 &&
      afterRecordsSummary.deadLetter === 0;
    const durableDebt = afterRecordsSummary.ready + afterRecordsSummary.leased + afterRecordsSummary.deadLetter;
    const typedTerminalFacts = buildTypedTerminalCoverageFacts({
      connector: config.connector,
      done,
      durableAdmission,
      durableDebt,
      recordsRefused: outbox.refusedRecordCount(config.sourceInstanceId),
      streamResult,
    });
    const hasTypedTerminalEvidence = typedTerminalFacts !== null;
    // A typed terminal commit carries both evidence and state. Keep state out
    // of that commit when an effect was not durably admitted: the server refuses
    // it there. The state then waits in its own row behind this scan's batches.
    // A coverage downgrade alone does not change the normal checkpoint policy.
    const withholdState = hasTypedTerminalEvidence && !durableAdmission;
    const checkpointState = Object.freeze(withholdState ? {} : { ...bufferedState });
    let terminalEvidence: TerminalEvidence | null = null;
    if (typedTerminalFacts) {
      terminalEvidence = { facts: typedTerminalFacts, version: 2 };
    } else if (
      done?.status === "succeeded" &&
      priorStateProjection.connectorInstanceId &&
      !hasTerminalRecordForRun(outbox, config)
    ) {
      // This profile version commits an orderable terminal run record for every
      // successful run, whether or not coverage was negotiated and whether or
      // not STATE changed. Without evidence the record carries no facts: the
      // server stores unknown coverage for the run and retires any earlier
      // proof, and the device clears its receipt. A server that names no
      // connection on its state read cannot bind a terminal record, and a run
      // id that already has one is a continuation of that run; both keep the
      // plain state checkpoint.
      terminalEvidence = { facts: [], version: 2 };
    }
    const checkpointResult = await maybeCommitCheckpoint({
      afterRecordsSummary,
      bufferedState: checkpointState,
      client,
      ...(withholdState ? { withheldState: bufferedState } : {}),
      config,
      holderId,
      outbox,
      pacing,
      // Once the time for sending is over, the position is only queued: it
      // cannot go out before the batches that still wait in front of it.
      policy:
        recordDrain.durationBudgetExceeded && afterRecordsSummary.ready + afterRecordsSummary.leased > 0
          ? { ...policy, maxDrainDurationMs: 0 }
          : policy,
      runId,
      stateBase: priorStateProjection.stateBase,
      terminalEvidence,
      terminalRunBoundary: collectorScopeFingerprint(declaredScope),
      terminalRunConnectorInstanceId: priorStateProjection.connectorInstanceId,
    });

    // The scan read the source to its end, everything it queued was delivered,
    // and the position that says so is committed.
    const importCompleted =
      done?.status === "succeeded" &&
      !streamResult.scanBudgetExceeded &&
      durableAdmission &&
      (checkpointResult.flushedState !== null || !hasCheckpointWork(checkpointState, terminalEvidence));
    if (importCompleted) {
      outbox.clearDeliveredRecords({ sourceInstanceId: config.sourceInstanceId });
    }

    // No more history is waiting after a completed import. A local failure
    // barrier needs more: it is recovered only by a complete successful run
    // whose typed coverage committed. A scoped success, a corrective heartbeat,
    // and a run that negotiated no coverage are deliberately insufficient.
    const coverageCheckpointCommitted = checkpointResult.flushedState !== null && typedTerminalFacts !== null;
    await recoverResolvedLocalCollectorGaps({
      client,
      config,
      outbox,
      reasons: [
        ...(importCompleted ? (["policy_budget"] as const) : []),
        ...(done?.status === "succeeded" && !streamResult.scanBudgetExceeded && coverageCheckpointCommitted
          ? (["connector_child_failure"] as const)
          : []),
      ],
    });

    // Bound the retained acknowledged tail now that the drain has completed,
    // BEFORE reading the summary the heartbeat and run result report. Only
    // `succeeded` rows are eligible; the ready/leased/retrying/dead-letter work
    // this run may have left behind is structurally out of scope. Pruning first
    // means `finalSummary`, the heartbeat outbox diagnostics, and the returned
    // `outboxSummary` all reflect the post-prune `succeeded`/`total` counts —
    // the server never sees a stale pre-prune tail. (Pending/leased/dead-letter
    // counts and the heartbeat status are unaffected: the prune only ever
    // removes `succeeded` rows.)
    const prunedSent = autoPruneSucceededOutbox({
      outbox,
      policy: autoPrunePolicy,
      sourceInstanceId: config.sourceInstanceId,
    });

    // Reclaim the freelist the prune just left behind when the file is bloated
    // and the lane is quiet. Lossless rebuild: row counts are unchanged, so
    // `finalSummary` and the heartbeat below see the same outbox; only the
    // on-disk file (and the page cache later runs charge to the cgroup) shrinks.
    autoCompactOutboxIfBloated({ outbox, policy: autoCompactPolicy });

    const finalSummary = outbox.summary({
      sourceInstanceId: config.sourceInstanceId,
    });
    const recordsPending = pendingOutboxWorkCount(finalSummary);

    if (!checkpointResult.statePutFailed) {
      const finalDeadLetterError = buildHeartbeatDeadLetterError(outbox, config.sourceInstanceId);
      await client.heartbeat({
        agent_version: COLLECTOR_AGENT_VERSION,
        connector_id: config.connector.connector_id,
        ...(finalDeadLetterError ? { last_error: finalDeadLetterError } : {}),
        outbox: buildHeartbeatOutboxDiagnostics(finalSummary, {
          backlogOpen: countOpenBacklogGaps(outbox, config.sourceInstanceId),
          reading: outbox.readingDiagnostics(config.sourceInstanceId),
        }),
        records_pending: recordsPending,
        source_instance_id: config.sourceInstanceId,
        status: streamResult.scanBudgetExceeded
          ? "retrying"
          : heartbeatStatusForOutbox(outbox, config.sourceInstanceId, finalSummary, policy),
      });
    }

    return {
      autoRecoveredTransientDeadLetters,
      reading,
      done,
      enqueuedBatches: enqueueResult.enqueuedBatches,
      flushedState: checkpointResult.flushedState,
      outboxSummary: finalSummary,
      priorState,
      prunedSent,
      recordsQueued: enqueueResult.recordsQueued,
      recoveredLeases,
      satisfiedBindings,
      scanBudgetExceeded: streamResult.scanBudgetExceeded,
      sentBatches:
        (preScanDrain.sentByKind.record_batch ?? 0) +
        streamResult.sentBatches +
        (recordDrain.sentByKind.record_batch ?? 0),
      skippedScanForBacklog: false,
      statePutFailed: checkpointResult.statePutFailed,
      streamingBufferHighWaterMark: streamResult.bufferHighWaterMark,
    };
  } catch (error) {
    // Every failed run leaves an open connector_child_failure gap, whether it was
    // refused before any work (provenance, abort, placement), failed before its
    // scan (state read, starting heartbeat, pre-scan drain), or failed during it.
    // The device verdict reads open outbox rows as unadmitted, so the lane stops
    // reading covered until a later complete run recovers the gap.
    ensureOpenFailureGapRow({
      clock: () => new Date(),
      connectorId: config.connector.connector_id,
      details: "collector run failed before a committed coverage checkpoint",
      outbox,
      reason: "connector_child_failure",
      retryable: true,
      ...(config.runId ? { runId: config.runId } : {}),
      sourceInstanceId: config.sourceInstanceId,
    });
    // A throw after the "starting" heartbeat (connector child failure, unclean
    // exit, abort, protocol-parse error, drain transition error, …) would
    // otherwise leave "starting" as the last status the server ever saw — even
    // though the collector is healthily delivering: its already-queued work
    // drains on the *next* pass's pre-scan drain. Re-derive the status from the
    // durable outbox so the last heartbeat is honest. Skipped when "starting"
    // was never sent, preserving the honest "blocked" the state-read block
    // emits on its own.
    if (startingHeartbeatSent && !definitiveBlockedHeartbeatSent) {
      await emitCorrectiveHeartbeatFromOutbox({
        client,
        config,
        outbox,
        policy,
        recordObserved,
      });
    }
    throw error;
  } finally {
    try {
      observation?.close();
    } finally {
      try {
        outbox.close();
      } finally {
        runLock.release();
      }
    }
  }
}

/** What a run returns when it finds another run of its source at work. It writes nothing: the other run reports. */
function anotherRunActiveResult(outbox: LocalDeviceOutbox, sourceInstanceId: string): CollectorRunResult {
  const reading = outbox.readingDiagnostics(sourceInstanceId);
  return {
    anotherRunActive: true,
    autoRecoveredTransientDeadLetters: 0,
    done: null,
    enqueuedBatches: 0,
    flushedState: null,
    outboxSummary: outbox.summary({ sourceInstanceId }),
    priorState: Object.freeze({}),
    prunedSent: { enabled: false, matched: 0, pruned: 0 },
    ...(reading ? { reading } : {}),
    recordsQueued: 0,
    recoveredLeases: 0,
    satisfiedBindings: [],
    scanBudgetExceeded: false,
    sentBatches: 0,
    skippedScanForBacklog: false,
    statePutFailed: false,
    streamingBufferHighWaterMark: 0,
  };
}

/**
 * Best-effort terminal heartbeat re-derived from the durable outbox after a
 * collector run threw past its final heartbeat. A drained source reports
 * "healthy", a source with pending work "retrying", and a dead-letter backlog
 * "blocked" — tying "healthy" to a concrete drain, never merely to the process
 * having booted. Emitted before the caller re-raises, so it never masks the
 * original failure.
 */
async function emitCorrectiveHeartbeatFromOutbox(input: {
  client: Pick<LocalDeviceClient, "heartbeat">;
  config: CollectorRunConfig;
  outbox: LocalDeviceOutbox;
  policy: CollectorOutboxPolicy;
  recordObserved: boolean;
}): Promise<void> {
  const { sourceInstanceId } = input.config;
  const summary = input.outbox.summary({ sourceInstanceId });
  // `records_pending` below counts every waiting row, and this run's own failure
  // note is one. Say when notes are all that waits, so the server does not read
  // the note as a record that could not be sent.
  const onlyNotesWait = !input.outbox.hasNonSucceededWork({ excludeKinds: ["gap"], sourceInstanceId });
  const lastError: HeartbeatLastError | null =
    buildHeartbeatDeadLetterError(input.outbox, sourceInstanceId) ??
    (!input.recordObserved && onlyNotesWait ? { kind: "run_ended_without_records" } : null);
  await safeHeartbeat(input.client, {
    connector_id: input.config.connector.connector_id,
    ...(lastError ? { last_error: lastError } : {}),
    outbox: buildHeartbeatOutboxDiagnostics(summary, {
      backlogOpen: countOpenBacklogGaps(input.outbox, input.config.sourceInstanceId),
      reading: input.outbox.readingDiagnostics(input.config.sourceInstanceId),
    }),
    records_pending: pendingOutboxWorkCount(summary),
    source_instance_id: input.config.sourceInstanceId,
    status: heartbeatStatusForOutbox(input.outbox, input.config.sourceInstanceId, summary, input.policy),
  });
}

interface MaybeSkipScanInput {
  autoPrunePolicy: CollectorAutoPrunePolicy;
  autoRecoveredTransientDeadLetters: number;
  client: Pick<LocalDeviceClient, "heartbeat">;
  config: CollectorRunConfig;
  outbox: LocalDeviceOutbox;
  policy: CollectorOutboxPolicy;
  postDrainSummary: LocalDeviceOutboxSummary;
  preScanDrain: DrainCollectorOutboxResult;
  recoveredLeases: number;
  satisfiedBindings: readonly RuntimeBindingName[];
}

async function maybeSkipScanForBacklog(input: MaybeSkipScanInput): Promise<CollectorRunResult | null> {
  if (!hasScanBlockingOutboxWork(input.outbox, input.config.sourceInstanceId)) {
    return null;
  }
  const recordsPending = pendingOutboxWorkCount(input.postDrainSummary);
  // When the skip is triggered by the configured queue-depth ceiling we
  // record a durable gap row so the deferred scan is visible as
  // first-class diagnostic evidence (not just an in-flight heartbeat).
  // Skips caused by pre-existing pending work that is still well under
  // the ceiling do not get a gap row: that pending work is already
  // represented by its own outbox rows.
  if (recordsPending >= input.policy.maxQueueDepth) {
    ensureCollectorGapRow({
      clock: () => new Date(),
      connectorId: input.config.connector.connector_id,
      details: `pending ${recordsPending} >= maxQueueDepth ${input.policy.maxQueueDepth}`,
      outbox: input.outbox,
      reason: "policy_budget",
      retryable: true,
      ...(input.config.runId ? { runId: input.config.runId } : {}),
      sourceInstanceId: input.config.sourceInstanceId,
    });
  }
  // The pre-scan drain has completed, so the bounded prune of acknowledged
  // rows is safe even though scan was skipped — and bounding the tail on a busy
  // lane that keeps skipping scans is exactly where it matters most. Prune
  // BEFORE reading the summary the heartbeat and run result report, so the
  // server sees the post-prune `succeeded` count rather than the stale tail.
  // Open backlog rows (ready/leased/retrying/dead-letter) are not prune
  // candidates, so the pending count and heartbeat status are unaffected.
  const prunedSent = autoPruneSucceededOutbox({
    outbox: input.outbox,
    policy: input.autoPrunePolicy,
    sourceInstanceId: input.config.sourceInstanceId,
  });
  const reading = input.outbox.noteReading(input.config.sourceInstanceId, "skipped", false);
  const summaryAfterGap = input.outbox.summary({
    sourceInstanceId: input.config.sourceInstanceId,
  });
  const recordsPendingAfterGap = pendingOutboxWorkCount(summaryAfterGap);
  await input.client.heartbeat({
    agent_version: COLLECTOR_AGENT_VERSION,
    connector_id: input.config.connector.connector_id,
    outbox: buildHeartbeatOutboxDiagnostics(summaryAfterGap, {
      backlogOpen: countOpenBacklogGaps(input.outbox, input.config.sourceInstanceId),
      reading: input.outbox.readingDiagnostics(input.config.sourceInstanceId),
    }),
    records_pending: recordsPendingAfterGap,
    source_instance_id: input.config.sourceInstanceId,
    status: heartbeatStatusForOutbox(input.outbox, input.config.sourceInstanceId, summaryAfterGap, input.policy),
  });
  return {
    autoRecoveredTransientDeadLetters: input.autoRecoveredTransientDeadLetters,
    reading,
    done: null,
    enqueuedBatches: 0,
    flushedState: null,
    outboxSummary: summaryAfterGap,
    priorState: Object.freeze({}),
    prunedSent,
    recordsQueued: 0,
    recoveredLeases: input.recoveredLeases,
    satisfiedBindings: input.satisfiedBindings,
    scanBudgetExceeded: false,
    sentBatches: input.preScanDrain.sentByKind.record_batch ?? 0,
    skippedScanForBacklog: true,
    statePutFailed: false,
    streamingBufferHighWaterMark: 0,
  };
}

/**
 * Register the run with the server at its start. The answered sequence is the
 * run's place in run order: only a run with one can produce an eligible
 * coverage proof. A server without the route, a connection the state read did
 * not name, or a failed call leaves the run without a sequence. The run still
 * collects and commits its terminal record, which then reads as unknown
 * coverage.
 *
 * Returns the run's place in the server's storage, null when the server names none, or
 * `"unread"` when a passing fault kept it from answering this time. An answer
 * that will not change by waiting must not hold a position back for ever.
 */
async function registerRunStart(input: {
  client: Pick<LocalDeviceClient, "startRun">;
  config: CollectorRunConfig;
  connectorInstanceId: string;
  runId: string;
}): Promise<RunStartPlace | null | "unread"> {
  if (!input.connectorInstanceId) {
    return null;
  }
  throwIfAborted(input.config.abortSignal);
  try {
    const started = await input.client.startRun({
      connector_id: input.config.connector.connector_id,
      run_id: input.runId,
      source_instance_id: input.config.sourceInstanceId,
    });
    return { runSequence: started.run_sequence, storageEpoch: started.storage_epoch };
  } catch (error) {
    process.stderr.write(
      `${input.config.connector.connector_id} run start not registered; this run cannot prove coverage (${error instanceof Error ? error.message : String(error)})\n`
    );
    return classifyLocalDeviceFailure(error) ? "unread" : null;
  }
}

/** Register the run, and compare the server with the one the delivered records went to. */
async function bindRunToDestination(input: {
  client: Pick<LocalDeviceClient, "startRun">;
  config: CollectorRunConfig;
  connectorInstanceId: string;
  outbox: LocalDeviceOutbox;
  runId: string;
}): Promise<DeliveryDestination> {
  return input.outbox.bindDeliveredRecords({
    // A server may name no connection on its state read.
    connectorInstanceId: input.connectorInstanceId || null,
    runId: input.runId,
    sourceInstanceId: input.config.sourceInstanceId,
    start: await registerRunStart(input),
  });
}

function hasWaitingPosition(outbox: LocalDeviceOutbox, sourceInstanceId: string): boolean {
  return outbox.hasNonSucceededWork({
    kinds: ["checkpoint", "terminal_run_commit"],
    sourceInstanceId,
    statuses: ["ready", "leased"],
  });
}

/** A changed server drops the waiting position ({@link LocalDeviceOutbox.bindDeliveredRecords}). An unreachable one leaves it. */
async function checkDestinationOfWaitingPosition(input: {
  client: Pick<LocalDeviceClient, "getSourceInstanceState" | "startRun">;
  config: CollectorRunConfig;
  outbox: LocalDeviceOutbox;
  runId: string;
}): Promise<DeliveryDestination> {
  const { sourceInstanceId } = input.config;
  let connectorInstanceId: string;
  try {
    connectorInstanceId = (await input.client.getSourceInstanceState({ sourceInstanceId })).connector_instance_id;
  } catch {
    return "unverified";
  }
  return await bindRunToDestination({ ...input, connectorInstanceId });
}

/** Whether the server applies `only_if_absent`, `missing_fields` and `replaced_by` to what this device sends. */
function storesConditionalRecords(state: Pick<SourceInstanceStateResponse, "protocol_capabilities">): boolean {
  const { protocol_capabilities: listed } = state;
  return Array.isArray(listed) && listed.includes(CONDITIONAL_RECORDS_CAPABILITY);
}

/** The state a run read, when the server takes the run's state as the changes to it. */
interface StateBase {
  state: Readonly<Record<string, unknown>>;
  version: string;
}

function storesStateChanges(state: Pick<SourceInstanceStateResponse, "protocol_capabilities">): boolean {
  const { protocol_capabilities: listed } = state;
  return Array.isArray(listed) && listed.includes(STATE_CHANGES_CAPABILITY);
}

/**
 * The owner's confirmed settings for this source. An older server sends none, as before.
 * Settings that cannot be read are never taken for "no settings": the run would collect what the owner left out.
 */
function readOwnerOptions(
  projection: Pick<SourceInstanceStateResponse, "connector_options" | "connector_options_blocked">
): Readonly<Record<string, unknown>> | null {
  const { connector_options: options, connector_options_blocked: blocked } = projection;
  if (blocked !== undefined || !(options === undefined || options === null || isRecord(options))) {
    throw new Error("the settings of this source could not be read on the server, so nothing was collected");
  }
  return options ?? null;
}

/** The streams a run may ask for: those it was started with, without the ones the owner left out of this source. */
function keptStreams(
  requested: readonly string[],
  projection: Pick<SourceInstanceStateResponse, "left_out_streams">
): readonly string[] {
  const { left_out_streams: leftOut } = projection;
  if (leftOut === undefined) {
    return requested;
  }
  if (!(Array.isArray(leftOut) && leftOut.every((stream) => typeof stream === "string"))) {
    throw new Error("the settings of this source could not be read on the server, so nothing was collected");
  }
  const kept = requested.filter((stream) => !leftOut.includes(stream));
  if (kept.length === 0 && requested.length > 0) {
    throw new Error("the settings of this source leave out everything this run would collect");
  }
  return kept;
}

async function readPriorStateOrBlock(input: {
  client: Pick<LocalDeviceClient, "getSourceInstanceState" | "heartbeat">;
  config: CollectorRunConfig;
  onBlocked?: () => void;
  recordsPending: number;
}): Promise<{
  connectorInstanceId: string;
  connectorOptions: Readonly<Record<string, unknown>> | null;
  state: Readonly<Record<string, unknown>>;
  stateBase: StateBase | null;
  storesConditionalRecords: boolean;
  leftOutStreams: readonly string[];
  streams: readonly string[];
}> {
  try {
    throwIfAborted(input.config.abortSignal);
    const projection = await input.client.getSourceInstanceState({
      sourceInstanceId: input.config.sourceInstanceId,
    });
    const state: Readonly<Record<string, unknown>> =
      projection.state && typeof projection.state === "object"
        ? Object.freeze({ ...projection.state })
        : Object.freeze({});
    const { state_version: version } = projection;
    return {
      connectorInstanceId: projection.connector_instance_id,
      connectorOptions: readOwnerOptions(projection),
      state,
      stateBase: storesStateChanges(projection) && typeof version === "string" ? { state, version } : null,
      storesConditionalRecords: storesConditionalRecords(projection),
      leftOutStreams: projection.left_out_streams ?? [],
      streams: keptStreams(input.config.connector.streams, projection),
    };
  } catch (error) {
    await safeHeartbeat(input.client, {
      connector_id: input.config.connector.connector_id,
      // Discriminate the stall shape only — never the raw state-read error,
      // which may carry AS-reach detail. The dashboard now learns this is a
      // state-read block (cleared by re-running the collector), not a
      // dead-letter backlog, instead of an undifferentiated `blocked`.
      last_error: { kind: "state_read_failed" },
      records_pending: input.recordsPending,
      source_instance_id: input.config.sourceInstanceId,
      status: "blocked",
    });
    input.onBlocked?.();
    // biome-ignore lint/style/useErrorCause: CollectorStateReadError's constructor already forwards `error` into `super(message, { cause })`; biome does not recognize cause-threading through custom Error subclasses.
    throw new CollectorStateReadError(
      `failed to read prior state for ${input.config.sourceInstanceId}: ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

interface StreamConnectorIntoOutboxInput {
  abortSignal?: AbortSignal;
  batchSize: number;
  config: CollectorRunConfig;
  /** The owner's confirmed settings for this source, as the server sent them with the state. */
  connectorOptions?: Readonly<Record<string, unknown>>;
  /** Send what is queued, within one drain budget. */
  drainOutbox: () => Promise<DrainCollectorOutboxResult>;
  observation?: CollectorObservation;
  /** Called for each record the connector emits, so a run that then throws still knows it read something. */
  onRecordObserved?: () => void;
  outbox: LocalDeviceOutbox;
  policy: CollectorOutboxPolicy;
  priorState: Readonly<Record<string, unknown>>;
  runId: string;
  /** The server lists CONDITIONAL_RECORDS, so the connector is told that it may send conditions. */
  storesConditionalRecords: boolean;
  /** Whether a record the outbox lists as delivered may be passed by. */
  trustDeliveredRecords: boolean;
}

interface StreamConnectorIntoOutboxResult {
  bufferedState: Readonly<Record<string, unknown>>;
  bufferHighWaterMark: number;
  /** Whether this run's START requested version 1 store evidence. */
  coverageRequested: boolean;
  done: Extract<EmittedMessage, { type: "DONE" }> | null;
  duplicateStreamEvidence: ReadonlySet<string>;
  enqueuedBatches: number;
  recordsObservedByStream: ReadonlyMap<string, number>;
  recordsQueued: number;
  scanBudgetExceeded: boolean;
  /** Record batches acknowledged while the scan was still running. */
  sentBatches: number;
  skipCountByStream: ReadonlyMap<string, number>;
  streamEvidenceByStream: ReadonlyMap<string, Extract<EmittedMessage, { type: "STREAM_EVIDENCE" }>>;
}

/**
 * Validate a STREAM_EVIDENCE message against the connector's declared
 * capability and the protocol's outcome-count invariants, throwing with a
 * connector-attributed message on either violation. Split out of
 * `handleMessage` to keep that dispatcher's cognitive complexity within the
 * project's max.
 */
function assertValidStreamEvidence(
  message: Extract<EmittedMessage, { type: "STREAM_EVIDENCE" }>,
  connector: CollectorConnectorSpec
): void {
  if (!connector.protocol_capabilities.includes("STREAM_EVIDENCE")) {
    throw new Error(
      `${connector.connector_id} emitted STREAM_EVIDENCE without declaring the STREAM_EVIDENCE protocol capability`
    );
  }
  try {
    validateStreamEvidenceCounts(message);
    if (message.reference_only !== true) {
      throw new Error("STREAM_EVIDENCE must be reference-only");
    }
  } catch (error) {
    throw new Error(
      `${connector.connector_id} emitted STREAM_EVIDENCE with invalid outcome counts for stream '${message.stream}'`,
      { cause: error }
    );
  }
}

/**
 * Whether a DETAIL_COVERAGE report says that every item it weighed is covered.
 *
 * Such a report asks nothing of the collector, so the run continues, and it
 * adds no proof of its own. A report with a gap, an unaccounted key or a
 * shortfall must hold back the cursor or store a gap. The collector can do
 * neither, so that report still stops the run.
 */
function reportsNothingMissing(message: Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }>): boolean {
  if (!(Array.isArray(message.required_keys) && Array.isArray(message.hydrated_keys))) {
    return false;
  }
  const hydrated = new Set(message.hydrated_keys.map(String));
  return (
    message.reference_only === true &&
    (message.gap_keys ?? []).length === 0 &&
    message.required_keys.every((key) => hydrated.has(String(key))) &&
    message.considered === message.covered
  );
}

function buildTypedTerminalCoverageFacts(input: {
  connector: CollectorRunConfig["connector"];
  done: Extract<EmittedMessage, { type: "DONE" }> | null;
  durableAdmission: boolean;
  durableDebt: number;
  /**
   * Records of this import that the server kept as refused, in any of its runs. A receipt names no stream, so they hold
   * back every stream's claim.
   */
  recordsRefused: number;
  streamResult: StreamConnectorIntoOutboxResult;
}): readonly TerminalCoverageFact[] | null {
  if (input.done?.status !== "succeeded" || input.streamResult.scanBudgetExceeded) {
    return null;
  }
  if (!input.done.coverage) {
    return input.streamResult.coverageRequested ? [] : null;
  }

  const evidenceRequired = input.connector.protocol_capabilities.includes("STREAM_EVIDENCE");
  return input.done.coverage.streams.map((stream): TerminalCoverageFact => {
    const evidence = input.streamResult.streamEvidenceByStream.get(stream.stream);
    const skipCount = input.streamResult.skipCountByStream.get(stream.stream) ?? 0;
    const recordCount = input.streamResult.recordsObservedByStream.get(stream.stream) ?? 0;
    const evidenceConsistent =
      !input.streamResult.duplicateStreamEvidence.has(stream.stream) &&
      (evidence ? evidence.outcomes.emitted === recordCount : !evidenceRequired);
    let evidenceDebt = 0;
    if (evidence) {
      evidenceDebt = evidence.outcomes.gapped + evidence.outcomes.unaccounted + (evidenceConsistent ? 0 : 1);
    } else if (evidenceRequired) {
      evidenceDebt = 1;
    }
    const missing = skipCount + evidenceDebt + input.recordsRefused;
    const detailComplete = missing === 0;
    // Completeness and checkpoint eligibility are separate: this signal only
    // reflects whether the runtime admitted this run's durable effects.
    const checkpointEligible = input.durableAdmission;
    return {
      artifact_digest: input.connector.artifactDigest as string,
      manifest_fingerprint: input.connector.manifestFingerprint as string,
      runtime_accounting: {
        checkpoint_eligible: checkpointEligible,
        detail_complete: detailComplete,
        durable_admission: input.durableAdmission,
        outstanding_debt: Math.min(Number.MAX_SAFE_INTEGER, input.durableDebt + missing),
        stream_evidence_consistent: evidenceConsistent,
      },
      scoped: stream.scoped,
      stores: stream.stores.map((store) =>
        !detailComplete && store.status === "collected" ? { ...store, status: "partial" as const } : store
      ),
      stream: stream.stream,
    };
  });
}

/** Parse the optional terminal claim before it can enter a durable outbox row. */
export function validateRunCoverageVerdict(
  value: unknown,
  requestedStreams: readonly string[],
  collectionScope: string
): RunCoverageVerdict {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.collection_scope !== collectionScope ||
    !Array.isArray(value.streams)
  ) {
    throw new Error("DONE coverage version or collection scope is invalid");
  }
  const requested = new Set(requestedStreams);
  const seenStreams = new Set<string>();
  const streams: RunCoverageVerdict["streams"][number][] = [];
  for (const rawStream of value.streams) {
    if (
      !isRecord(rawStream) ||
      typeof rawStream.stream !== "string" ||
      !requested.has(rawStream.stream) ||
      seenStreams.has(rawStream.stream) ||
      typeof rawStream.scoped !== "boolean" ||
      !Array.isArray(rawStream.stores) ||
      rawStream.stores.length === 0
    ) {
      throw new Error("DONE coverage stream set is invalid");
    }
    seenStreams.add(rawStream.stream);
    const seenStores = new Set<string>();
    const stores: RunCoverageVerdict["streams"][number]["stores"][number][] = [];
    for (const rawStore of rawStream.stores) {
      if (
        !isRecord(rawStore) ||
        typeof rawStore.store !== "string" ||
        !rawStore.store.trim() ||
        seenStores.has(rawStore.store) ||
        !(["collected", "partial", "unavailable", "failed"] as readonly unknown[]).includes(rawStore.status)
      ) {
        throw new Error("DONE coverage store verdict is invalid");
      }
      seenStores.add(rawStore.store);
      stores.push({
        status: rawStore.status as RunCoverageVerdict["streams"][number]["stores"][number]["status"],
        store: rawStore.store,
      });
    }
    streams.push({ scoped: rawStream.scoped, stores, stream: rawStream.stream });
  }
  if (seenStreams.size !== requested.size) {
    throw new Error("DONE coverage is missing a requested stream");
  }
  return { collection_scope: collectionScope, streams, version: 1 };
}

/** Local collector has no durable blob transport, even for a declared emitter. */
function rejectUnsupportedHostBlob(
  message: Extract<EmittedMessage, { type: "BLOB" }>,
  connector: CollectorConnectorSpec
): never {
  if (!connector.protocol_capabilities.includes("BLOB")) {
    throw new Error(`${connector.connector_id} emitted BLOB without declaring the BLOB protocol capability`);
  }
  validateHostBlobMessage(message);
  throw new Error(`${connector.connector_id} emitted BLOB to a collector without blob transport support`);
}

/**
 * Drive the connector child process and translate its protocol output
 * into durable outbox rows incrementally.
 *
 * Memory bounds:
 *
 * - At most `batchSize` RECORD messages are held in the streaming buffer
 *   at any time; the buffer flushes to a durable record_batch outbox row
 *   as soon as it fills.
 * - STATE messages are projected per-stream (last-wins) into a small
 *   in-memory map keyed by stream name. The map size is bounded by the
 *   connector's declared in-scope streams; out-of-scope STATE is dropped
 *   with the same stderr warning the buffered implementation used.
 * - DONE retains only the final `DONE` message (one reference).
 *
 * Failure semantics:
 *
 * - If the child exits non-zero (or stdout streaming fails), the function
 *   throws. Before throwing, any RECORD messages already parsed and
 *   accepted — including a partial trailing batch smaller than batchSize —
 *   are flushed into a durable record_batch row so the next runner
 *   invocation can drain them. STATE is intentionally NOT turned into a
 *   checkpoint outbox row here — the caller only enqueues a checkpoint
 *   after the record drain succeeds, so a mid-stream crash cannot
 *   advance the destination checkpoint past acknowledged work.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: protocol transitions share one ordered durable-batch state machine.
async function streamConnectorIntoOutbox(
  input: StreamConnectorIntoOutboxInput
): Promise<StreamConnectorIntoOutboxResult> {
  throwIfAborted(input.abortSignal);

  // START is built before spawn: a START the builder refuses starts no child.
  const startMessage = buildCollectorStartMessage(
    input.config.connector.streams,
    input.config.connector.streamsToBackfill?.filter((stream) => input.config.connector.streams.includes(stream)),
    input.priorState,
    input.config.connector.resources,
    resolveScopedStreamTimeRanges(input.config.connector.scope, input.config.connector.timeScopableStreams),
    // Roots only reach the connector when it declared it enforces them, so
    // an unsupported connector cannot silently receive a boundary it will
    // ignore while the run still looks bounded.
    input.config.connector.enforcesSourceRoots === true ? resolveScopedSourceRoots(input.config.connector.scope) : [],
    collectorScopeFingerprint(input.config.connector.scope),
    connectorRequestsRunCoverage(input.config.connector) ? 1 : undefined
  );
  const capabilities = [
    ...(input.observation ? [OBSERVATION_CAPABILITY] : []),
    ...(input.storesConditionalRecords ? [CONDITIONAL_RECORDS_CAPABILITY] : []),
  ];
  if (capabilities.length > 0) {
    startMessage.protocol_capabilities = capabilities;
  }
  if (input.connectorOptions) {
    startMessage.connector_options = input.connectorOptions;
  }
  const child = spawnConnector(
    {
      ...input.config.connector,
      env: {
        ...input.config.connector.env,
        ...ownerOptionEnv(input.config.connector.optionNames, input.connectorOptions),
      },
    },
    {
      baseUrl: input.config.baseUrl,
      deviceToken: input.config.deviceToken,
      ...(input.config.runId ? { runId: input.config.runId } : {}),
    },
    input.config.executionRoot
  );
  const stderr = new BoundedStderrBuffer(COLLECTOR_STDERR_MAX_BYTES);
  const inScopeStreams = new Set(input.config.connector.streams);
  const bufferedState: Record<string, unknown> = {};
  let batchSeq = nextOutboxBatchSeq(input.outbox, input.config.sourceInstanceId);
  let pendingRecords: Extract<EmittedMessage, { type: "RECORD" }>[] = [];
  const pendingRecordIds = new Set<string>();
  let pendingHasNewRecord = false;
  /** Deletes an earlier run already delivered, until this scan shows whether their record comes back. */
  const heldDeletes = new Map<string, Extract<EmittedMessage, { type: "RECORD" }>>();
  const recordsObservedByStream = new Map<string, number>();
  const skipCountByStream = new Map<string, number>();
  const streamEvidenceByStream = new Map<string, Extract<EmittedMessage, { type: "STREAM_EVIDENCE" }>>();
  const duplicateStreamEvidence = new Set<string>();
  let bufferHighWaterMark = 0;
  let recordsQueued = 0;
  let recordsObserved = 0;
  let enqueuedBatches = 0;
  /** Batches with at least one record the server never had; these count toward the run limit. */
  let batchesWithNewRecords = 0;
  let batchesSinceDrain = 0;
  let sentBatches = 0;
  let done: Extract<EmittedMessage, { type: "DONE" }> | null = null;
  let scanBudgetExceeded = false;
  const newBatchBudgetUsed = (): boolean => batchesWithNewRecords >= input.policy.maxEnqueuedBatchesPerRun;
  // The size of the request that carries the waiting batch: everything around the records, then each record and a comma.
  const emptyRequestBytes = requestBytes(
    buildLocalDeviceIngestBatchRequest({
      batchId: `local-batch:${"0".repeat(64)}`,
      batchSeq: Number.MAX_SAFE_INTEGER,
      connectorId: input.config.connector.connector_id,
      deviceId: input.config.deviceId,
      records: [],
      sourceInstanceId: input.config.sourceInstanceId,
    })
  );
  let pendingBytes = emptyRequestBytes;
  const flushPendingBatch = (): void => {
    if (pendingRecords.length === 0) {
      return;
    }
    // Adding a new record is gated below, so a partial batch containing one
    // normally still has a batch available. Keep the final flush bounded too.
    if (pendingHasNewRecord && newBatchBudgetUsed()) {
      stopAtRunLimit();
      return;
    }
    const chunk = pendingRecords;
    const hasNewRecord = pendingHasNewRecord;
    pendingRecords = [];
    pendingRecordIds.clear();
    pendingHasNewRecord = false;
    pendingBytes = emptyRequestBytes;
    const batchId = buildOutboxBatchId({
      batchSeq,
      connectorId: input.config.connector.connector_id,
      records: chunk,
      sourceInstanceId: input.config.sourceInstanceId,
    });
    const envelopes = chunk.map((record) =>
      buildLocalDeviceRecordEnvelope({
        batchId,
        batchSeq,
        connectorId: input.config.connector.connector_id,
        deviceId: input.config.deviceId,
        record,
        sourceInstanceId: input.config.sourceInstanceId,
      })
    );
    input.outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: [input.config.connector.connector_id, batchSeq, batchId],
        sourceInstanceId: input.config.sourceInstanceId,
      }),
      kind: "record_batch",
      payload: {
        batchId,
        batchSeq,
        connectorId: input.config.connector.connector_id,
        deviceId: input.config.deviceId,
        records: envelopes,
        sourceInstanceId: input.config.sourceInstanceId,
      } satisfies RecordBatchPayload,
      sourceInstanceId: input.config.sourceInstanceId,
    });
    recordsQueued += envelopes.length;
    enqueuedBatches += 1;
    batchesSinceDrain += 1;
    batchSeq += 1;
    if (hasNewRecord) {
      batchesWithNewRecords += 1;
    }
  };
  const stopAtRunLimit = (): void => {
    if (!scanBudgetExceeded) {
      recordScanBudgetGap({ enqueuedBatches, input });
      scanBudgetExceeded = true;
    }
  };

  /**
   * The queue holds a full run limit of batches, but too few of them had a new
   * record to end the scan. Send them before the connector writes more. When
   * the server takes nothing more, stop here so the queue stays bounded.
   */
  const drainDuringScan = async (): Promise<void> => {
    child.stdout.pause();
    try {
      while (hasUnsentRecordBatches(input.outbox, input.config.sourceInstanceId)) {
        const drain = await input.drainOutbox();
        sentBatches += drain.sentByKind.record_batch ?? 0;
        if (drain.sent === 0) {
          break;
        }
      }
    } catch (error) {
      // A cancelled run is reported as cancelled once the child is gone.
      if (!input.abortSignal?.aborted) {
        throw error;
      }
      return;
    } finally {
      child.stdout.resume();
    }
    if (hasUnsentRecordBatches(input.outbox, input.config.sourceInstanceId)) {
      stopAtRunLimit();
    } else {
      batchesSinceDrain = 0;
    }
  };

  const addToBatch = (record: Extract<EmittedMessage, { type: "RECORD" }>, recordId: string, isNew = false): void => {
    const bytes =
      requestBytes(ingestWireRecord({ ...record, record_key: canonicalRecordKey(record.key) })) + ",".length;
    const { maxBatchBytes } = input.config.ingestLimits ?? DEFAULT_INGEST_REQUEST_LIMITS;
    if (pendingRecords.length > 0 && pendingBytes + bytes > maxBatchBytes) {
      flushPendingBatch();
      if (pendingRecords.length > 0) {
        return; // The run's batch limit is used up. The next run reads this record again.
      }
    }
    pendingBytes += bytes;
    pendingRecords.push(record);
    pendingRecordIds.add(recordId);
    pendingHasNewRecord ||= isNew;
    bufferHighWaterMark = Math.max(bufferHighWaterMark, pendingRecords.length);
    if (pendingRecords.length >= input.batchSize) {
      flushPendingBatch();
    }
  };

  /**
   * Queue a scanned record unless the server has it. A scan that starts over
   * reads a delete again although the record came back after it. That delete is
   * held: it goes out before other content of the record, or at the end of the
   * scan when the record did not come back.
   */
  const queueRecord = (message: Extract<EmittedMessage, { type: "RECORD" }>): void => {
    const digests = recordDeliveryDigests({
      data: message.data,
      ...(message.op === "delete" ? { op: message.op } : {}),
      ...recordConditions(message),
      record_key: canonicalRecordKey(message.key),
      stream: message.stream,
    });
    const recordId = Buffer.from(digests.record).toString("hex");
    const delivery = input.outbox.deliveryStatus({ digests, sourceInstanceId: input.config.sourceInstanceId });
    if (delivery === "changed_after_delete" && message.op === "delete") {
      heldDeletes.set(recordId, message);
      return;
    }
    const heldDelete = heldDeletes.get(recordId);
    heldDeletes.delete(recordId);
    // The server may have kept a record whose delete names replacements it did not have yet, so that delete is asked again.
    if (
      delivery === "same" &&
      input.trustDeliveredRecords &&
      !pendingRecordIds.has(recordId) &&
      message.replaced_by === undefined
    ) {
      return;
    }
    // A full new-record budget is not itself an incomplete scan. Already
    // acknowledged, unchanged records can still be skipped above. Any
    // further record requiring delivery (including a changed record or a
    // held delete with its successor) belongs to the next run.
    if (newBatchBudgetUsed()) {
      stopAtRunLimit();
      return;
    }
    if (heldDelete) {
      addToBatch(heldDelete, recordId);
    }
    // A run stopped by the delete leaves the record to the next one.
    if (!scanBudgetExceeded) {
      addToBatch(message, recordId, delivery === "new");
    }
  };

  const drainWhenQueueIsFull = async (): Promise<void> => {
    if (!scanBudgetExceeded && batchesSinceDrain >= input.policy.maxEnqueuedBatchesPerRun) {
      await drainDuringScan();
    }
  };

  const queueHeldDeletes = async (): Promise<void> => {
    for (const [recordId, heldDelete] of heldDeletes) {
      if (scanBudgetExceeded) {
        return;
      }
      if (newBatchBudgetUsed()) {
        // This delete did not fit in the finished scan. Leave the cursor
        // uncommitted so the next run can replay it.
        stopAtRunLimit();
        return;
      }
      addToBatch(heldDelete, recordId);
      await drainWhenQueueIsFull();
    }
  };

  const notifyOnMessage = (message: EmittedMessage): void => {
    if (!input.config.onMessage) {
      return;
    }
    try {
      input.config.onMessage(message);
    } catch {
      // The observer is a read-only reporting tap (e.g. CLI progress
      // output); a bug in it must never break the run.
    }
  };

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one ordered protocol handler keeps terminal and record state transitions together.
  const handleMessage = (message: EmittedMessage): void => {
    notifyOnMessage(message);
    if (done !== null) {
      throw new Error(`${input.config.connector.connector_id} emitted ${message.type} after terminal DONE`);
    }
    const leftOut =
      "stream" in message && Boolean(message.stream && input.config.connector.leftOutStreams?.includes(message.stream));
    if (leftOut && message.type !== "STATE") {
      // Not asked for, sent anyway. DONE counts what the connector sent, stored or not.
      recordsObserved += message.type === "RECORD" ? 1 : 0;
      return;
    }
    if (message.type === "RECORD") {
      recordsObserved += 1;
      input.onRecordObserved?.();
      recordsObservedByStream.set(message.stream, (recordsObservedByStream.get(message.stream) ?? 0) + 1);
      queueRecord(input.storesConditionalRecords ? message : withoutConditions(message));
      return;
    }
    if (message.type === "STATE") {
      // The place of a left-out kind is saved: connectors keep the place of a kept kind there too.
      if (!(leftOut || inScopeStreams.has(message.stream))) {
        process.stderr.write(
          `${input.config.connector.connector_id} dropped out-of-scope STATE for stream '${message.stream}'\n`
        );
        return;
      }
      bufferedState[message.stream] = message.cursor;
      return;
    }
    if (message.type === "STREAM_EVIDENCE") {
      assertValidStreamEvidence(message, input.config.connector);
      if (!inScopeStreams.has(message.stream)) {
        throw new Error(`${input.config.connector.connector_id} emitted STREAM_EVIDENCE outside its requested streams`);
      }
      if (streamEvidenceByStream.has(message.stream)) {
        duplicateStreamEvidence.add(message.stream);
      } else {
        streamEvidenceByStream.set(message.stream, message);
      }
      return;
    }
    if (message.type === "SKIP_RESULT") {
      if (!inScopeStreams.has(message.stream)) {
        throw new Error(`${input.config.connector.connector_id} emitted SKIP_RESULT outside its requested streams`);
      }
      skipCountByStream.set(message.stream, (skipCountByStream.get(message.stream) ?? 0) + 1);
      return;
    }
    if (message.type === "DETAIL_COVERAGE" && reportsNothingMissing(message)) {
      if (!inScopeStreams.has(message.stream)) {
        throw new Error(`${input.config.connector.connector_id} emitted DETAIL_COVERAGE outside its requested streams`);
      }
      return;
    }
    if (message.type === "DETAIL_GAP" || message.type === "DETAIL_COVERAGE") {
      throw new Error(`${input.config.connector.connector_id} emitted unsupported ${message.type} to local collector`);
    }
    if (message.type === "DONE") {
      if (message.coverage === undefined) {
        done = message;
        return;
      }
      // Only the scope string START actually sent can be echoed.
      const requestedScope = startMessage.run_coverage_version === 1 ? startMessage.collection_scope : undefined;
      if (requestedScope === undefined) {
        throw new Error(`${input.config.connector.connector_id} emitted unrequested DONE coverage`);
      }
      if (message.records_emitted !== recordsObserved) {
        throw new Error(`${input.config.connector.connector_id} DONE coverage contradicted emitted record count`);
      }
      if (message.status !== "succeeded") {
        throw new Error(`${input.config.connector.connector_id} emitted coverage on failed DONE`);
      }
      done = {
        ...message,
        coverage: validateRunCoverageVerdict(message.coverage, input.config.connector.streams, requestedScope),
      };
    }
  };

  // One bounded stop for every path that ends the child early: cancel, scan
  // budget and unreadable output. SIGTERM first; SIGKILL after a grace period
  // if the process has still not exited (child.killed only says a signal was
  // sent, not that the process ended).
  let stopRequested = false;
  const stopChild = () => {
    if (stopRequested) {
      return;
    }
    stopRequested = true;
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore — child already exited
    }
    const escalate = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
    }, 1000);
    escalate.unref?.();
    child.once("exit", () => clearTimeout(escalate));
  };
  const abortListener = input.abortSignal ? stopChild : null;
  if (input.abortSignal && abortListener) {
    input.abortSignal.addEventListener("abort", abortListener, { once: true });
  }

  const exitPromise = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  // Settles when the direct child is gone (or never started), so a failed run
  // can wait out the bounded stop before it reports the failure.
  const childGone = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const outputPromise = (async () => {
    const lines = new JsonlLineReader(child.stdout);
    let lineNumber = 0;
    for await (const line of lines) {
      lineNumber += 1;
      if (!line.trim()) {
        continue;
      }
      const message = readCollectorProtocolLine(line, lineNumber, input);
      if (message === null) {
        continue;
      }
      if (message.type === "BLOB") {
        rejectUnsupportedHostBlob(message, input.config.connector);
      }
      handleMessage(message);
      await drainWhenQueueIsFull();
      if (scanBudgetExceeded) {
        stopChild();
        break;
      }
    }
    // `done` is assigned by the protocol callback, which local flow analysis does not see.
    if ((done as Extract<EmittedMessage, { type: "DONE" }> | null)?.status === "succeeded") {
      await queueHeldDeletes();
    }
  })();
  child.stdin.on("error", () => {
    // Missing commands or early child exits can close stdin before the
    // START line is accepted. The child error/exit path below is the
    // actionable diagnostic; do not mask it with EPIPE.
  });
  child.stderr.on("data", (chunk: Buffer) => {
    // An observation-enabled connector's raw diagnostic output is private;
    // it must not reach the remotely uploaded child-failure gap details.
    if (!input.observation) {
      stderr.push(chunk);
    }
  });
  child.stdin.end(stringifyForJsonl(startMessage));

  let exitCode: number | null;
  try {
    [exitCode] = await Promise.all([exitPromise, outputPromise]);
  } catch (error) {
    if (input.abortSignal && abortListener) {
      input.abortSignal.removeEventListener("abort", abortListener);
    }
    // Unreadable output ends the run but not the process; stop it so it does
    // not keep running unsupervised, and do not report the failure until it
    // has exited.
    stopChild();
    await childGone;
    // Records already parsed and accepted before the failure must reach the
    // durable outbox; the next runner pass will drain them. State stays
    // buffered-only so the checkpoint cannot advance past acknowledged work.
    flushPendingBatch();
    const details = sanitizeCollectorGapDetails(error instanceof Error ? error.message : String(error));
    recordConnectorChildFailureGap({
      details,
      enqueuedBatches,
      input,
    });
    throw new Error(
      `${input.config.connector.connector_id} connector failed to start or stream output: ${details || "unknown error"}`,
      { cause: error }
    );
  } finally {
    input.observation?.persist(input.runId, input.abortSignal?.aborted === true);
  }
  if (input.abortSignal && abortListener) {
    input.abortSignal.removeEventListener("abort", abortListener);
  }
  if (input.abortSignal?.aborted) {
    flushPendingBatch();
    throw input.abortSignal.reason instanceof Error
      ? input.abortSignal.reason
      : new DOMException("Aborted", "AbortError");
  }
  // `done` is assigned by the nested protocol callback; TypeScript's local
  // flow analysis cannot observe that closure write, so retain its declared
  // protocol union at this boundary.
  const terminalDone = done as Extract<EmittedMessage, { type: "DONE" }> | null;
  throwIfConnectorExitedUncleanly({
    enqueuedBatches,
    exitCode,
    flushPendingBatch,
    input,
    scanBudgetExceeded,
    stderr,
    terminalDone,
  });

  // A zero exit only proves that the process stopped cleanly. It does not
  // prove that the requested inventory completed. Do not let a pre-DONE STATE
  // become a server checkpoint unless the connector explicitly terminally
  // succeeded; failed or missing DONE keeps the prior proof invalidated by a
  // durable recovery gap.
  if (!scanBudgetExceeded && terminalDone?.status !== "succeeded") {
    flushPendingBatch();
    const details = terminalDone?.status === "failed" ? "terminal DONE reported failed" : MISSING_COLLECTOR_DONE;
    recordConnectorChildFailureGap({ details, enqueuedBatches, input });
    throw new Error(`${input.config.connector.connector_id} ${details}`);
  }

  flushPendingBatch();

  return {
    bufferedState: Object.freeze(scanBudgetExceeded ? {} : { ...bufferedState }),
    bufferHighWaterMark,
    coverageRequested: startMessage.run_coverage_version === 1,
    done: scanBudgetExceeded ? null : done,
    duplicateStreamEvidence,
    enqueuedBatches,
    recordsObservedByStream,
    recordsQueued,
    scanBudgetExceeded,
    sentBatches,
    skipCountByStream,
    streamEvidenceByStream,
  };
}

const RECORD_CONDITION_FIELDS: ReadonlySet<string> = new Set(["missing_fields", "only_if_absent", "replaced_by"]);

/** A connector that was not told of CONDITIONAL_RECORDS sends no conditions. A host without it drops them. */
function withoutConditions(
  message: Extract<EmittedMessage, { type: "RECORD" }>
): Extract<EmittedMessage, { type: "RECORD" }> {
  const plain = Object.entries(message).filter(([field]) => !RECORD_CONDITION_FIELDS.has(field));
  return Object.fromEntries(plain) as typeof message;
}

function readCollectorProtocolLine(
  line: string,
  lineNumber: number,
  input: StreamConnectorIntoOutboxInput
): EmittedMessage | null {
  if (input.observation) {
    return input.observation.readLine(line, lineNumber);
  }
  return parseConnectorProtocolLine(line, lineNumber, input.config.connector.connector_id);
}

export function parseConnectorProtocolLine(
  line: string,
  lineNumber: number,
  connectorId: string
): EmittedMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch (error) {
    // Even a malformed legacy OBSERVATION frame must not reach the debug tap.
    if (OBSERVATION_TYPE_TEXT_RE.test(line)) {
      return null;
    }
    const debugPath = writeConnectorProtocolDebugLine({
      connectorId,
      error,
      line,
      lineNumber,
    });
    const suffix = debugPath ? `; raw line saved to ${debugPath}` : "";
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} at connector protocol line ${lineNumber} (${line.length} chars)${suffix}`,
      { cause: error }
    );
  }
  if (isRecord(value)) {
    if (value.type === OBSERVATION_CAPABILITY) {
      return null;
    }
    // Outside the JSON catch: a malformed terminal must not reach the raw debug tap.
    assertCollectorDoneStatus(value);
  }
  return value as EmittedMessage;
}

function writeConnectorProtocolDebugLine(input: {
  connectorId: string;
  error: unknown;
  line: string;
  lineNumber: number;
}): string | null {
  const dir = process.env[CONNECTOR_PROTOCOL_DEBUG_DIR_ENV]?.trim();
  if (!dir) {
    return null;
  }
  try {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const path = join(dir, `${input.connectorId}-${Date.now()}-${randomUUID()}.json`);
    writeFileSync(
      path,
      `${JSON.stringify(
        {
          connector_id: input.connectorId,
          error: input.error instanceof Error ? input.error.message : String(input.error),
          line: input.line,
          line_length: input.line.length,
          line_number: input.lineNumber,
        },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );
    return path;
  } catch {
    return null;
  }
}

function throwIfConnectorExitedUncleanly(input: {
  enqueuedBatches: number;
  exitCode: number | null;
  flushPendingBatch: () => void;
  input: StreamConnectorIntoOutboxInput;
  scanBudgetExceeded: boolean;
  stderr: BoundedStderrBuffer;
  terminalDone: Extract<EmittedMessage, { type: "DONE" }> | null;
}): void {
  if (input.exitCode === 0 || input.scanBudgetExceeded) {
    return;
  }
  input.flushPendingBatch();
  // The connector protocol lets a child report its own failure reason via a
  // terminal DONE{status:"failed", error:{message}} on stdout before it
  // exits non-zero. That message is the connector's own diagnosis (e.g. a
  // missing source directory) and is far more useful than an empty stderr
  // buffer — prefer it when present instead of the generic exit-code/stderr
  // fallback, which previously discarded it unconditionally.
  const doneMessage = input.terminalDone?.status === "failed" ? input.terminalDone.error?.message : undefined;
  const details = sanitizeCollectorGapDetails(
    doneMessage ? doneMessage : `exit ${input.exitCode}: ${input.stderr.toString().trim()}`
  );
  recordConnectorChildFailureGap({
    details,
    enqueuedBatches: input.enqueuedBatches,
    input: input.input,
  });
  throw new Error(
    `${input.input.config.connector.connector_id} connector exited ${input.exitCode}: ${details || "unknown error"}`
  );
}

function recordScanBudgetGap(input: { enqueuedBatches: number; input: StreamConnectorIntoOutboxInput }): void {
  ensureCollectorGapRow({
    clock: () => new Date(),
    connectorId: input.input.config.connector.connector_id,
    details: `enqueued ${input.enqueuedBatches} batches >= run batch limit ${input.input.policy.maxEnqueuedBatchesPerRun}`,
    outbox: input.input.outbox,
    reason: "policy_budget",
    retryable: true,
    ...(input.input.config.runId ? { runId: input.input.config.runId } : {}),
    sourceInstanceId: input.input.config.sourceInstanceId,
  });
}

/**
 * Persist a `connector_child_failure` gap row when the connector child
 * crashes. Even a zero-record crash invalidates the prior coverage proof:
 * a full local inventory was attempted but did not terminally commit.
 */
function recordConnectorChildFailureGap(input: {
  details: string;
  enqueuedBatches: number;
  input: StreamConnectorIntoOutboxInput;
}): void {
  ensureOpenFailureGapRow({
    clock: () => new Date(),
    connectorId: input.input.config.connector.connector_id,
    details: input.details,
    outbox: input.input.outbox,
    reason: "connector_child_failure",
    retryable: true,
    ...(input.input.config.runId ? { runId: input.input.config.runId } : {}),
    sourceInstanceId: input.input.config.sourceInstanceId,
  });
}

type TerminalEvidence =
  { facts: readonly TerminalCollectionFact[]; version: 1 } | { facts: readonly TerminalCoverageFact[]; version: 2 };

/**
 * The server binds one terminal record to one run identity. A caller that
 * reuses a run id across passes already has that record in the outbox, so a
 * later pass of the same run must not send a second, different one.
 */
function hasTerminalRecordForRun(outbox: LocalDeviceOutbox, config: CollectorRunConfig): boolean {
  if (!config.runId) {
    return false;
  }
  return outbox
    .listByKind({ kind: "terminal_run_commit", sourceInstanceId: config.sourceInstanceId })
    .some((item) => isRecord(item.payload) && item.payload.run_id === config.runId);
}

function hasCheckpointWork(
  state: Readonly<Record<string, unknown>>,
  terminalEvidence: TerminalEvidence | null
): boolean {
  return Object.keys(state).length !== 0 || Boolean(terminalEvidence);
}

/**
 * The state in messages of at most `maxBytes`: a stream is never divided, so one that is larger goes alone.
 * The server stores each stream's state in its own row, so the streams can arrive one after the other.
 */
function splitStateByStream(
  state: Readonly<Record<string, unknown>>,
  maxBytes: number
): Readonly<Record<string, unknown>>[] {
  const parts: Record<string, unknown>[] = [];
  let size = 0;
  for (const [stream, cursor] of Object.entries(state)) {
    const bytes = Buffer.byteLength(JSON.stringify(cursor) ?? "") + stream.length;
    if (parts.length === 0 || size + bytes > maxBytes) {
      parts.push({});
      size = 0;
    }
    (parts.at(-1) as Record<string, unknown>)[stream] = cursor;
    size += bytes;
  }
  return parts;
}

function enqueuePlainCheckpoint(
  input: { config: CollectorRunConfig; outbox: LocalDeviceOutbox },
  state: Readonly<Record<string, unknown>>,
  part = 0
): LocalDeviceOutboxItem {
  const { connector, runId, checkpointOperationId, sourceInstanceId } = input.config;
  return input.outbox.enqueue({
    id: buildLocalDeviceOutboxId({
      kind: "checkpoint",
      parts: [
        "operation-v1",
        connector.connector_id,
        runId ?? null,
        checkpointOperationId ?? randomUUID(),
        ...(part > 0 ? [String(part)] : []),
      ],
      sourceInstanceId,
    }),
    kind: "checkpoint",
    payload: { connectorId: connector.connector_id, sourceInstanceId, state } satisfies CheckpointPayload,
    sourceInstanceId,
  });
}

/** A part of a state change is one message; the server's limit for a message is far above this. */
const MAX_STATE_CHANGES_PART_BYTES = 4_000_000;

/**
 * A run's state as what changed since it was read, in parts. A stream with a key that no operation path may name
 * stays whole.
 */
function stateChangesSince(
  state: Readonly<Record<string, unknown>>,
  base: StateBase,
  { maxStateMessageBytes = MAX_STATE_CHANGES_PART_BYTES }: CollectorOutboxPolicy
): { parts: ReturnType<typeof packStateOperations>; whole: Readonly<Record<string, unknown>> } {
  const compared: [string, unknown][] = [];
  const whole: [string, unknown][] = [];
  // A STATE message without a cursor saves nothing.
  for (const [stream, cursor] of Object.entries(state).filter(([, value]) => value !== undefined)) {
    (canSendAsOperations(stream, base.state[stream], cursor) ? compared : whole).push([stream, cursor]);
  }
  return {
    parts: packStateOperations(
      stateDifference(base.state, Object.fromEntries(compared)),
      Math.min(maxStateMessageBytes, MAX_STATE_CHANGES_PART_BYTES)
    ),
    whole: Object.fromEntries(whole),
  };
}

/** Each part is a checkpoint row of its own, so it goes out behind the run's batches and in order. */
function enqueueStateChanges(
  input: { config: CollectorRunConfig; outbox: LocalDeviceOutbox },
  parts: ReturnType<typeof packStateOperations>,
  baseVersion: string
): string[] {
  const { connector, sourceInstanceId } = input.config;
  const id = randomUUID();
  return parts.map((operations, index) => {
    const changes = { base_version: baseVersion, id, operations, part: index + 1, parts: parts.length };
    return input.outbox.enqueue({
      id: buildLocalDeviceOutboxId({ kind: "checkpoint", parts: ["changes-v1", id, String(index)], sourceInstanceId }),
      kind: "checkpoint",
      // The empty state is all that an older collector, after a downgrade, would send of this row.
      payload: {
        changes,
        connectorId: connector.connector_id,
        sourceInstanceId,
        state: {},
      } satisfies CheckpointPayload,
      sourceInstanceId,
    }).id;
  });
}

function enqueueTerminalRecord(
  input: {
    bufferedState: Readonly<Record<string, unknown>>;
    config: CollectorRunConfig;
    outbox: LocalDeviceOutbox;
    runId: string;
    terminalRunBoundary: string;
    terminalRunConnectorInstanceId: string;
  },
  evidence: TerminalEvidence
): LocalDeviceOutboxItem {
  const { sourceInstanceId } = input.config;
  const identity = {
    collection_boundary: input.terminalRunBoundary,
    connector_id: input.config.connector.connector_id,
    connector_instance_id: input.terminalRunConnectorInstanceId,
    device_id: input.config.deviceId,
    run_id: input.runId,
    source_instance_id: sourceInstanceId,
    state_delta: input.bufferedState,
    ...(evidence.version === 1
      ? { terminal_facts: evidence.facts, version: 1 as const }
      : { terminal_facts: evidence.facts, version: 2 as const }),
  };
  const commitId = `terminal-commit:${hashCanonicalJson(identity)}`;
  return input.outbox.enqueue({
    id: buildLocalDeviceOutboxId({ kind: "terminal_run_commit", parts: [commitId], sourceInstanceId }),
    kind: "terminal_run_commit",
    payload: { ...identity, commit_id: commitId } satisfies TerminalRunCommitPayload,
    sourceInstanceId,
  });
}

/**
 * Queue the messages that save a run's state: the ones that go ahead, and the last one, which is the terminal record
 * or the plain checkpoint of a run without one.
 */
function queueRunPosition(
  input: Parameters<typeof maybeCommitCheckpoint>[0],
  state: Readonly<Record<string, unknown>>
): { aheadIds: string[]; last: LocalDeviceOutboxItem | null } {
  // To a server that takes changes, only what changed goes out. A stream that no path can name goes whole.
  const changes = input.stateBase ? stateChangesSince(state, input.stateBase, input.policy) : null;
  const changeIds =
    changes && input.stateBase ? enqueueStateChanges(input, changes.parts, input.stateBase.version) : [];
  const parts = splitStateByStream(
    changes?.whole ?? state,
    input.policy.maxStateMessageBytes ?? Number.POSITIVE_INFINITY
  );
  // The last message carries the state itself when that fits; a terminal record goes without it when it must not
  // carry it or when it is too large.
  const inLast = input.withheldState || (input.terminalEvidence && parts.length > 1) ? {} : (parts.pop() ?? {});
  const aheadIds = [...changeIds, ...parts.map((part, index) => enqueuePlainCheckpoint(input, part, index + 1).id)];
  if (input.terminalEvidence) {
    return { aheadIds, last: enqueueTerminalRecord({ ...input, bufferedState: inLast }, input.terminalEvidence) };
  }
  const needsLast = !changes || Object.keys(inLast).length > 0;
  return { aheadIds, last: needsLast ? enqueuePlainCheckpoint(input, inLast) : null };
}

/** What a run passes on to each sending of the queue, when it was given. */
function sendingOptions(config: CollectorRunConfig): Pick<DrainCollectorOutboxInput, "copiedRowIds" | "ingestLimits"> {
  return {
    ...(config.copiedRowIds ? { copiedRowIds: config.copiedRowIds } : {}),
    ...(config.ingestLimits ? { ingestLimits: config.ingestLimits } : {}),
  };
}

async function maybeCommitCheckpoint(input: {
  afterRecordsSummary: LocalDeviceOutboxSummary;
  bufferedState: Readonly<Record<string, unknown>>;
  client: Pick<
    LocalDeviceClient,
    "ackLocalCollectorGap" | "commitTerminalRun" | "heartbeat" | "ingestBatch" | "putSourceInstanceState"
  > &
    Partial<Pick<LocalDeviceClient, "getSourceInstanceState" | "putSourceInstanceStateChanges">>;
  config: CollectorRunConfig;
  holderId: string;
  outbox: LocalDeviceOutbox;
  pacing: DrainPacing;
  policy: CollectorOutboxPolicy;
  runId: string;
  stateBase: StateBase | null;
  terminalEvidence: TerminalEvidence | null;
  terminalRunBoundary: string;
  terminalRunConnectorInstanceId: string;
  /** State the terminal record must not carry, because part of the scan was not delivered yet. */
  withheldState?: Readonly<Record<string, unknown>>;
}): Promise<{
  flushedState: Readonly<Record<string, unknown>> | null;
  statePutFailed: boolean;
}> {
  if (!hasCheckpointWork(input.bufferedState, input.terminalEvidence)) {
    return { flushedState: null, statePutFailed: false };
  }

  // Queued first, so a crash between the two rows cannot lose the position.
  // Like the terminal record, it is sent only after every earlier batch and
  // gap is acknowledged, in whichever run that happens.
  const state = input.withheldState ?? input.bufferedState;
  const { aheadIds, last: queuedCheckpoint } = queueRunPosition(input, state);
  if (queuedCheckpoint?.kind === "checkpoint" && queuedCheckpoint.status === "succeeded") {
    return { flushedState: null, statePutFailed: false };
  }
  // Nothing changed and no record to commit: the server already has this state.
  if (!queuedCheckpoint && aheadIds.length === 0) {
    return { flushedState: Object.freeze({ ...state }), statePutFailed: false };
  }

  const checkpointDrain = await drainCollectorOutbox({
    ...(input.config.abortSignal ? { abortSignal: input.config.abortSignal } : {}),
    client: input.client,
    connectorId: input.config.connector.connector_id,
    ...sendingOptions(input.config),
    holderId: input.holderId,
    outbox: input.outbox,
    pacing: input.pacing,
    policy: input.policy,
    sourceInstanceId: input.config.sourceInstanceId,
  });
  const checkpointAfter = queuedCheckpoint ? input.outbox.get(queuedCheckpoint.id) : null;
  // The terminal record can be acknowledged while the server refused a
  // position in its own row. The run is committed only when all are. A part of a change that the server refused is
  // no longer in the queue.
  const openAhead = aheadIds.map((id) => input.outbox.get(id)).filter((item) => item?.status !== "succeeded");
  const accepted = !queuedCheckpoint || checkpointAfter?.status === "succeeded";
  if (accepted) {
    if (queuedCheckpoint?.kind === "terminal_run_commit") {
      // Retirement is deliberately downstream of the acknowledged replacement:
      // a failed or unacknowledged rebuild leaves the old terminal evidence
      // active and inspectable.
      input.outbox.retireDeadLetteredTerminalCommits({
        collectionBoundary: input.terminalRunBoundary,
        connectorId: input.config.connector.connector_id,
        connectorInstanceId: input.terminalRunConnectorInstanceId,
        replacementId: queuedCheckpoint.id,
        sourceInstanceId: input.config.sourceInstanceId,
      });
    }
    if (openAhead.length === 0) {
      return { flushedState: Object.freeze({ ...state }), statePutFailed: false };
    }
  }
  const waiting = checkpointAfter ?? openAhead[0];
  if (waiting && hasCheckpointPredecessorBlockingWork(input.outbox, waiting)) {
    return { flushedState: null, statePutFailed: false };
  }
  await reportUncommittedCheckpoint(input, checkpointDrain, accepted ? (openAhead[0] ?? null) : checkpointAfter);
  return { flushedState: null, statePutFailed: true };
}

/** Say, to the server and in the log, that a checkpoint this run queued was not accepted. */
async function reportUncommittedCheckpoint(
  input: { client: Pick<LocalDeviceClient, "heartbeat">; config: CollectorRunConfig; outbox: LocalDeviceOutbox },
  drain: DrainCollectorOutboxResult,
  item: LocalDeviceOutboxItem | null
): Promise<void> {
  const { connector, sourceInstanceId } = input.config;
  const summary = input.outbox.summary({ sourceInstanceId });
  // Only a refused place leaves the queue without being accepted. A place that changed meanwhile is refused too, but the
  // next run settles that by itself: the size alone needs a person.
  const reason = !item && drain.placeTooLarge ? "saved_place_refused" : null;
  const refusal = drain.placeTooLarge ? "refused as too large" : "refused; the next run reads it again";
  const kind = item?.kind === "terminal_run_commit" ? "terminal_run_commit_unacknowledged" : reason;
  await safeHeartbeat(input.client, {
    connector_id: connector.connector_id,
    ...(kind ? { last_error: { kind } } : {}),
    outbox: buildHeartbeatOutboxDiagnostics(summary, {
      backlogOpen: countOpenBacklogGaps(input.outbox, sourceInstanceId),
      reading: input.outbox.readingDiagnostics(sourceInstanceId),
    }),
    records_pending: pendingOutboxWorkCount(summary),
    source_instance_id: sourceInstanceId,
    status: "retrying",
  });
  process.stderr.write(
    `${connector.connector_id} ${item?.kind ?? "checkpoint"} not yet committed (drained ${drain.sent} this pass; ${item ? (item.last_error ?? "no error") : refusal})\n`
  );
}

async function recoverResolvedLocalCollectorGaps(input: {
  client: Pick<LocalDeviceClient, "recoverLocalCollectorGap">;
  config: CollectorRunConfig;
  outbox: LocalDeviceOutbox;
  /** The gap reasons this run resolved. */
  reasons: readonly GapReason[];
}): Promise<void> {
  if (input.reasons.length === 0) {
    return;
  }
  if (hasCheckpointBlockingOutboxWork(input.outbox, input.config.sourceInstanceId)) {
    return;
  }
  const succeededGaps = input.outbox.listByKind({
    kind: "gap",
    sourceInstanceId: input.config.sourceInstanceId,
    statuses: ["succeeded"],
  });
  for (const item of succeededGaps) {
    const payload = readGapPayloadOrWarn(item, input.config.connector.connector_id);
    if (!(payload && input.reasons.includes(payload.reason))) {
      continue;
    }
    try {
      await input.client.recoverLocalCollectorGap({
        connector_id: payload.connectorId,
        reason: payload.reason,
        source_instance_id: payload.sourceInstanceId,
        ...(input.config.runId ? { recovered_run_id: input.config.runId } : {}),
        ...(payload.stream ? { stream: payload.stream } : {}),
        ...(payload.streamBoundary ? { stream_boundary: payload.streamBoundary } : {}),
      });
      input.outbox.deleteSucceeded(item.id);
    } catch (error) {
      process.stderr.write(
        `${input.config.connector.connector_id} local gap recovery deferred for ${item.id}: ${
          error instanceof Error ? error.message : String(error)
        }\n`
      );
    }
  }
}

function readGapPayloadOrWarn(item: LocalDeviceOutboxItem, connectorId: string): GapPayload | null {
  try {
    return assertGapPayload(item.payload, item.id);
  } catch (error) {
    process.stderr.write(
      `${connectorId} skipped malformed succeeded gap recovery ${item.id}: ${
        error instanceof Error ? error.message : String(error)
      }\n`
    );
    return null;
  }
}

async function safeHeartbeat(
  client: Pick<LocalDeviceClient, "heartbeat">,
  request: Parameters<LocalDeviceClient["heartbeat"]>[0]
): Promise<void> {
  try {
    // Stamp the build-derived agent version on every best-effort heartbeat too
    // (corrective post-throw, skip-for-backlog, state-read block), so a host
    // that only ever reports via these paths still surfaces its build. An
    // explicitly-provided value is preserved.
    await client.heartbeat({
      agent_version: COLLECTOR_AGENT_VERSION,
      ...request,
    });
  } catch {
    // Heartbeat is best-effort here; the caller is already handling a more
    // important failure and we do not want to mask it with a heartbeat error.
  }
}

/**
 * Per-stream time bounds for a scoped run, keyed by stream name.
 *
 * The runner does not decide which streams a bound applies to — that is the
 * connector's declared `time_scopable_streams`, mirrored from its manifest's
 * `consent_time_field`. The runner's job is transport: put the declared bound
 * on exactly those streams, so the connector runtime's existing generic
 * emission gate (`connector-runtime.ts`) enforces it without any connector
 * knowledge here.
 */
export type CollectorStreamTimeRanges = Readonly<Record<string, { readonly since: string }>>;

/**
 * Stable identity for a declared boundary, stamped onto terminal evidence.
 *
 * MUST stay byte-identical to `@pdpp/reference-contract`'s
 * `collectionScopeFingerprint` — the server compares the two to decide whether
 * stored proof still describes the currently-declared scope, so any drift would
 * silently invalidate valid proof (or, worse, validate stale proof). A
 * cross-implementation test pins them together.
 *
 * `unscoped` is a real value: a full pass is a declared boundary too, so
 * introducing a bound over one is detectable as a change.
 */
export function collectorScopeFingerprint(scope: CollectionScope | null | undefined): string {
  const since = typeof scope?.since === "string" ? scope.since.trim() : "";
  const validSince = since && !Number.isNaN(Date.parse(since)) ? since : "";
  const roots = Array.isArray(scope?.source_roots)
    ? [
        ...new Set(scope.source_roots.filter((root) => typeof root === "string" && root.trim()).map((r) => r.trim())),
      ].sort(compareStrings)
    : [];
  const parts: string[] = [];
  if (validSince) {
    parts.push(`since=${validSince}`);
  }
  if (roots.length > 0) {
    parts.push(`roots=${roots.join(",")}`);
  }
  return parts.length > 0 ? parts.join(";") : "unscoped";
}

/**
 * Resolve an owner-declared boundary into the per-stream bounds a START may
 * carry, given what the connector declared it can prove a bound against.
 *
 * The asymmetry is the honesty rule, not an oversight: a `since` lands ONLY on
 * streams in `timeScopableStreams`. Putting one on a stream with no time field
 * would hand the runtime's emission gate a field the record does not have — the
 * bound would match everything while the run reported itself as scoped, which
 * is a fabricated boundary. Such streams are collected whole and reported as
 * out-of-scope instead.
 */
export function resolveScopedStreamTimeRanges(
  scope: CollectionScope | null | undefined,
  timeScopableStreams: readonly string[] = []
): CollectorStreamTimeRanges {
  const since = typeof scope?.since === "string" ? scope.since.trim() : "";
  if (!since || Number.isNaN(Date.parse(since))) {
    return {};
  }
  const ranges: Record<string, { since: string }> = {};
  for (const stream of timeScopableStreams) {
    ranges[stream] = { since };
  }
  return Object.freeze(ranges);
}

/**
 * Resolve the owner-declared path roots a run must stay inside.
 *
 * Unlike a time bound, roots apply to every stream a connector enumerates:
 * membership is decidable from the path itself, so no manifest time field is
 * needed to prove it. Empty means no path narrowing.
 */
export function resolveScopedSourceRoots(scope: CollectionScope | null | undefined): readonly string[] {
  if (!Array.isArray(scope?.source_roots)) {
    return [];
  }
  return [
    ...new Set(scope.source_roots.filter((root) => typeof root === "string" && root.trim()).map((r) => r.trim())),
  ].sort(compareStrings);
}

/** The resources START names for one stream: its non-empty strings, possibly none. */
function startStreamResources(resources: Readonly<Record<string, readonly string[]>>, stream: string): string[] {
  return resources[stream]?.filter((value) => typeof value === "string" && value.length > 0) ?? [];
}

/**
 * Whether START requests version 1 store evidence.
 *
 * {@link collectorScopeFingerprint} binds the time bound and the source roots,
 * not per-stream resources. A START that narrows a stream to named resources
 * would carry a scope string, often `unscoped`, without that restriction, and
 * the extension forbids that. The manifest must also declare RUN_COVERAGE_V1
 * and a non-empty inventory for every requested stream.
 */
function connectorRequestsRunCoverage(connector: CollectorConnectorSpec): boolean {
  const profileVersion = connector.collectionProfileVersion ?? "0.1.0";
  const coverageStoreStreams = new Set(connector.coverageStoreStreams ?? []);
  return (
    connector.runCoverageVersion === 1 &&
    (COLLECTION_PROFILE_VERSIONS as readonly unknown[]).includes(profileVersion) &&
    connector.protocol_capabilities.includes(RUN_COVERAGE_V1_CAPABILITY) &&
    connector.streams.length > 0 &&
    connector.streams.every((stream) => coverageStoreStreams.has(stream)) &&
    connector.streams.every((stream) => startStreamResources(connector.resources ?? {}, stream).length === 0)
  );
}

export function buildCollectorStartMessage(
  streams: readonly string[],
  streamsToBackfill: readonly string[] = [],
  priorState?: Readonly<Record<string, unknown>> | null,
  resources: Readonly<Record<string, readonly string[]>> = {},
  timeRanges: CollectorStreamTimeRanges = {},
  sourceRoots: readonly string[] = [],
  collectionScope?: string,
  runCoverageVersion?: 1
): StartMessage {
  const requestsCoverage =
    runCoverageVersion === 1 && streams.every((stream) => startStreamResources(resources, stream).length === 0);
  // A version 1 request binds its evidence to this string (Collection Profile
  // Section 5.1). Without one the proof would bind to no boundary.
  if (requestsCoverage && !collectionScope?.trim()) {
    throw new Error("a version 1 store evidence request requires a non-empty collection_scope");
  }
  const start: StartMessage = {
    ...(requestsCoverage && collectionScope ? { collection_scope: collectionScope } : {}),
    ...(requestsCoverage ? { run_coverage_version: 1 } : {}),
    scope: {
      streams: streams.map((name): StreamScope => {
        const streamResources = startStreamResources(resources, name);
        const timeRange = timeRanges[name];
        return {
          name,
          ...(streamResources.length > 0 ? { resources: streamResources } : {}),
          // Only streams the caller proved scopable carry a bound. A stream
          // absent from `timeRanges` is collected whole rather than silently
          // narrowed against a field it does not have.
          ...(timeRange ? { time_range: { since: timeRange.since } } : {}),
          // Path roots ride on EVERY stream, unlike a time bound: root
          // membership is a decidable property of the path, so it needs no
          // per-stream `consent_time_field` to be provable. This is what lets a
          // connector prune subtrees before it opens anything.
          ...(sourceRoots.length > 0 ? { source_roots: [...sourceRoots] } : {}),
        };
      }),
    },
    type: "START",
  };
  if (streamsToBackfill.length > 0) {
    start.streamsToBackfill = [...streamsToBackfill];
  }
  if (priorState && Object.keys(priorState).length > 0) {
    // The reserved scope entry rides on the same state read as the cursors but
    // is not one: handing it to the connector would present a policy envelope
    // as a stream checkpoint.
    const { [COLLECTION_SCOPE_STATE_KEY]: _scope, ...cursors } = priorState;
    if (Object.keys(cursors).length > 0) {
      start.state = cursors;
    }
  }
  return start;
}

export function transformRecordsToCollectorEnvelopes(input: {
  batchId: string;
  batchSeq: number;
  connectorId: string;
  deviceId: string;
  messages: readonly EmittedMessage[];
  sourceInstanceId: string;
}): LocalDeviceRecordEnvelope[] {
  return input.messages
    .filter((msg): msg is Extract<EmittedMessage, { type: "RECORD" }> => msg.type === "RECORD")
    .map((record) =>
      buildLocalDeviceRecordEnvelope({
        batchId: input.batchId,
        batchSeq: input.batchSeq,
        connectorId: input.connectorId,
        deviceId: input.deviceId,
        record,
        sourceInstanceId: input.sourceInstanceId,
      })
    );
}

/**
 * `record_batch` outbox payload shape. Validated narrowly before sending
 * so malformed rows dead-letter instead of poisoning the drain loop.
 */
export interface RecordBatchPayload {
  batchId: string;
  batchSeq: number;
  connectorId: string;
  deviceId: string;
  records: LocalDeviceRecordEnvelope[];
  sourceInstanceId: string;
}

/**
 * `checkpoint` outbox payload shape. Validated narrowly before sending.
 */
export interface CheckpointPayload {
  /** A part of a change to the state, sent instead of `state`, which is then empty. */
  changes?: StateChangesPart;
  connectorId: string;
  sourceInstanceId: string;
  state: Record<string, unknown>;
}

export type TerminalRunCommitPayload = TerminalRunCommitRequest;

/**
 * Machine-readable reason taxonomy for `gap` outbox rows. Kept narrow to
 * runner-knowable conditions so connector-specific failure modes do not
 * leak into a shared schema. Connectors that need richer reasons can
 * carry them as opaque `details` in {@link GapPayload}.
 *
 * - `policy_budget`: the runner deferred work because a configured bound
 *   (queue depth, duration, etc.) would otherwise grow the backlog past
 *   the policy ceiling. Retryable: a future invocation can drain and try
 *   again.
 * - `connector_child_failure`: the connector child process exited
 *   abnormally (non-zero exit, stream parse error, or stdin close)
 *   after the runner already flushed at least one durable record batch
 *   for this source instance. The boundary that was partially covered
 *   is preserved so the next invocation can target it.
 */
export type GapReason = "policy_budget" | "connector_child_failure";

/**
 * `gap` outbox payload shape. Records known incomplete or deferred work
 * the runner can describe generically. Stream/boundary identity is
 * optional because the runner cannot always know which stream a child
 * failed on; when absent the gap is scoped to the source instance.
 *
 * Payload fields are stable across re-observations so re-enqueue with a
 * deterministic id is idempotent. Per-attempt metadata (last-attempt
 * timestamp, attempt count, next attempt time) lives on the outbox row
 * itself (`updated_at`, `attempt_count`, `next_attempt_at`,
 * `last_error`) — not in the payload — so an operator surface can
 * project both first-seen (payload) and last-attempt (row) without
 * mutating the body hash.
 *
 * Validated narrowly before sending so malformed rows dead-letter
 * instead of poisoning the drain loop.
 */
export interface GapPayload {
  connectorId: string;
  /** Opaque diagnostic detail (already-redacted free-form text). */
  details?: string;
  /** ISO timestamp of the first run that observed this gap. */
  firstSeenAt: string;
  /** Run id of the first run that observed this gap, when known. */
  firstSeenRunId?: string;
  /**
   * Next-attempt policy hint, expressed as a bounded backoff in
   * milliseconds. The drain loop owns actual scheduling; this field
   * advertises the intended cadence so operator surfaces can show
   * "retries every N minutes" without inspecting drain code.
   */
  nextAttemptBackoffMs: number;
  reason: GapReason;
  /**
   * When true, the gap describes work that can still be retried (e.g.
   * policy budget). When false, the gap is terminal until external
   * action resolves it. Gap rows track retryability semantically; the
   * outbox row status still moves only via leases.
   */
  retryable: boolean;
  sourceInstanceId: string;
  /** Optional stream name when the runner can attribute the gap. */
  stream?: string;
  /**
   * Optional opaque boundary identity (e.g. a partition key, file path,
   * date window). Free-form; the runner does not interpret it.
   */
  streamBoundary?: string;
}

interface EnsureGapInput {
  clock: () => Date;
  connectorId: string;
  details?: string;
  outbox: LocalDeviceOutbox;
  reason: GapReason;
  retryable: boolean;
  runId?: string;
  sourceInstanceId: string;
  stream?: string;
  streamBoundary?: string;
}

/**
 * Persist a gap row durably for the given source instance. Idempotent
 * over the (connectorId, sourceInstanceId, reason, stream, streamBoundary)
 * tuple so re-observing the same condition on a later run does not
 * accumulate new rows — last-attempt metadata is observable from the
 * existing outbox row's `updated_at`/`next_attempt_at`/`attempt_count`
 * after the drain leases it again.
 */
function ensureCollectorGapRow(input: EnsureGapInput): LocalDeviceOutboxItem {
  const firstSeenAt = input.clock().toISOString();
  const idParts: unknown[] = [
    input.connectorId,
    input.sourceInstanceId,
    input.reason,
    input.stream ?? null,
    input.streamBoundary ?? null,
  ];
  const id = buildLocalDeviceOutboxId({
    kind: "gap",
    parts: idParts,
    sourceInstanceId: input.sourceInstanceId,
  });
  const existing = input.outbox.get(id);
  if (existing) {
    return existing;
  }
  return input.outbox.enqueue({
    id,
    kind: "gap",
    payload: buildCollectorGapPayload(input, firstSeenAt),
    sourceInstanceId: input.sourceInstanceId,
  });
}

export function buildCollectorGapPayload(
  input: Omit<EnsureGapInput, "clock" | "outbox">,
  firstSeenAt: string
): GapPayload {
  const payload: GapPayload = {
    connectorId: input.connectorId,
    firstSeenAt,
    nextAttemptBackoffMs: DEFAULT_GAP_RETRY_BACKOFF_MS,
    reason: input.reason,
    retryable: input.retryable,
    sourceInstanceId: input.sourceInstanceId,
  };
  if (input.stream) {
    payload.stream = input.stream;
  }
  if (input.streamBoundary) {
    payload.streamBoundary = input.streamBoundary;
  }
  if (input.runId) {
    payload.firstSeenRunId = input.runId;
  }
  const details = input.details ? sanitizeCollectorGapDetails(input.details) : null;
  if (details) {
    payload.details = details;
  }
  return payload;
}

/**
 * Make a `connector_child_failure` gap open for its lane. A gap the server already
 * acknowledged is `succeeded` here, and {@link ensureCollectorGapRow} returns it
 * unchanged. It stays open until a complete successful run recovers it, so reopen
 * it. Left delivered, the device verdict would count no open work and read the
 * lane covered while the server still holds the gap open.
 */
function ensureOpenFailureGapRow(input: EnsureGapInput): void {
  const gap = ensureCollectorGapRow(input);
  if (gap.status === "succeeded") {
    input.outbox.reopenSucceeded(gap.id);
  }
}

function sanitizeCollectorGapDetails(value: string): string {
  let next = String(value)
    .replace(KEYED_SECRET_RE, "$<marker>=[REDACTED]")
    .replace(OTP_RE, "[REDACTED_OTP]")
    .replace(LONG_OPAQUE_RE, "[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim();
  if (next.length > COLLECTOR_GAP_DETAILS_MAX_CHARS) {
    next = `${next.slice(0, COLLECTOR_GAP_DETAILS_MAX_CHARS - 1)}…`;
  }
  return next;
}

/** When the server takes requests again, as learned from its last 429 or 503. */
export interface DrainPacing {
  resumeAtMs: number;
}

export interface DrainCollectorOutboxInput {
  abortSignal?: AbortSignal;
  /**
   * Uploads one spooled artifact body. Supplied together with `spool` to
   * enable `blob_upload` delivery; when either is absent a claimed
   * `blob_upload` row dead-letters as unsupported rather than being dropped,
   * so its spooled bytes stay on disk and visibly unresolved.
   */
  blobUpload?: DrainBlobUploadFn;
  client: Pick<LocalDeviceClient, "ackLocalCollectorGap" | "ingestBatch" | "putSourceInstanceState"> &
    Partial<Pick<LocalDeviceClient, "commitTerminalRun" | "getSourceInstanceState" | "putSourceInstanceStateChanges">>;
  connectorId: string;
  /** See {@link CollectorRunConfig.copiedRowIds}. */
  copiedRowIds?: ReadonlySet<string>;
  holderId: string;
  /** See {@link CollectorRunConfig.ingestLimits}. */
  ingestLimits?: IngestRequestLimits;
  outbox: LocalDeviceOutbox;
  /** Pass the same object to several drains to keep a pause across them. */
  pacing?: DrainPacing;
  policy: CollectorOutboxPolicy;
  /** Until this time (epoch ms) the drain goes on while the server keeps taking rows. See `maxRunDurationMs`. */
  sendUntilMs?: number;
  sourceInstanceId?: string;
  /** Content-addressed local store holding the bytes `blob_upload` rows name. */
  spool?: LocalDeviceBlobSpool;
  /**
   * Grace period applied by the reclaim sweep when it is enabled. Only
   * meaningful alongside `spoolReclaimUnsafe`. See
   * `DEFAULT_SPOOL_RECLAIM_MIN_AGE_MS` — it is not a safety property.
   */
  spoolReclaimMinAgeMs?: number;
  /**
   * Run the spool reclaim sweep after the drain.
   *
   * **Off by default, and no production caller sets it.** The sweep can delete
   * a body a live `blob_upload` row names when a capture commits concurrently,
   * and a row naming absent bytes is TERMINAL — so enabling it trades bounded
   * disk growth for unbounded, permanent artifact loss. Left as an option only
   * so the sweep's behaviour stays under test while the ownership contract it
   * needs is built. See `LocalDeviceBlobSpool.reclaimUnreferencedUnsafe`.
   */
  spoolReclaimUnsafe?: boolean;
}

/**
 * Uploads one spooled body, streaming it from local disk.
 *
 * Returns the server's blob reference on success. The drain treats a thrown
 * error exactly like any other delivery failure — transient classes retry with
 * backoff, the rest dead-letter after `maxAttempts` — so a blob upload inherits
 * the same durability machinery as a record batch.
 */
export type DrainBlobUploadFn = (args: {
  connectorId: string;
  connectorInstanceId: string | null;
  content: NodeJS.ReadableStream;
  jsonPath?: string;
  mimeType: string;
  recordKey: string;
  sha256: string;
  sizeBytes: number;
  stream: string;
}) => Promise<{ sha256: string; size_bytes: number }>;

export interface DrainCollectorOutboxResult {
  deadLettered: number;
  /** True when the drain stopped because the duration budget was exceeded. */
  durationBudgetExceeded: boolean;
  failed: number;
  iterations: number;
  /** The server, or something in front of it, refused a saved place because the message was too large. */
  placeTooLarge: boolean;
  sent: number;
  /** Acknowledged-this-pass counts broken down by outbox row kind. */
  sentByKind: Readonly<Partial<Record<LocalDeviceOutboxItem["kind"], number>>>;
}

const NOTHING_DRAINED: DrainCollectorOutboxResult = Object.freeze({
  deadLettered: 0,
  durationBudgetExceeded: false,
  failed: 0,
  iterations: 0,
  placeTooLarge: false,
  sent: 0,
  sentByKind: Object.freeze({}),
});

/**
 * Drain ready durable outbox rows for a source instance.
 *
 * Acknowledges only after a successful destination call. Retries with
 * bounded backoff up to `policy.maxAttempts`, then dead-letters the row
 * so it stops occupying drain bandwidth.
 *
 * Iterates at most `policy.maxDrainIterations` times so a single
 * invocation cannot spin; until `sendUntilMs`, only iterations since the last
 * sent row count. Remaining ready rows surface via the next runner pass.
 *
 * After a 429 or 503 nothing is sent until the server's `Retry-After` is over,
 * or the row's own backoff when it named none.
 */
export async function drainCollectorOutbox(input: DrainCollectorOutboxInput): Promise<DrainCollectorOutboxResult> {
  try {
    return await runCollectorOutboxDrain(input);
  } finally {
    // When enabled, reclaim runs AFTER the drain has committed its
    // acknowledgements, in `finally` so an aborted or budget-truncated drain
    // still sweeps and so it never runs while this drain holds an
    // unacknowledged obligation it just delivered. It is DISABLED by default —
    // see `reclaimDrainedBlobSpool`.
    await reclaimDrainedBlobSpool(input);
  }
}

/**
 * Reclaim spool bodies no longer owed to any undelivered `blob_upload` row.
 *
 * **Disabled unless `spoolReclaimUnsafe` is set, which no production caller
 * does, so nothing reclaims spooled bodies today.** The sweep it would run has
 * no ownership contract with capture: it snapshots the reference set, awaits a
 * body's metadata, then unlinks that pathname, and a capture committing in
 * between leaves it deleting a FRESH body by an OLD body's age. A `blob_upload`
 * row whose bytes are absent is classified TERMINAL, so that loss is permanent
 * rather than retried — strictly worse than the unbounded disk growth that
 * leaving the sweep off costs. Reproduced with the default grace period in
 * `local-device-blob-spool-reclaim-race.test.ts`.
 *
 * A second defect blocks it independently: the reference set comes from THIS
 * drain's outbox, while a content-addressed spool can be shared by every
 * per-connection queue in the same directory. See
 * `assertSpoolReferenceAuthorityIsComplete`.
 *
 * Both must be resolved before the default flips. Until then the spool grows
 * without bound and an operator reclaims by hand; that is the deliberate
 * trade, not an oversight.
 */
async function reclaimDrainedBlobSpool(input: DrainCollectorOutboxInput): Promise<void> {
  if (!(input.spool && input.spoolReclaimUnsafe)) {
    return;
  }
  try {
    await input.spool.reclaimUnreferencedUnsafe({
      acknowledgeUnsafe: true,
      outstandingDigests: input.outbox.outstandingBlobDigests(),
      ...(input.spoolReclaimMinAgeMs === undefined ? {} : { minAgeMs: input.spoolReclaimMinAgeMs }),
    });
  } catch {
    // Reclaim is opportunistic housekeeping. Bytes stay; disk is the only cost.
  }
}

/** One drain, with what it has learned about the server. */
interface DrainRun extends DrainCollectorOutboxInput {
  /** Sources whose server said in this drain that it applies conditions. */
  conditionsStoredFor: Set<string>;
  pacing: DrainPacing;
  /** What each source's server answered in this drain when asked whether it takes state changes. */
  stateChangesStoredFor: Map<string, boolean>;
}

/** The part of a state change that a queued row holds, or null for every other row. */
function queuedStateChanges(item: LocalDeviceOutboxItem): StateChangesPart | null {
  if (item.kind !== "checkpoint" || !isRecord(item.payload)) {
    return null;
  }
  const { changes } = item.payload;
  return isRecord(changes) && typeof changes.id === "string" ? (changes as unknown as StateChangesPart) : null;
}

/** Like {@link assertServerStoresConditions}: parts wait while the server is one that does not take them. */
async function assertServerStoresStateChanges(input: DrainRun, item: LocalDeviceOutboxItem): Promise<void> {
  if (!queuedStateChanges(item)) {
    return;
  }
  const sourceInstanceId = item.source_instance_id;
  let stores = input.stateChangesStoredFor.get(sourceInstanceId);
  if (stores === undefined) {
    const state = await input.client.getSourceInstanceState?.({ sourceInstanceId });
    stores = Boolean(state && storesStateChanges(state));
    input.stateChangesStoredFor.set(sourceInstanceId, stores);
  }
  // Asked once: the answer carries the whole state, and every waiting part would fetch it again.
  if (!stores) {
    throw new ServerTooOldError(
      "The saved place needs a newer version of the DataConnect server. It waits until the server is updated."
    );
  }
}

/** The server answers this way about a part it will never take. */
const REFUSED_STATE_CHANGE_STATUSES = new Set([400, 409, 413, 422]);

/** Removes the unaccepted parts of a change and says so. No dead letter stays: it would stop all later reads. */
function dropStateChange(
  input: DrainCollectorOutboxInput,
  item: LocalDeviceOutboxItem,
  changeId: string,
  reason: string
): void {
  input.outbox.discardRefused({ holder: input.holderId, id: item.id, leaseEpoch: item.lease_epoch });
  input.outbox.deleteUnsentStateChanges({ changeId, sourceInstanceId: item.source_instance_id });
  process.stderr.write(
    `${input.connectorId} the server did not save the place (${reason}); the next run reads it again\n`
  );
}

/**
 * A queued batch with conditions goes only to a server that applies them. The server can have been taken back to an
 * older version since the scan. That one drops the conditions: it would delete the only copy of a record, or store an
 * incomplete one over the whole one. The batch then waits in the queue.
 */
async function assertServerStoresConditions(input: DrainRun, item: LocalDeviceOutboxItem): Promise<void> {
  const { records } = isRecord(item.payload) ? item.payload : { records: null };
  if (item.kind !== "record_batch" || !Array.isArray(records) || !records.some(isConditionalRecord)) {
    return;
  }
  const sourceInstanceId = item.source_instance_id;
  if (input.conditionsStoredFor.has(sourceInstanceId)) {
    return;
  }
  const state = await input.client.getSourceInstanceState?.({ sourceInstanceId });
  if (!(state && storesConditionalRecords(state))) {
    throw new ServerTooOldError(
      "These entries need a newer version of the DataConnect server. They wait until the server is updated."
    );
  }
  input.conditionsStoredFor.add(sourceInstanceId);
}

/** The server has lost an ability that a queued row needs. The row waits. */
class ServerTooOldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServerTooOldError";
  }
}

async function runCollectorOutboxDrain(given: DrainCollectorOutboxInput): Promise<DrainCollectorOutboxResult> {
  const input: DrainRun = {
    ...given,
    conditionsStoredFor: new Set(),
    pacing: given.pacing ?? { resumeAtMs: 0 },
    stateChangesStoredFor: new Map(),
  };
  const sentByKind: Partial<Record<LocalDeviceOutboxItem["kind"], number>> = {};
  const result: DrainCollectorOutboxResult = {
    deadLettered: 0,
    durationBudgetExceeded: false,
    failed: 0,
    iterations: 0,
    placeTooLarge: false,
    sent: 0,
    sentByKind,
  };
  const { maxDrainDurationMs, maxDrainIterations } = input.policy;
  // Every drain has its usual time, also when the run's own time is over.
  const endsAtMs = Math.max(Date.now() + maxDrainDurationMs, input.sendUntilMs ?? 0);
  let idleEndsAtMs = Date.now() + maxDrainDurationMs;
  let iterationsLeft = maxDrainIterations;
  while (iterationsLeft > 0) {
    iterationsLeft -= 1;
    throwIfAborted(input.abortSignal);
    const remainingMs = Math.min(endsAtMs, idleEndsAtMs) - Date.now();
    const claimed = remainingMs > 0 ? await claimOrWait(input, remainingMs) : "out_of_time";
    if (typeof claimed === "string") {
      result.durationBudgetExceeded = claimed === "out_of_time";
      return result;
    }
    if (claimed.length === 0) {
      continue;
    }
    result.iterations += 1;
    const sentBefore = result.sent;
    if (await sendClaimedUntilRefused(input, claimed, result, sentByKind, endsAtMs)) {
      return result;
    }
    if (result.sent > sentBefore && Date.now() < (input.sendUntilMs ?? 0)) {
      idleEndsAtMs = Date.now() + maxDrainDurationMs;
      iterationsLeft = maxDrainIterations;
    }
  }
  return result;
}

/** The rows to send now. None when it waited for the next ones: ask again. A word when the drain ends. */
async function claimOrWait(
  input: DrainRun,
  remainingMs: number
): Promise<LocalDeviceOutboxItem[] | "nothing_left" | "out_of_time"> {
  const pauseMs = input.pacing.resumeAtMs - Date.now();
  const claimed = pauseMs > 0 ? [] : claimReadyOutboxItems(input);
  if (claimed.length > 0) {
    return claimed;
  }
  const outcome =
    pauseMs > 0 ? resolvePauseOutcome(input, pauseMs, remainingMs) : resolveEmptyClaimOutcome(input, remainingMs);
  if (outcome.kind === "exit") {
    return "nothing_left";
  }
  if (outcome.kind === "budget_exceeded") {
    return "out_of_time";
  }
  if (outcome.kind === "wait") {
    await waitMs_(outcome.waitMs, input.abortSignal);
  }
  return [];
}

type EmptyClaimOutcome =
  { kind: "budget_exceeded" } | { kind: "exit" } | { kind: "recheck" } | { kind: "wait"; waitMs: number };

/** Wait out a pause the server asked for, unless nothing waits to be sent or the pause outlasts the drain. */
function resolvePauseOutcome(
  input: DrainCollectorOutboxInput,
  pauseMs: number,
  remainingMs: number
): EmptyClaimOutcome {
  if (resolveEmptyClaimOutcome(input, Number.POSITIVE_INFINITY).kind === "exit") {
    return { kind: "exit" };
  }
  return pauseMs >= remainingMs ? { kind: "budget_exceeded" } : { kind: "wait", waitMs: pauseMs };
}

/**
 * Decide how the drain loop proceeds when no ready row was claimable.
 *
 * `nextRetryTime` only reports rows strictly in the future
 * (`next_attempt_at > now`). A row whose backoff elapsed in the gap
 * between that clock read and `claimReadyOutboxItems`'s own (earlier)
 * clock read is neither claimable-yet by that stale read nor "in the
 * future" by this fresh one, so it falls through both checks.
 * Re-checking claimability with a fresh clock read before giving up
 * closes that race instead of abandoning a due row. The recheck uses
 * the claim path's own gate so a permanently unclaimable head (a
 * checkpoint held back by a dead-lettered predecessor) still exits
 * instead of spinning out the iteration budget.
 */
function resolveEmptyClaimOutcome(input: DrainCollectorOutboxInput, remainingMs: number): EmptyClaimOutcome {
  const nextRetry = input.outbox.nextRetryTime(
    input.sourceInstanceId ? { sourceInstanceId: input.sourceInstanceId } : {}
  );
  if (!nextRetry) {
    return claimableReadyOutboxItem(input) ? { kind: "recheck" } : { kind: "exit" };
  }
  const nextRetryMs = new Date(nextRetry).getTime();
  const nowMs = Date.now();
  if (nextRetryMs <= nowMs) {
    return { kind: "recheck" };
  }
  const waitMs = nextRetryMs - nowMs;
  if (waitMs >= remainingMs) {
    return { kind: "budget_exceeded" };
  }
  return { kind: "wait", waitMs };
}

function waitMs_(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
      return;
    }
    let finished = false;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
    const onAbort = () => {
      if (finished) {
        return;
      }
      finished = true;
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
    };
    timer = setTimeout(() => {
      if (finished) {
        return;
      }
      finished = true;
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function claimReadyOutboxItems(input: DrainCollectorOutboxInput): LocalDeviceOutboxItem[] {
  const nextReady = claimableReadyOutboxItem(input);
  if (!nextReady) {
    return [];
  }
  const isCommitBoundary = nextReady.kind === "checkpoint" || nextReady.kind === "terminal_run_commit";
  const claimInput: Parameters<LocalDeviceOutbox["claimReady"]>[0] = {
    excludeKinds: isCommitBoundary ? [] : ["checkpoint", "terminal_run_commit"],
    holder: input.holderId,
    leaseMs: input.policy.leaseMs,
    limit: isCommitBoundary ? 1 : input.policy.drainBatchSize,
  };
  if (input.sourceInstanceId) {
    claimInput.sourceInstanceId = input.sourceInstanceId;
  }
  return input.outbox.claimReady(claimInput);
}

function nextReadyOutboxItem(input: DrainCollectorOutboxInput): LocalDeviceOutboxItem | null {
  return input.outbox.peekReady(input.sourceInstanceId ? { sourceInstanceId: input.sourceInstanceId } : {});
}

/**
 * The head of the ready queue if this drain may claim it right now:
 * `null` when nothing is ready, or when the head is a checkpoint held
 * back by a non-succeeded record_batch/gap predecessor.
 */
function claimableReadyOutboxItem(input: DrainCollectorOutboxInput): LocalDeviceOutboxItem | null {
  const nextReady = nextReadyOutboxItem(input);
  if (!nextReady) {
    return null;
  }
  if (
    (nextReady.kind === "checkpoint" || nextReady.kind === "terminal_run_commit") &&
    hasCheckpointPredecessorBlockingWork(input.outbox, nextReady)
  ) {
    return null;
  }
  return nextReady;
}

function hasCheckpointPredecessorBlockingWork(outbox: LocalDeviceOutbox, checkpoint: LocalDeviceOutboxItem): boolean {
  return outbox.hasNonSucceededPredecessor({
    beforeInsertOrder: checkpoint.insert_order,
    kinds: ["record_batch", "gap"],
    sourceInstanceId: checkpoint.source_instance_id,
  });
}

/**
 * Sends the claimed rows in order. After a refusal because the source is not
 * active, or a 429 or 503, the rest go back to the queue without asking the
 * server again. So do the rows that are left when the drain's time is over.
 * Returns true when the source is not active, so that the drain ends.
 */
async function sendClaimedUntilRefused(
  input: DrainRun,
  claimed: readonly LocalDeviceOutboxItem[],
  result: DrainCollectorOutboxResult,
  sentByKind: Partial<Record<LocalDeviceOutboxItem["kind"], number>>,
  endsAtMs: number
): Promise<boolean> {
  let refusal: LocalDeviceHttpError | null = null;
  for (const [index, item] of claimed.entries()) {
    const serverNamedPause = refusal !== null && refusal.retryAfterMs !== null;
    if (!refusal && index > 0 && Date.now() >= endsAtMs) {
      putBackUnsent(input, item, "not sent yet: the time for sending was over");
    } else if (!refusal) {
      refusal = await drainClaimedOutboxItem(input, item, result, sentByKind);
    } else if (isInactiveSourceRefusal(refusal)) {
      failOutboxItem(input, item, refusal, result);
    } else {
      putBackUnsent(
        input,
        item,
        serverNamedPause ? `${SERVER_PAUSE_MARK}not sent yet` : "not sent yet: the server asked to slow down"
      );
    }
  }
  return refusal !== null && isInactiveSourceRefusal(refusal);
}

/** A server that names more than a day has most likely made a mistake; a source must not stay silent for that. */
const LONGEST_SERVER_PAUSE_MS = 24 * 60 * 60_000;

function isSlowDownRefusal(error: unknown): error is LocalDeviceHttpError {
  return error instanceof LocalDeviceHttpError && (error.status === 429 || error.status === 503);
}

/**
 * How long nothing is sent after a 429 or 503. The server's own `Retry-After`
 * counts, up to a day. `maxRetryAfterMs` bounds only a pause it did not name.
 */
function slowDownPauseMs(input: DrainRun, item: LocalDeviceOutboxItem, refusal: LocalDeviceHttpError): number {
  return refusal.retryAfterMs === null
    ? Math.min(input.policy.retryBackoffMs * (item.attempt_count + 1), input.policy.maxRetryAfterMs)
    : Math.min(refusal.retryAfterMs, LONGEST_SERVER_PAUSE_MS);
}

/** Gives back a claimed row that was never sent. It uses up no attempt. */
function putBackUnsent(input: DrainRun, item: LocalDeviceOutboxItem, reason: string): void {
  try {
    input.outbox.failRetryable({
      countsAttempt: false,
      error: reason,
      holder: input.holderId,
      id: item.id,
      leaseEpoch: item.lease_epoch,
      retryBackoffMs: Math.max(0, input.pacing.resumeAtMs - Date.now()),
    });
  } catch (error) {
    // The lease ran out during a slow request. The row stays in the queue and is recovered like any other.
    if (!isLeaseNotCurrentError(error)) {
      throw error;
    }
  }
}

/** Sends one claimed row. Returns the refusal when it speaks for the rows after it too. */
async function drainClaimedOutboxItem(
  input: DrainRun,
  item: LocalDeviceOutboxItem,
  result: DrainCollectorOutboxResult,
  sentByKind: Partial<Record<LocalDeviceOutboxItem["kind"], number>>
): Promise<LocalDeviceHttpError | null> {
  throwIfAborted(input.abortSignal);
  try {
    const current = input.outbox.renewLease({
      holder: input.holderId,
      id: item.id,
      leaseEpoch: item.lease_epoch,
      leaseMs: input.policy.leaseMs,
    });
    await assertServerStoresConditions(input, current);
    await assertServerStoresStateChanges(input, current);
    const {
      recordsRefused = 0,
      recordsSetAside = 0,
      stateApplied,
      terminalAck,
    } = await sendOutboxItem(input.client, current, {
      beforeIngestRequest: () =>
        input.outbox.extendLease({
          holder: input.holderId,
          id: item.id,
          leaseEpoch: item.lease_epoch,
          leaseMs: input.policy.leaseMs,
        }),
      ...(input.blobUpload ? { blobUpload: input.blobUpload } : {}),
      ...(input.spool ? { spool: input.spool } : {}),
      ingestLimits: input.ingestLimits,
      setAside: input.copiedRowIds?.has(current.id) === true,
    });
    const changes = queuedStateChanges(current);
    if (
      changes &&
      stateApplied === false &&
      !input.outbox.hasUnsentStateChanges({
        changeId: changes.id,
        exceptId: current.id,
        sourceInstanceId: current.source_instance_id,
      })
    ) {
      // Every part is accepted and the server still waits: it removed the earlier ones, as a reset does.
      dropStateChange(input, current, changes.id, "it no longer holds all parts");
      result.failed += 1;
      return null;
    }
    input.outbox.acknowledge({
      holder: input.holderId,
      id: current.id,
      leaseEpoch: current.lease_epoch,
      recordsRefused,
      recordsSetAside,
      ...(terminalAck ? { terminalAck } : {}),
    });
    result.sent += 1;
    sentByKind[current.kind] = (sentByKind[current.kind] ?? 0) + 1;
  } catch (error) {
    const retryInMs = failOutboxItem(input, item, error, result);
    if (isSlowDownRefusal(error)) {
      input.pacing.resumeAtMs = Date.now() + slowDownPauseMs(input, item, error);
      return error;
    }
    if (retryInMs !== null && queuedStateChanges(item)) {
      // It was claimed alone. The final run record must not overtake it: the run would lose its proof of what was read.
      input.pacing.resumeAtMs = Math.max(input.pacing.resumeAtMs, Date.now() + retryInMs);
    }
    return isInactiveSourceRefusal(error) ? error : null;
  }
  return null;
}

function isRefusedStateChange(item: LocalDeviceOutboxItem, error: unknown): boolean {
  return (
    error instanceof LocalDeviceHttpError &&
    REFUSED_STATE_CHANGE_STATUSES.has(error.status) &&
    queuedStateChanges(item) !== null
  );
}

/** A row that will not be tried again becomes a dead letter. A part of a state change is removed instead. */
function giveUpOutboxItem(
  input: DrainCollectorOutboxInput,
  item: LocalDeviceOutboxItem,
  message: string,
  result: DrainCollectorOutboxResult
): void {
  const changes = queuedStateChanges(item);
  if (changes) {
    dropStateChange(input, item, changes.id, message);
    result.failed += 1;
    return;
  }
  input.outbox.deadLetter({ error: message, holder: input.holderId, id: item.id, leaseEpoch: item.lease_epoch });
  result.deadLettered += 1;
}

function isTerminalCommitRejection(item: LocalDeviceOutboxItem, error: unknown): boolean {
  return (
    item.kind === "terminal_run_commit" &&
    ((error instanceof LocalDeviceHttpError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429) ||
      error instanceof LocalDeviceReceiptValidationError)
  );
}

function isPlaceTooLarge(item: LocalDeviceOutboxItem, error: unknown): boolean {
  return item.kind === "checkpoint" && error instanceof LocalDeviceHttpError && error.status === 413;
}

/** How long an upload whose file cannot be read waits before its next try. */
const UNREADABLE_UPLOAD_PAUSE_MS = 5 * 60_000;

/** Returns in how many milliseconds the row is tried again after an ordinary failure; otherwise null. */
function failOutboxItem(
  input: DrainCollectorOutboxInput,
  item: LocalDeviceOutboxItem,
  error: unknown,
  result: DrainCollectorOutboxResult
): number | null {
  // Redact and bound the error before it is persisted in `last_error`.
  // `LocalDeviceHttpError` already exposes only a sanitized envelope detail
  // (code/param/message), but `failOutboxItem` is the generic persistence
  // boundary for every error type, so we re-apply the same secret/length
  // sanitizer here. This guarantees the durable outbox never stores tokens,
  // cookies, OTPs, opaque credentials, or unbounded request/response bodies
  // regardless of which error reached this path.
  const message = sanitizeCollectorGapDetails(error instanceof Error ? error.message : String(error));
  const placeTooLarge = isPlaceTooLarge(item, error);
  result.placeTooLarge ||= placeTooLarge;
  try {
    if (isInactiveSourceRefusal(error) || error instanceof ServerTooOldError) {
      input.outbox.failRetryable({
        countsAttempt: false,
        error: message,
        holder: input.holderId,
        id: item.id,
        leaseEpoch: item.lease_epoch,
        retryBackoffMs: input.policy.maxRetryAfterMs,
      });
      result.failed += 1;
      return null;
    }
    // A part of a state change is left to `giveUpOutboxItem`, which removes the other parts too.
    if (placeTooLarge && !queuedStateChanges(item)) {
      // Sent again it would be refused again, and a checkpoint left in the queue stops every later read. Without it the
      // server keeps the earlier place, so the next run reads that part again and nothing is lost.
      input.outbox.discardRefused({ holder: input.holderId, id: item.id, leaseEpoch: item.lease_epoch });
      process.stderr.write(
        `The server refused a saved place as too large; the next run reads that part again. ${message}\n`
      );
      result.failed += 1;
      return null;
    }
    // The bytes may still be there, so the upload is never given up. These tries are not counted: counted, they would
    // leave a later, different error no try at all.
    if (error instanceof LocalDeviceBlobSpoolUnreadableError) {
      input.outbox.failRetryable({
        countsAttempt: false,
        error: message,
        holder: input.holderId,
        id: item.id,
        leaseEpoch: item.lease_epoch,
        retryBackoffMs: UNREADABLE_UPLOAD_PAUSE_MS,
      });
      result.failed += 1;
      return UNREADABLE_UPLOAD_PAUSE_MS;
    }
    const isExplicitTransient = !(error instanceof OutboxPayloadShapeError) && classifyLocalDeviceFailure(error);
    const isTerminal =
      isRefusedStateChange(item, error) ||
      error instanceof OutboxPayloadShapeError ||
      error instanceof RecordsHeldBackError ||
      // The spooled bytes are gone. No retry can reproduce them, so fail fast
      // to a dead-letter where the loss is visible and attributable rather
      // than burning attempts against an absent path.
      error instanceof LocalDeviceBlobSpoolMissingError ||
      isTerminalCommitRejection(item, error) ||
      (!isExplicitTransient && item.attempt_count + 1 >= input.policy.maxAttempts);
    if (isTerminal) {
      giveUpOutboxItem(input, item, message, result);
      return null;
    }
    const serverRetryAfterMs = error instanceof LocalDeviceHttpError ? error.retryAfterMs : null;
    const serverPause = isSlowDownRefusal(error) && serverRetryAfterMs !== null;
    const retryBackoffMs =
      isExplicitTransient && serverRetryAfterMs !== null
        ? Math.min(serverRetryAfterMs, serverPause ? LONGEST_SERVER_PAUSE_MS : input.policy.maxRetryAfterMs)
        : input.policy.retryBackoffMs * (item.attempt_count + 1);
    input.outbox.failRetryable({
      error: serverPause ? `${SERVER_PAUSE_MARK}${message}` : message,
      holder: input.holderId,
      id: item.id,
      leaseEpoch: item.lease_epoch,
      retryBackoffMs,
    });
    result.failed += 1;
    return retryBackoffMs;
  } catch (transitionError) {
    if (isLeaseNotCurrentError(transitionError)) {
      result.failed += 1;
      return null;
    }
    throw transitionError;
  }
}

function isLeaseNotCurrentError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("local outbox lease not current");
}

class OutboxPayloadShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboxPayloadShapeError";
  }
}

/**
 * Default next-attempt backoff hint advertised in {@link GapPayload}. The
 * payload value is a stable description of the cadence at which the
 * runner would re-observe the same gap on a future invocation; the
 * actual drain scheduling is owned by the outbox lease + retry policy,
 * not by this field.
 */
const DEFAULT_GAP_RETRY_BACKOFF_MS = 15 * 60_000;

interface SendOutboxItemDeps {
  /** Runs before each request of a record batch: one queued batch can take several. */
  beforeIngestRequest?: () => void;
  blobUpload?: DrainBlobUploadFn;
  ingestLimits?: IngestRequestLimits | undefined;
  /** A record over the server's own limit may be given up: the caller holds a copy of the row. */
  setAside?: boolean;
  spool?: LocalDeviceBlobSpool;
}

/**
 * What the server acknowledged for a terminal record: the run's place in run
 * order and its commit revision. The receipt keeps them so the device can show
 * the as-of and keep a newer run's receipt over an older run's late ACK.
 */
function terminalRunAck(response: Awaited<ReturnType<LocalDeviceClient["commitTerminalRun"]>>): TerminalRunAck {
  return {
    collectionRevision: response.collection_revision ?? null,
    runId: response.run_id,
    runSequence: response.run_sequence ?? null,
    storageEpoch: response.storage_epoch ?? null,
  };
}

interface SentOutboxItem {
  recordsRefused?: number;
  /** Records given up as too large for the server. The queued row is their only copy besides the command's. */
  recordsSetAside?: number;
  /** For a part of a state change: whether the server has applied the change. */
  stateApplied?: boolean;
  terminalAck?: TerminalRunAck;
}

/** A checkpoint row holds either streams to save whole or one part of a change. */
async function sendCheckpointItem(
  client: Pick<LocalDeviceClient, "putSourceInstanceState"> &
    Partial<Pick<LocalDeviceClient, "putSourceInstanceStateChanges">>,
  item: LocalDeviceOutboxItem
): Promise<SentOutboxItem> {
  const { sourceInstanceId, state } = assertCheckpointPayload(item.payload, item.id);
  const changes = queuedStateChanges(item);
  if (!changes) {
    await client.putSourceInstanceState({ sourceInstanceId, state });
    return {};
  }
  if (!client.putSourceInstanceStateChanges) {
    throw new OutboxPayloadShapeError("collector client does not send state changes; upgrade required");
  }
  const { applied } = await client.putSourceInstanceStateChanges({ changes, sourceInstanceId });
  return { stateApplied: applied === true };
}

async function sendOutboxItem(
  client: Pick<LocalDeviceClient, "ackLocalCollectorGap" | "ingestBatch" | "putSourceInstanceState"> &
    Partial<Pick<LocalDeviceClient, "commitTerminalRun" | "putSourceInstanceStateChanges">>,
  item: LocalDeviceOutboxItem,
  deps: SendOutboxItemDeps = {}
): Promise<SentOutboxItem> {
  if (item.kind === "record_batch") {
    const payload = assertRecordBatchPayload(item.payload, item.id);
    if (payload.records.length === 0) {
      throw new OutboxPayloadShapeError(`record_batch payload has no records: ${item.id}`);
    }
    return await sendRecordBatch(client, payload, {
      beforeRequest: deps.beforeIngestRequest,
      limits: deps.ingestLimits,
      setAside: deps.setAside === true,
    });
  }
  if (item.kind === "checkpoint") {
    return await sendCheckpointItem(client, item);
  }
  if (item.kind === "terminal_run_commit") {
    if (!client.commitTerminalRun) {
      throw new OutboxPayloadShapeError("collector client does not support terminal_run_commit; upgrade required");
    }
    const payload = assertTerminalRunCommitPayload(item.payload, item.id);
    return { terminalAck: terminalRunAck(await client.commitTerminalRun(payload)) };
  }
  if (item.kind === "gap") {
    // Validate first so a malformed gap dead-letters via OutboxPayloadShapeError
    // before any HTTP call.
    const payload = assertGapPayload(item.payload, item.id);
    await client.ackLocalCollectorGap({
      connector_id: payload.connectorId,
      first_seen_at: payload.firstSeenAt,
      next_attempt_backoff_ms: payload.nextAttemptBackoffMs,
      reason: payload.reason,
      retryable: payload.retryable,
      source_instance_id: payload.sourceInstanceId,
      ...(payload.stream ? { stream: payload.stream } : {}),
      ...(payload.streamBoundary ? { stream_boundary: payload.streamBoundary } : {}),
      ...(payload.firstSeenRunId ? { first_seen_run_id: payload.firstSeenRunId } : {}),
      ...(payload.firstSeenRunId ? { last_run_id: payload.firstSeenRunId } : {}),
      ...(payload.details ? { details: payload.details } : {}),
    });
    return {};
  }
  if (item.kind === "blob_upload") {
    await sendBlobUploadItem(item, deps);
    return {};
  }
  throw new OutboxPayloadShapeError(`unsupported outbox kind ${item.kind} for id ${item.id}`);
}

/**
 * Deliver one spooled artifact body. Deliberately deletes nothing.
 *
 * Reclaiming the local copy here would be wrong twice over, so the send path
 * owns delivery only. Reclamation is a separate sweep over durable queue state
 * ({@link LocalDeviceBlobSpool.reclaimUnreferencedUnsafe}), and that sweep is
 * currently disabled — so today nothing deletes a spooled body at all:
 *
 *  - **The body may be shared.** Content addressing means identical content
 *    under different record coordinates is several rows over ONE file. A
 *    per-row delete destroys bytes the other rows still owe, and since missing
 *    spool bytes are TERMINAL those rows dead-letter permanently.
 *  - **Deletion must follow durable acknowledgement.** This function returns
 *    before `acknowledge()` commits, so any delete here precedes the durable
 *    record that the obligation was met and leaves a window where a stop
 *    strands a pending row without its body.
 *
 * A digest or size mismatch is raised as a plain error, not an
 * `OutboxPayloadShapeError`, so it retries before dead-lettering — a truncated
 * transfer is usually transport damage, and the authoritative bytes are still
 * on local disk to try again from.
 */
async function sendBlobUploadItem(item: LocalDeviceOutboxItem, deps: SendOutboxItemDeps): Promise<void> {
  const payload = assertBlobUploadPayload(item.payload, item.id);
  if (!(deps.blobUpload && deps.spool)) {
    throw new OutboxPayloadShapeError(
      `collector drain has no blob upload transport for ${item.id}; spooled bytes retained`
    );
  }
  // Throws LocalDeviceBlobSpoolMissingError when the body is gone — mapped to
  // a dead-letter by failOutboxItem, since no retry can conjure the bytes.
  const content = deps.spool.openRead(payload.sha256);
  // The file is opened and read while the upload runs, so a failure of either arrives here.
  let fileError: unknown;
  content.once("error", (error) => {
    fileError = error;
  });
  // This function opens the stream, so this function closes it. A transport
  // that throws — the common case, since every retry and dead-letter passes
  // through here — may have read none of it, and an unread `createReadStream`
  // holds its descriptor open until GC. Under the drain's retry loop that
  // accumulates one leaked descriptor per failed attempt.
  try {
    const uploaded = await deps.blobUpload({
      connectorId: payload.connectorId,
      connectorInstanceId: payload.connectorInstanceId,
      content,
      mimeType: payload.mimeType,
      recordKey: payload.recordKey,
      sha256: payload.sha256,
      sizeBytes: payload.sizeBytes,
      stream: payload.stream,
      ...(payload.jsonPath ? { jsonPath: payload.jsonPath } : {}),
    });
    if (uploaded.sha256 !== payload.sha256 || uploaded.size_bytes !== payload.sizeBytes) {
      throw new Error(`blob upload integrity mismatch for ${item.id}`);
    }
  } catch (error) {
    // The read's own failure says more than what the upload made of it.
    throw isClosedFileError(fileError)
      ? new LocalDeviceBlobSpoolUnreadableError(payload.sha256, { cause: fileError })
      : error;
  } finally {
    // Destroying a fully-consumed stream is a no-op, so this is safe on the
    // success path too. It never touches the spooled body — only this reader.
    destroyReadStream(content);
  }
}

/** The body is there, but this process may not read it now. */
function isClosedFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM" || code === "EIO";
}

/**
 * Release a read stream's descriptor without letting cleanup mask a failure.
 *
 * `createReadStream` opens its descriptor asynchronously, so destroying a
 * stream before that open settles can still surface the open's outcome as an
 * `error` event. Destroying a stream over a file that is still there emits
 * nothing (verified), so this only fires when the body disappeared between
 * `openRead`'s existence check and the open — a narrow window, but one with no
 * listener on it, and an `error` with no listener terminates the process.
 * Attaching a sink first keeps the upload's own failure the one that
 * propagates, which is the outcome the drain classifies and retries on.
 */
function destroyReadStream(stream: NodeJS.ReadableStream): void {
  const destroyable = stream as NodeJS.ReadableStream & { destroy?: () => void };
  try {
    stream.on("error", () => {
      // The upload's own error is the one that matters; this reader is being
      // discarded, so its late open/close failure is not a delivery outcome.
    });
    destroyable.destroy?.();
  } catch {
    // Cleanup must not replace the error the caller is already propagating.
  }
}

function assertBlobUploadPayload(payload: unknown, id: string): BlobUploadPayload {
  if (!isBlobUploadPayload(payload)) {
    if (isRecord(payload) && !isOptionalBlobJsonPointer(payload.jsonPath)) {
      throw new OutboxPayloadShapeError(`blob_upload jsonPath must be an RFC 6901 JSON pointer: ${id}`);
    }
    throw new OutboxPayloadShapeError(`malformed blob_upload payload: ${id}`);
  }
  return payload;
}

function assertRecordBatchPayload(payload: unknown, id: string): RecordBatchPayload {
  if (!isRecord(payload)) {
    throw new OutboxPayloadShapeError(`record_batch payload is not an object: ${id}`);
  }
  if (
    typeof payload.batchId !== "string" ||
    typeof payload.batchSeq !== "number" ||
    typeof payload.connectorId !== "string" ||
    typeof payload.deviceId !== "string" ||
    typeof payload.sourceInstanceId !== "string" ||
    !Array.isArray(payload.records) ||
    !payload.records.every(isLocalDeviceRecordEnvelope)
  ) {
    throw new OutboxPayloadShapeError(`record_batch payload missing required fields: ${id}`);
  }
  return {
    batchId: payload.batchId,
    batchSeq: payload.batchSeq,
    connectorId: payload.connectorId,
    deviceId: payload.deviceId,
    records: payload.records,
    sourceInstanceId: payload.sourceInstanceId,
  };
}

function assertGapPayload(payload: unknown, id: string): GapPayload {
  if (!isRecord(payload)) {
    throw new OutboxPayloadShapeError(`gap payload is not an object: ${id}`);
  }
  if (
    typeof payload.connectorId !== "string" ||
    typeof payload.sourceInstanceId !== "string" ||
    typeof payload.firstSeenAt !== "string" ||
    typeof payload.nextAttemptBackoffMs !== "number" ||
    typeof payload.retryable !== "boolean" ||
    (payload.reason !== "policy_budget" && payload.reason !== "connector_child_failure") ||
    (payload.stream !== undefined && typeof payload.stream !== "string") ||
    (payload.streamBoundary !== undefined && typeof payload.streamBoundary !== "string") ||
    (payload.firstSeenRunId !== undefined && typeof payload.firstSeenRunId !== "string") ||
    (payload.details !== undefined && typeof payload.details !== "string")
  ) {
    throw new OutboxPayloadShapeError(`gap payload missing or invalid fields: ${id}`);
  }
  const gap: GapPayload = {
    connectorId: payload.connectorId,
    firstSeenAt: payload.firstSeenAt,
    nextAttemptBackoffMs: payload.nextAttemptBackoffMs,
    reason: payload.reason,
    retryable: payload.retryable,
    sourceInstanceId: payload.sourceInstanceId,
  };
  if (typeof payload.stream === "string") {
    gap.stream = payload.stream;
  }
  if (typeof payload.streamBoundary === "string") {
    gap.streamBoundary = payload.streamBoundary;
  }
  if (typeof payload.firstSeenRunId === "string") {
    gap.firstSeenRunId = payload.firstSeenRunId;
  }
  if (typeof payload.details === "string") {
    gap.details = payload.details;
  }
  return gap;
}

function assertCheckpointPayload(payload: unknown, id: string): CheckpointPayload {
  if (!isRecord(payload)) {
    throw new OutboxPayloadShapeError(`checkpoint payload is not an object: ${id}`);
  }
  if (
    typeof payload.connectorId !== "string" ||
    typeof payload.sourceInstanceId !== "string" ||
    !isRecord(payload.state)
  ) {
    throw new OutboxPayloadShapeError(`checkpoint payload missing required fields: ${id}`);
  }
  return {
    connectorId: payload.connectorId,
    sourceInstanceId: payload.sourceInstanceId,
    state: payload.state,
  };
}

function assertTerminalRunCommitPayload(payload: unknown, id: string): TerminalRunCommitPayload {
  if (!isRecord(payload)) {
    throw new OutboxPayloadShapeError(`terminal_run_commit payload is not an object: ${id}`);
  }
  if (
    (payload.version !== 1 && payload.version !== 2) ||
    typeof payload.commit_id !== "string" ||
    typeof payload.run_id !== "string" ||
    typeof payload.device_id !== "string" ||
    typeof payload.connector_id !== "string" ||
    typeof payload.connector_instance_id !== "string" ||
    typeof payload.source_instance_id !== "string" ||
    typeof payload.collection_boundary !== "string" ||
    !isRecord(payload.state_delta) ||
    !Array.isArray(payload.terminal_facts) ||
    (payload.version === 1 && payload.terminal_facts.length === 0) ||
    !payload.terminal_facts.every(payload.version === 1 ? isTerminalCollectionFact : isTerminalCoverageFact)
  ) {
    throw new OutboxPayloadShapeError(`terminal_run_commit payload missing or invalid fields: ${id}`);
  }
  const common = {
    collection_boundary: payload.collection_boundary,
    commit_id: payload.commit_id,
    connector_id: payload.connector_id,
    connector_instance_id: payload.connector_instance_id,
    device_id: payload.device_id,
    run_id: payload.run_id,
    source_instance_id: payload.source_instance_id,
    state_delta: payload.state_delta,
  };
  if (payload.version === 2) {
    const facts = payload.terminal_facts.filter(isTerminalCoverageFact);
    if (new Set(facts.map((fact) => fact.stream)).size !== facts.length) {
      throw new OutboxPayloadShapeError(`terminal_run_commit duplicate coverage streams: ${id}`);
    }
    return { ...common, terminal_facts: facts, version: 2 };
  }
  return {
    ...common,
    terminal_facts: payload.terminal_facts.filter(isTerminalCollectionFact),
    version: 1,
  };
}

function isTerminalCoverageFact(value: unknown): value is TerminalCoverageFact {
  if (
    !isRecord(value) ||
    typeof value.stream !== "string" ||
    !value.stream ||
    typeof value.scoped !== "boolean" ||
    !Array.isArray(value.stores) ||
    value.stores.length === 0
  ) {
    return false;
  }
  const { stores } = value;
  return (
    stores.every(
      (store) =>
        isRecord(store) &&
        typeof store.store === "string" &&
        Boolean(store.store) &&
        (["collected", "partial", "unavailable", "failed"] as readonly unknown[]).includes(store.status)
    ) && new Set(stores.map((store) => store.store)).size === stores.length
  );
}

function isTerminalCollectionFact(value: unknown): value is TerminalCollectionFact {
  return (
    isRecord(value) &&
    typeof value.stream === "string" &&
    value.stream.length > 0 &&
    Array.isArray(value.coverage_statuses) &&
    value.coverage_statuses.length > 0 &&
    value.coverage_statuses.every((status) => typeof status === "string" && status.length > 0) &&
    (value.scoped === undefined || typeof value.scoped === "boolean")
  );
}

function isLocalDeviceRecordEnvelope(value: unknown): value is LocalDeviceRecordEnvelope {
  return (
    isRecord(value) &&
    typeof value.batch_id === "string" &&
    typeof value.batch_seq === "number" &&
    typeof value.body_hash === "string" &&
    typeof value.connector_id === "string" &&
    isRecord(value.data) &&
    typeof value.device_id === "string" &&
    typeof value.emitted_at === "string" &&
    typeof value.record_key === "string" &&
    typeof value.source_instance_id === "string" &&
    typeof value.stream === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildOutboxBatchId(input: {
  batchSeq: number;
  connectorId: string;
  records: readonly Extract<EmittedMessage, { type: "RECORD" }>[];
  sourceInstanceId: string;
}): string {
  return `local-batch:${hashCanonicalJson({
    batch_seq: input.batchSeq,
    connector_id: input.connectorId,
    records: input.records.map((record) => ({
      data: record.data,
      emitted_at: record.emitted_at,
      key: String(record.key),
      ...(record.op === "delete" ? { op: record.op } : {}),
      ...recordConditions(record),
      stream: record.stream,
    })),
    source_instance_id: input.sourceInstanceId,
  })}`;
}

function pendingOutboxWorkCount(summary: LocalDeviceOutboxSummary): number {
  return summary.ready + summary.leased;
}

function hasScanBlockingOutboxWork(outbox: LocalDeviceOutbox, sourceInstanceId: string): boolean {
  return (
    outbox.hasNonSucceededWork({
      excludeKinds: ["gap", "terminal_run_commit"],
      // The next run makes its state change anew, so one that still waits does not stop the reading.
      excludeStateChanges: true,
      // It can wait for as long as the file stays closed, and reading new records does not depend on it.
      excludeUnreadableUploads: true,
      sourceInstanceId,
    }) ||
    outbox.hasNonSucceededWork({ kinds: ["terminal_run_commit"], sourceInstanceId, statuses: ["ready", "leased"] })
  );
}

function hasUnsentRecordBatches(outbox: LocalDeviceOutbox, sourceInstanceId: string): boolean {
  return outbox.hasNonSucceededWork({ kinds: ["record_batch"], sourceInstanceId, statuses: ["ready", "leased"] });
}

function hasCheckpointBlockingOutboxWork(outbox: LocalDeviceOutbox, sourceInstanceId: string): boolean {
  return outbox.hasNonSucceededWork({ sourceInstanceId });
}

/**
 * The mutually exclusive lifecycle states a local collector lane can be in,
 * derived from the durable outbox alone. This is the single axis the
 * status/doctor surface and the runbook describe so an operator (or an
 * agent) reading a `pdpp-local-collector doctor` JSON never has to infer
 * the situation from raw counts.
 *
 * Priority order (most-actionable first) when several conditions overlap:
 * `dead_letter` > `stale_lease` > `retryable_backlog` > `draining` >
 * `healthy_idle`.
 *
 * - `dead_letter`: at least one row exhausted retries and needs operator
 *   recovery (`retry-dead-letters`). Drain bandwidth is otherwise fine.
 * - `stale_lease`: a previous runner instance crashed mid-drain and left a
 *   lease past its expiry. The next run recovers it automatically; surfaced
 *   so a stuck lane is visible before then.
 * - `retryable_backlog`: ready work remains but every ready row is waiting
 *   on its retry backoff (nothing claimable this instant). Self-heals on the
 *   next scheduled run; no operator action required.
 * - `draining`: claimable-now or leased work exists — the lane is actively
 *   moving records to the server.
 * - `healthy_idle`: fully drained or nothing collected yet.
 */
export const LOCAL_COLLECTOR_LIFECYCLE_STATES = [
  "healthy_idle",
  "draining",
  "retryable_backlog",
  "dead_letter",
  "stale_lease",
] as const;

export type LocalCollectorLifecycleState = (typeof LOCAL_COLLECTOR_LIFECYCLE_STATES)[number];

export interface LocalCollectorLifecycleInput {
  summary: LocalDeviceOutboxSummary;
}

/**
 * Derive the single mutually-exclusive {@link LocalCollectorLifecycleState}
 * for a lane from its durable outbox summary.
 * Pure and side-effect free so both the heartbeat path and the CLI doctor
 * read the same taxonomy.
 */
export function deriveLocalCollectorLifecycleState(input: LocalCollectorLifecycleInput): LocalCollectorLifecycleState {
  const { summary } = input;
  if (summary.deadLetter > 0) {
    return "dead_letter";
  }
  if (summary.staleLeases > 0) {
    return "stale_lease";
  }
  const claimableNow = Math.max(0, summary.ready - summary.retrying);
  if (summary.leased > 0 || claimableNow > 0) {
    return "draining";
  }
  if (summary.retrying > 0) {
    return "retryable_backlog";
  }
  return "healthy_idle";
}

/**
 * An open policy-budget gap means more history is still to come. The next run
 * continues by itself, so the source is "retrying", never "healthy" and not
 * "blocked".
 */
function heartbeatStatusForOutbox(
  outbox: LocalDeviceOutbox,
  sourceInstanceId: string,
  summary: LocalDeviceOutboxSummary,
  policy: Pick<CollectorOutboxPolicy, "maxQueueDepth">
): "blocked" | "healthy" | "retrying" {
  const continuing = outbox.countOpenGaps({ reason: "policy_budget", sourceInstanceId });
  const pending = pendingOutboxWorkCount(summary);
  if (
    summary.deadLetter > 0 ||
    countOpenBacklogGaps(outbox, sourceInstanceId) > continuing ||
    pending >= policy.maxQueueDepth
  ) {
    return "blocked";
  }
  if (pending > 0 || continuing > 0) {
    return "retrying";
  }
  return "healthy";
}

export function buildHeartbeatOutboxDiagnostics(
  summary: LocalDeviceOutboxSummary,
  options: { backlogOpen?: number; reading?: HeartbeatReadingDiagnostics | null } = {}
): HeartbeatOutboxDiagnostics {
  return {
    ...(options.reading ? { reading: options.reading } : {}),
    backlog_open: Math.max(0, options.backlogOpen ?? 0),
    follows_settings: true,
    dead_letter: summary.deadLetter,
    leased: summary.leased,
    oldest_pending_at: summary.oldestReadyAt,
    oldest_retrying_at: summary.oldestRetryingAt,
    pending: summary.ready,
    retrying: summary.retrying,
    stale_leases: summary.staleLeases,
    succeeded: summary.succeeded,
    total: summary.total,
  };
}

/**
 * Build the redacted `last_error` carried on a heartbeat when the source
 * instance has a dead-letter backlog. Returns null when there are no
 * dead-letter rows so a healthy/draining heartbeat stays quiet. The
 * `top_dead_letter_classes` are already redaction-safe at the outbox
 * boundary; the reference server re-sanitizes them before persistence.
 *
 * This is what lets the dashboard answer "why did these dead-letter?"
 * instead of showing `last_error_json: null` — the cause already lives on
 * each row's `last_error` column but was never propagated up the heartbeat.
 */
function buildHeartbeatDeadLetterError(outbox: LocalDeviceOutbox, sourceInstanceId: string): HeartbeatLastError | null {
  const summary = outbox.deadLetterErrorSummary({ sourceInstanceId });
  if (summary.dead_letter_count === 0) {
    return null;
  }
  return {
    kind: "dead_letter_backlog",
    top_dead_letter_classes: summary.top_classes,
  };
}

function countOpenBacklogGaps(outbox: LocalDeviceOutbox, sourceInstanceId: string): number {
  return outbox.countOpenGaps({ sourceInstanceId });
}

function nextOutboxBatchSeq(outbox: LocalDeviceOutbox, sourceInstanceId: string): number {
  return outbox.maxRecordBatchSeq({ sourceInstanceId }) + 1;
}

/**
 * Drain-before-scan helper for the durable outbox path.
 *
 * Recovers expired leases first so any work abandoned by a previous
 * runner becomes claimable, then exposes a summary the caller can use
 * to decide whether to scan a source for new work or finish out the
 * existing backlog. Matches the design-note ordering: recover, drain
 * acknowledged-safe pending work, only then scan more source data.
 */
export function recoverAndSummarizeOutbox(
  outbox: Pick<LocalDeviceOutbox, "recoverExpiredLeases" | "summary">,
  input: { sourceInstanceId?: string } = {}
): { recovered: number; summary: ReturnType<LocalDeviceOutbox["summary"]> } {
  const recovered = input.sourceInstanceId
    ? outbox.recoverExpiredLeases({ sourceInstanceId: input.sourceInstanceId })
    : outbox.recoverExpiredLeases();
  const summary = input.sourceInstanceId
    ? outbox.summary({ sourceInstanceId: input.sourceInstanceId })
    : outbox.summary();
  return { recovered, summary };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
  }
}

/**
 * Collector context the connector subprocess needs in env beyond
 * `connector.env`. The streaming-registration plumbing (see
 * `connector-runtime.ts → resolveStreamingRegistrationFromEnv`)
 * reads these to construct a registration client.
 */
export interface CollectorChildContext {
  /** Reference server base URL (forwarded as PDPP_REFERENCE_BASE_URL). */
  readonly baseUrl: string;
  /** Device-exporter bearer token (forwarded as PDPP_LOCAL_DEVICE_TOKEN). */
  readonly deviceToken: string;
  /** Optional run id (forwarded as PDPP_RUN_ID). Omit to skip streaming. */
  readonly runId?: string;
}

function buildCollectorChildEnv(context: CollectorChildContext): Record<string, string> {
  const env: Record<string, string> = {
    PDPP_LOCAL_DEVICE_TOKEN: context.deviceToken,
    PDPP_REFERENCE_BASE_URL: context.baseUrl,
  };
  if (context.runId) {
    env.PDPP_RUN_ID = context.runId;
  }
  return env;
}

/**
 * Fixed-capacity stderr ring. Connectors emitting verbose progress logs
 * can otherwise pin proportional heap during long backfills. We retain
 * the tail (which carries the actionable failure message) and prepend a
 * truncation marker when bytes were dropped.
 */
class BoundedStderrBuffer {
  readonly #limit: number;
  readonly #chunks: Buffer[] = [];
  #size = 0;
  #dropped = 0;

  constructor(limit: number) {
    this.#limit = Math.max(1024, limit);
  }

  push(chunk: Buffer): void {
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    while (this.#size > this.#limit && this.#chunks.length > 0) {
      const [head] = this.#chunks;
      if (!head) {
        break;
      }
      const overflow = this.#size - this.#limit;
      if (head.length <= overflow) {
        this.#chunks.shift();
        this.#size -= head.length;
        this.#dropped += head.length;
        continue;
      }
      this.#chunks[0] = head.subarray(overflow);
      this.#size -= overflow;
      this.#dropped += overflow;
      break;
    }
  }

  toString(): string {
    const body = Buffer.concat(this.#chunks).toString("utf8");
    if (this.#dropped === 0) {
      return body;
    }
    return `[truncated ${this.#dropped} stderr bytes]\n${body}`;
  }
}

/**
 * The owner's settings as the connector reads them: a list joined with commas, an empty list as empty text, so that a value
 * in the collector's own environment does not take its place. A setting that cannot be passed on whole stops the run
 * before it starts: the connector would collect what the owner left out.
 */
export function ownerOptionEnv(
  optionNames: readonly string[] = [],
  options: Readonly<Record<string, unknown>> = {}
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(options)) {
    if (!optionNames.includes(name)) {
      throw new Error(
        "This source has a setting that DataConnect on this computer does not know, so nothing was collected. Update DataConnect on this computer."
      );
    }
    const parts = Array.isArray(value) ? (value as unknown[]) : [value];
    const readable = parts.every(
      (part) =>
        typeof part === "boolean" ||
        typeof part === "number" ||
        (typeof part === "string" && !(Array.isArray(value) && part.includes(",")))
    );
    if (!readable) {
      throw new Error("A setting of this source cannot be passed on to the connector, so nothing was collected.");
    }
    env[name] = parts.map(String).join(",");
  }
  return env;
}

function spawnConnector(
  connector: CollectorConnectorSpec,
  childContext: CollectorChildContext,
  executionRoot: string
): ChildProcessWithoutNullStreams {
  const env = {
    ...process.env,
    ...buildCollectorChildEnv(childContext),
    ...connector.env,
  };
  env.PATH = buildCollectorChildPath(env.PATH, executionRoot);
  // Resolve `tsx` to an absolute path rather than trusting the augmented PATH
  // alone: the augmentation is necessary for the child's own tooling but is
  // not sufficient for the spawn itself under a minimal-environment supervisor.
  return spawn(resolveConnectorCommand(connector.command), [...connector.args], {
    cwd: executionRoot,
    env,
  });
}

function buildCollectorChildPath(pathValue: string | undefined, executionRoot: string): string {
  const repoRoot = join(executionRoot, "..", "..");
  return [join(executionRoot, "node_modules", ".bin"), join(repoRoot, "node_modules", ".bin"), pathValue]
    .filter((part): part is string => Boolean(part))
    .join(delimiter);
}
