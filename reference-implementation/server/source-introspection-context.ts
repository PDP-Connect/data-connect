// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ResolvedGrantStream } from "@pdpp/reference-contract/public/source";
import { parseCoreResolvedGrant } from "./core-source-authorization.ts";
import {
  buildGrantedAuthorizationDetail,
  requireGrantedAuthorizationDetailEnvelope,
} from "./source-approved-authorization.ts";

type JsonObject = Record<string, unknown>;

export type SourceIntrospectionFailureCode =
  | "context.field_not_granted"
  | "context.grant_mismatch"
  | "context.identity_mismatch"
  | "context.instance_mismatch"
  | "context.kind_mismatch"
  | "context.rights_duplicated"
  | "context.rights_missing"
  | "context.source_mismatch"
  | "context.stream_not_allowed";

export class SourceIntrospectionContextError extends Error {
  readonly code: SourceIntrospectionFailureCode;

  constructor(code: SourceIntrospectionFailureCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface SourceReadRequest {
  readonly fields?: readonly string[] | undefined;
  readonly instance_id?: string | undefined;
  readonly stream: string;
}

const SUPPLEMENTARY_RIGHT_KEYS = [
  "authorization_details",
  "fields",
  "instance_ids",
  "resources",
  "sort_field",
  "streams",
  "time_constraint",
] as const;

function fail(code: SourceIntrospectionFailureCode, message: string): never {
  throw new SourceIntrospectionContextError(code, message);
}

function requireObject(value: unknown, code: SourceIntrospectionFailureCode, label: string): JsonObject {
  if (!(value && typeof value === "object" && !Array.isArray(value))) {
    fail(code, `${label} is missing or invalid`);
  }
  return value as JsonObject;
}

function requireSingleDetail(info: JsonObject): JsonObject {
  if (!Array.isArray(info.authorization_details) || info.authorization_details.length !== 1) {
    fail("context.rights_missing", "Introspection must carry one granted authorization detail");
  }
  return requireObject(info.authorization_details[0], "context.rights_missing", "Granted authorization detail");
}

function rejectDuplicatedRights(info: JsonObject, pdpp: JsonObject): void {
  if (info.grant !== undefined) {
    fail("context.rights_duplicated", "Supplementary context duplicates approved rights");
  }
  const duplicatedRight = SUPPLEMENTARY_RIGHT_KEYS.find((key) => pdpp[key] !== undefined);
  if (duplicatedRight) {
    fail("context.rights_duplicated", `PDPP context duplicates '${duplicatedRight}' rights`);
  }
}

function requireBindingIdentity(info: JsonObject, pdpp: JsonObject): void {
  if (info.client_id !== pdpp.client_id || info.subject_id !== pdpp.subject_id) {
    fail("context.identity_mismatch", "Introspection identity does not match its PDPP context");
  }
  if (info.grant_id !== pdpp.grant_id) {
    fail("context.grant_mismatch", "Introspection grant does not match its PDPP context");
  }
}

function requireBindingContext(info: JsonObject): JsonObject {
  const pdpp = requireObject(info.pdpp, "context.kind_mismatch", "PDPP context");
  rejectDuplicatedRights(info, pdpp);
  if (pdpp.context_kind !== "oauth_rar_0_1") {
    fail("context.kind_mismatch", "PDPP context kind is not supported");
  }
  requireBindingIdentity(info, pdpp);
  return pdpp;
}

function requireMatchingSource(detail: JsonObject, pdpp: JsonObject): JsonObject {
  const source = requireObject(detail.source, "context.source_mismatch", "Granted source");
  const contextSource = requireObject(pdpp.source, "context.source_mismatch", "PDPP source");
  if (source.id !== contextSource.id || source.kind !== contextSource.kind) {
    fail("context.source_mismatch", "Granted source does not match its PDPP context");
  }
  return source;
}

function resolvedGrantInput(info: JsonObject, pdpp: JsonObject, detail: JsonObject, source: JsonObject): JsonObject {
  return {
    access_mode: detail.access_mode,
    client: { client_id: pdpp.client_id },
    // Absent-only expiry: omit the field when the token carries no `exp`.
    ...(typeof info.exp === "number" ? { expires_at: new Date(info.exp * 1000).toISOString() } : {}),
    grant_id: pdpp.grant_id,
    issued_at: pdpp.issued_at,
    ...(detail.purpose_description ? { purpose_description: detail.purpose_description } : {}),
    purpose_code: detail.purpose_code,
    ...(detail.retention ? { retention: detail.retention } : {}),
    ...(detail.selection_preset ? { selection_preset: detail.selection_preset } : {}),
    source,
    source_declaration: pdpp.source_declaration,
    // detail.streams carry the frozen sort_field through unchanged.
    streams: detail.streams,
    subject: { id: pdpp.subject_id },
    version: pdpp.grant_version ?? "0.1.0",
  };
}

function parseGrantedContext(info: JsonObject, pdpp: JsonObject, detail: JsonObject, source: JsonObject) {
  try {
    requireGrantedAuthorizationDetailEnvelope(detail);
    return parseCoreResolvedGrant(resolvedGrantInput(info, pdpp, detail, source));
  } catch (cause: unknown) {
    const error = new SourceIntrospectionContextError(
      "context.rights_missing",
      "Granted authorization detail is invalid"
    );
    error.cause = cause;
    throw error;
  }
}

function bindingKey(stream: unknown, handle: unknown): string {
  return JSON.stringify([stream, handle]);
}

/**
 * The approved streams with each instance named by its stored id. The wire names instances by the app's own handles
 * (Core 2001), and `pdpp_instance_bindings` is the only map from a handle to a stored instance. A name without a
 * binding stays as it is: `pairwiseClientReadMap` then refuses the grant, because the bindings do not cover it.
 */
function streamsByStoredInstance(info: JsonObject, streams: unknown): unknown {
  const bindings = info.pdpp_instance_bindings;
  if (!(Array.isArray(bindings) && Array.isArray(streams))) {
    return streams;
  }
  const storedIds = new Map<string, unknown>();
  for (const binding of bindings as (JsonObject | null)[]) {
    storedIds.set(bindingKey(binding?.stream, binding?.instance_id), binding?.rs_instance);
  }
  return (streams as (JsonObject | null)[]).map((stream) =>
    Array.isArray(stream?.instance_ids)
      ? {
          ...stream,
          instance_ids: stream.instance_ids.map((id: unknown) => storedIds.get(bindingKey(stream.name, id)) ?? id),
        }
      : stream
  );
}

/** Resolve complete client context from one authenticated introspection response. */
export function resolveSourceIntrospectionContext(value: unknown): JsonObject {
  const info = requireObject(value, "context.rights_missing", "Introspection response");
  const pdpp = requireBindingContext(info);
  const wireDetail = requireSingleDetail(info);
  const detail = { ...wireDetail, streams: streamsByStoredInstance(info, wireDetail.streams) };
  const source = requireMatchingSource(detail, pdpp);
  const grant = parseGrantedContext(info, pdpp, detail, source);
  return { ...info, grant };
}

function requireApprovedStream(
  value: unknown,
  streamName: string
): ResolvedGrantStream & { sort_field?: string } {
  const info = requireObject(value, "context.rights_missing", "Resolved authorization context");
  const stream = parseCoreResolvedGrant(info.grant).streams.find((candidate) => candidate.name === streamName);
  return stream ?? fail("context.stream_not_allowed", `Stream '${streamName}' is not approved`);
}

function enforceSelectors(
  stream: ResolvedGrantStream & { sort_field?: string },
  request: SourceReadRequest
): void {
  if (request.instance_id && !stream.instance_ids.includes(request.instance_id)) {
    fail("context.instance_mismatch", "The requested source instance is not approved");
  }
  if (request.fields?.some((field) => !stream.fields.includes(field))) {
    fail("context.field_not_granted", "The requested field is not approved");
  }
}

/** Enforce request selectors from the response-derived grant before route handling. */
export function enforceSourceReadRequest(value: unknown, request: SourceReadRequest): void {
  const stream = requireApprovedStream(value, request.stream);
  enforceSelectors(stream, request);
}

/**
 * The wire answer for a key that covers several grants. Core "Token introspection": one answer carries all the context
 * the resource side needs, so each grant appears in full as its own element, and each instance binding names the grant
 * it belongs to (Access extension 5.2). `members` are the grants' own answers, already carrying their bindings.
 */
export function projectPackageIntrospectionWireContext(value: unknown, members: readonly unknown[]): JsonObject {
  const info = requireObject(value, "context.rights_missing", "Introspection response");
  const answers = members.map(projectSourceIntrospectionWireContext);
  return {
    ...info,
    authorization_details: answers.flatMap((answer) => answer.authorization_details as readonly unknown[]),
    pdpp_instance_bindings: answers.flatMap((answer) =>
      ((answer.pdpp_instance_bindings ?? []) as readonly JsonObject[]).map((binding) => ({
        grant_id: answer.grant_id,
        ...binding,
      }))
    ),
  };
}

/** Project the AS-internal grant into the single-rights RFC 7662 wire carrier. */
export function projectSourceIntrospectionWireContext(value: unknown): JsonObject {
  const info = requireObject(value, "context.rights_missing", "Introspection response");
  if (info.pdpp_token_kind !== "client") {
    return { ...info };
  }
  const grant = parseCoreResolvedGrant(info.grant);
  const {
    client_visible_grant: clientVisibleGrant,
    grant: _internalGrant,
    grant_trust_signal: relianceRecord,
    ...bindingAndLifecycle
  } = info;
  return {
    ...bindingAndLifecycle,
    // Core 2001: the same element the app got with its token. This server's own resource side turns the handles
    // back into stored instances through `pdpp_instance_bindings` (`resolveSourceIntrospectionContext`).
    authorization_details: [
      clientVisibleGrant
        ? {
            ...buildGrantedAuthorizationDetail(clientVisibleGrant as Parameters<typeof buildGrantedAuthorizationDetail>[0]),
            grant: clientVisibleGrant,
          }
        : buildGrantedAuthorizationDetail(grant),
    ],
    pdpp: {
      client_id: info.client_id,
      context_kind: "oauth_rar_0_1",
      grant_id: info.grant_id,
      ...(grant.version === "0.2.0" ? { grant_version: grant.version } : {}),
      issued_at: grant.issued_at,
      source: grant.source,
      source_declaration: grant.source_declaration,
      subject_id: info.subject_id,
      // The trust signal the AS relied on to accept this client's identity
      // (spec-core.md#trust-registry-queries). Present only when it relied on one:
      // a relying party has to be able to read back which signal was relied on and
      // when, because a status may be withdrawn after issuance. Absent means the
      // AS relied on no assertion, which is a different claim from an empty one.
      ...(relianceRecord ? { trust_signal: relianceRecord } : {}),
    },
  };
}
