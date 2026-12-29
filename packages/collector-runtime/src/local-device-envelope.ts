// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type { EmittedMessage, RecordData } from "@pdpp/connector-protocol";

// Private source-only reference contract: the copied module is byte-checked
// against reference-implementation/vendor by local-device-envelope.test.ts.
import type { TerminalRunCommitEnvelopeInput as TerminalRunCommitEnvelopeV1Input } from "./terminal-run-commit.ts";
import { canonicalTerminalRunCommitEnvelope as canonicalV1Envelope } from "./terminal-run-commit.ts";

/** What a connector asks the server to check before it applies a record. Only a server that lists CONDITIONAL_RECORDS does. */
export type RecordConditions = Pick<
  Extract<EmittedMessage, { type: "RECORD" }>,
  "missing_fields" | "only_if_absent" | "replaced_by"
>;

export interface LocalDeviceRecordEnvelope extends RecordConditions {
  batch_id: string;
  batch_seq: number;
  body_hash: string;
  connector_id: string;
  data: RecordData;
  device_id: string;
  emitted_at: string;
  op?: "delete";
  record_key: string;
  source_instance_id: string;
  stream: string;
}

export interface BuildLocalDeviceRecordEnvelopeInput {
  batchId: string;
  batchSeq: number;
  connectorId: string;
  deviceId: string;
  record: Extract<EmittedMessage, { type: "RECORD" }>;
  sourceInstanceId: string;
}

export interface BuildLocalDeviceIngestBatchRequestInput {
  batchId: string;
  batchSeq: number;
  connectorId: string;
  deviceId: string;
  records: readonly LocalDeviceRecordEnvelope[];
  sourceInstanceId: string;
}

export interface LocalDeviceIngestBatchRequest {
  batch_id: string;
  batch_seq: number;
  body_hash: string;
  connector_id: string;
  device_id: string;
  records: (Pick<LocalDeviceRecordEnvelope, "data" | "emitted_at" | "op" | "record_key" | "stream"> &
    RecordConditions)[];
  source_instance_id: string;
}

/** The conditions of a record that has any. Nothing is added to another one, so its hashes and digests stay as they were. */
export function recordConditions(record: RecordConditions): RecordConditions {
  return {
    ...(record.missing_fields === undefined ? {} : { missing_fields: record.missing_fields }),
    ...(record.only_if_absent === undefined ? {} : { only_if_absent: record.only_if_absent }),
    ...(record.replaced_by === undefined ? {} : { replaced_by: record.replaced_by }),
  };
}

export function isConditionalRecord(record: RecordConditions): boolean {
  return Object.keys(recordConditions(record)).length > 0;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(toCanonicalValue(value));
}

export function hashCanonicalJson(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export interface CanonicalCoverageFactInput {
  readonly artifact_digest?: string;
  readonly manifest_fingerprint?: string;
  readonly runtime_accounting?: Record<string, unknown>;
  readonly scoped: boolean;
  readonly stores: readonly {
    readonly store: string;
    readonly status: "collected" | "partial" | "unavailable" | "failed";
  }[];
  readonly stream: string;
}

export type TerminalRunCommitEnvelopeInput =
  | TerminalRunCommitEnvelopeV1Input
  | (Omit<TerminalRunCommitEnvelopeV1Input, "terminal_facts" | "version"> & {
      readonly terminal_facts: readonly CanonicalCoverageFactInput[];
      readonly version: 2;
    });

/**
 * The one hash-authority projection shared by collector and reference server.
 * Version 1 is the private source-only copy in `./terminal-run-commit.ts`,
 * byte-checked against the vendored `@pdpp/reference-contract` by
 * `local-device-envelope.test.ts`. Version 2 (store-level coverage facts) lives
 * here and is hashed by the collector and the reference server through this
 * function. Connector identity MUST already be canonical before entry.
 */
export function canonicalTerminalRunCommitEnvelope(input: TerminalRunCommitEnvelopeInput): unknown {
  validateSourceInstanceId(input.source_instance_id);
  if (input.version === 2) {
    return toCanonicalValue({
      collection_boundary: input.collection_boundary,
      commit_id: input.commit_id,
      connector_id: input.connector_id,
      connector_instance_id: input.connector_instance_id,
      device_id: input.device_id,
      run_id: input.run_id,
      source_instance_id: input.source_instance_id,
      state_delta: input.state_delta,
      terminal_facts: input.terminal_facts
        .map((fact) => ({
          ...(fact.artifact_digest ? { artifact_digest: fact.artifact_digest } : {}),
          ...(fact.manifest_fingerprint ? { manifest_fingerprint: fact.manifest_fingerprint } : {}),
          ...(fact.runtime_accounting ? { runtime_accounting: fact.runtime_accounting } : {}),
          scoped: fact.scoped,
          stores: [...fact.stores].sort((left, right) => compareCodeUnits(left.store, right.store)),
          stream: fact.stream,
        }))
        .sort((left, right) => compareCodeUnits(left.stream, right.stream)),
      version: 2,
    });
  }
  return canonicalV1Envelope(input);
}
export type { CanonicalTerminalFactInput } from "./terminal-run-commit.ts";

/**
 * Canonical string form of a RECORD envelope key (spec-core.md "The RECORD
 * envelope"): a single part is used as-is in either spelling. A compound key is the minified
 * JSON array of its string components, in manifest `primary_key` order.
 */
export function canonicalRecordKey(key: string | readonly string[]): string {
  if (typeof key === "string") {
    return key;
  }
  return key.length === 1 && typeof key[0] === "string" ? key[0] : JSON.stringify(key);
}

export interface RecordDeliveryDigests {
  /** Names what is sent for the record: its data, or its delete. */
  readonly content: Uint8Array;
  /** Names the record: its stream and key. */
  readonly record: Uint8Array;
}

/**
 * Two records are the same delivery when both digests match. `emitted_at` and
 * the batch fields are left out because a rescan stamps them anew for a record
 * that did not change.
 */
export function recordDeliveryDigests(
  record: Pick<LocalDeviceRecordEnvelope, "data" | "op" | "record_key" | "stream"> & RecordConditions
): RecordDeliveryDigests {
  return {
    content: shortDigest([
      record.op === "delete" ? "delete" : "upsert",
      record.data,
      ...(isConditionalRecord(record) ? [recordConditions(record)] : []),
    ]),
    record: shortDigest([record.stream, record.record_key]),
  };
}

/** 128 bits of SHA-256: chance collisions stay out of reach, and one digest is stored per record of a long history. */
function shortDigest(value: unknown): Uint8Array {
  return createHash("sha256").update(canonicalJson(value)).digest().subarray(0, 16);
}

function validateSourceInstanceId(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("sourceInstanceId must be a non-blank string");
  }
}

