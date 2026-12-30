// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Server-side wiring for the narrowing-only device scope a `connect`-style
 * local collector may offer at enroll time (`POST
 * /_ref/device-exporters/enroll`'s optional `collection_scope` body field).
 *
 * The contract checks whether a device request would widen the limit on
 * the code. The server distinguishes an explicit full pass from an omitted
 * limit and previews the saved scope. The state write checks the current
 * scope again when the device uses the code.
 */

import { COLLECTION_SCOPE_STATE_KEY, readStoredCollectionScope } from "./local-collection-scope.ts";
import type { CollectionScope, DeviceScopeRequest, ScopeNarrowingVerdict } from "@pdpp/reference-contract/evidence";
import { defaultUndeclaredScope, normalizeCollectionScope, resolveEffectiveEnrollmentScope } from "@pdpp/reference-contract/evidence";

/** Validate `collection_scope.since`. `undefined`/`null` means "not declared", not an error. */
function parseScopeSince(value: unknown): { ok: true; since?: string } | { ok: false; message: string } {
  if (value === undefined || value === null) {
    return { ok: true };
  }
  if (typeof value !== "string" || !value.trim()) {
    return { message: "collection_scope.since must be a non-empty ISO-8601 string", ok: false };
  }
  if (Number.isNaN(Date.parse(value.trim()))) {
    return { message: `collection_scope.since is not a parseable instant: ${value}`, ok: false };
  }
  return { ok: true, since: value.trim() };
}

/** Validate `collection_scope.source_roots`. `undefined`/`null` means "not declared", not an error. */
function parseScopeSourceRoots(value: unknown): { ok: true; source_roots?: string[] } | { ok: false; message: string } {
  if (value === undefined || value === null) {
    return { ok: true };
  }
  if (!Array.isArray(value)) {
    return { message: "collection_scope.source_roots must be an array of strings", ok: false };
  }
  const roots: string[] = [];
  for (const root of value) {
    if (typeof root !== "string" || !root.trim()) {
      return { message: "collection_scope.source_roots entries must be non-empty strings", ok: false };
    }
    roots.push(root.trim());
  }
  return roots.length > 0 ? { ok: true, source_roots: roots } : { ok: true };
}

/**
 * Validate the optional `collection_scope` field on an enroll request body.
 *
 * `undefined` (the field was never sent) is `{ kind: "unspecified" }` — a
 * device with no opinion. An explicit `null` or `{}` is a declared full pass
 * (`{ kind: "declared", scope: null }`), NOT the same as omitting the field:
 * this is the one place a device can request "all" outright, and it is still
 * subject to the narrowing-only check against whatever the server already
 * declared.
 */
export function parseDeviceScopeRequest(
  value: unknown
): { ok: true; request: DeviceScopeRequest } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, request: { kind: "unspecified" } };
  }
  if (value === null) {
    return { ok: true, request: { kind: "declared", scope: null } };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { message: "collection_scope must be an object", ok: false };
  }
  const body = value as Record<string, unknown>;
  const since = parseScopeSince(body.since);
  if (!since.ok) {
    return since;
  }
  const roots = parseScopeSourceRoots(body.source_roots);
  if (!roots.ok) {
    return roots;
  }
  if (since.since === undefined && roots.source_roots === undefined) {
    // An explicitly-empty `{}` is the same declared-full-pass shape as `null`.
    return { ok: true, request: { kind: "declared", scope: null } };
  }
  return {
    ok: true,
    request: {
      kind: "declared",
      scope: {
        ...(since.since === undefined ? {} : { since: since.since }),
        ...(roots.source_roots === undefined ? {} : { source_roots: roots.source_roots }),
      },
    },
  };
}

/** Resolve the declared limit or the default used to initialize a new source. */
export function resolveEnrollmentScope(input: {
  readonly device: DeviceScopeRequest;
  readonly now: string;
  readonly serverDeclared: CollectionScope | null | undefined;
}): ScopeNarrowingVerdict {
  // SQL NULL means omitted. An empty object preserves an explicit owner request for all history.
  if (input.device.kind === "unspecified" && input.serverDeclared && !normalizeCollectionScope(input.serverDeclared)) {
    return { accepted: true, effective: null };
  }
  return resolveEffectiveEnrollmentScope(input);
}

/** Preview the limit without freezing an existing source's settings into the code. */
export async function previewEnrollmentScope(
  getState: (
    target: { connector_id: string; connector_instance_id: string },
    options: { grantId: null; allowedStreams: string[] }
  ) => Promise<{ state?: Record<string, unknown> | null }>,
  connectorId: string,
  connectionId: string | null,
  declared: CollectionScope | null,
  createdAt: string
): Promise<CollectionScope | null> {
  if (declared) return normalizeCollectionScope(declared);
  if (connectionId) {
    const { state } = await getState(
      { connector_id: connectorId, connector_instance_id: connectionId },
      { allowedStreams: [COLLECTION_SCOPE_STATE_KEY], grantId: null }
    );
    if (state && Object.hasOwn(state, COLLECTION_SCOPE_STATE_KEY)) return readStoredCollectionScope(state).scope;
  }
  return defaultUndeclaredScope(createdAt);
}