export function buildLocalDeviceRecordEnvelope(input: BuildLocalDeviceRecordEnvelopeInput): LocalDeviceRecordEnvelope {
  validateSourceInstanceId(input.sourceInstanceId);
  const body = {
    connector_id: input.connectorId,
    data: toNormalizedRecordData(input.record.data),
    emitted_at: input.record.emitted_at,
    ...(input.record.op === "delete" ? { op: "delete" as const } : {}),
    ...recordConditions(input.record),
    record_key: canonicalRecordKey(input.record.key),
    stream: input.record.stream,
  };

  return {
    batch_id: input.batchId,
    batch_seq: input.batchSeq,
    body_hash: hashCanonicalJson(body),
    device_id: input.deviceId,
    source_instance_id: input.sourceInstanceId,
    ...body,
  };
}

/**
 * The one shipped envelope-to-wire boundary used by durable and legacy queue
 * senders. The idempotency hash deliberately covers the complete stored
 * envelopes while the HTTP body projects only record fields; keeping both
 * operations here prevents those representations from drifting independently.
 */
export function buildLocalDeviceIngestBatchRequest(
  input: BuildLocalDeviceIngestBatchRequestInput
): LocalDeviceIngestBatchRequest {
  validateSourceInstanceId(input.sourceInstanceId);
  if (input.records.some((record) => record.source_instance_id !== input.sourceInstanceId)) {
    throw new Error("batch sourceInstanceId must match every record envelope");
  }
  for (const record of input.records) {
    if (record.batch_id !== input.batchId) {
      throw new Error("batch batchId must match every record envelope");
    }
    if (record.batch_seq !== input.batchSeq) {
      throw new Error("batch batchSeq must match every record envelope");
    }
    if (record.connector_id !== input.connectorId) {
      throw new Error("batch connectorId must match every record envelope");
    }
    if (record.device_id !== input.deviceId) {
      throw new Error("batch deviceId must match every record envelope");
    }
  }
  const records = input.records.map((record) => ({
    data: record.data,
    emitted_at: record.emitted_at,
    ...(record.op === "delete" ? { op: record.op } : {}),
    ...recordConditions(record),
    record_key: record.record_key,
    stream: record.stream,
  }));
  return {
    batch_id: input.batchId,
    batch_seq: input.batchSeq,
    // The server rebuilds the envelope hash from the fields it knows, and neither `op` nor a condition is one of them. It
    // also takes the hash of the records as sent, so a batch with one of these uses that one.
    body_hash: hashCanonicalJson(
      records.some((record) => record.op === "delete" || isConditionalRecord(record)) ? records : input.records
    ),
    connector_id: input.connectorId,
    device_id: input.deviceId,
    records,
    source_instance_id: input.sourceInstanceId,
  };
}

/** Order strings by UTF-16 code unit, the order a bare sort() uses. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function toCanonicalValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => toCanonicalValue(item));
  }

  const out: Record<string, unknown> = {};
  // Canonical JSON hashes depend on this key order; do not use localeCompare.
  for (const key of Object.keys(value).sort(compareCodeUnits)) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined) {
      continue;
    }
    const child = toCanonicalValue(item);
    if (key === "__proto__") {
      Object.defineProperty(out, key, { configurable: true, enumerable: true, value: child, writable: true });
    } else {
      out[key] = child;
    }
  }
  return out;
}

function toNormalizedRecordData(data: RecordData): RecordData {
  return toCanonicalValue(data) as RecordData;
}
