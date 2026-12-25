// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Canonical `rs.client-event.derive` operation.
 *
 * Pure function: given a committed record-change descriptor and the active
 * client event subscriptions, produce the (projection-safe) envelopes that
 * should be enqueued for delivery. The output is a hint, not a record body —
 * derivation never returns field values, projected data, or resource ids
 * outside the subscription's bound scope snapshot.
 *
 * Boundary rules:
 * - This module SHALL NOT import Fastify, Next, SQLite, Postgres, a raw SQL
 *   handle, server-internal route/auth modules, or `process` / `process.env`.
 * - It SHALL NOT call back into ingest, storage, or delivery; callers wire
 *   that.
 */

export interface RecordChangeDescriptor {
  readonly connectionId?: string | null;
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly data?: Readonly<Record<string, unknown>> | null;
  readonly emittedAt: string;
  /** Owner subject for the changed connector instance, when known. */
  readonly ownerSubjectId?: string | null;
  /** The live record before an edit or delete, so that leaving a time limit is a change too. */
  readonly previousData?: Readonly<Record<string, unknown>> | null;
  readonly recordKey?: string | null;
  readonly stream: string;
  /** Monotonic per (connector_instance, stream) version from `record_changes`. */
  readonly version: number;
}

export interface SubscriptionScopeStream {
  readonly instance_ids?: readonly string[];
  readonly name: string;
  readonly resources?: readonly string[];
  readonly time_constraint?: { field: string; since?: string | null; until?: string | null };
}

export interface SubscriptionScope {
  /** Optional client-supplied narrowing (subset of stream names from grant). */
  readonly filters?: { streams?: readonly string[] };
  readonly source?: { connector_id?: string; kind?: string; id?: string };
  readonly streams: readonly SubscriptionScopeStream[];
}

export interface ActiveSubscription {
  readonly authorityKind?: "client_grant" | "trusted_owner_agent";
  readonly clientId: string;
  readonly grantId: string | null;
  readonly scope: SubscriptionScope;
  readonly status: "active";
  readonly subjectId?: string | null;
  readonly subscriptionId: string;
}

export type DerivedEventType =
  | "pdpp.records.changed"
  | "pdpp.subscription.verify"
  | "pdpp.subscription.test"
  | "pdpp.grant.revoked";

export interface DerivedEvent {
  readonly data: {
    readonly connector_id?: string;
    readonly stream?: string;
    readonly connection_id?: string | null;
    readonly changes_since?: string;
    readonly change_count_hint?: number;
    readonly challenge?: string;
  };
  readonly occurredAt: string;
  readonly subscriptionId: string;
  readonly type: DerivedEventType;
}

function findScopeStream(scope: SubscriptionScope, stream: string): SubscriptionScopeStream | null {
  return scope.streams.find((s) => s.name === stream) ?? scope.streams.find((s) => s.name === "*") ?? null;
}

function changePassesTimeConstraint(
  change: RecordChangeDescriptor,
  constraint: SubscriptionScopeStream["time_constraint"]
): boolean {
  if (!constraint) {
    return true;
  }
  return [change.data, change.previousData].some((data) => isWithinTimeConstraint(data, constraint));
}

function isWithinTimeConstraint(
  data: RecordChangeDescriptor["data"],
  constraint: NonNullable<SubscriptionScopeStream["time_constraint"]>
): boolean {
  const rawValue = data?.[constraint.field];
  const recordTime = typeof rawValue === "string" ? Date.parse(rawValue) : Number.NaN;
  if (Number.isNaN(recordTime)) {
    return false;
  }
  const since = constraint.since ? Date.parse(constraint.since) : null;
  const until = constraint.until ? Date.parse(constraint.until) : null;
  return !(
    (since !== null && (Number.isNaN(since) || recordTime < since)) ||
    (until !== null && (Number.isNaN(until) || recordTime >= until))
  );
}

function inGrantScope(scope: SubscriptionScope, change: RecordChangeDescriptor): boolean {
  const filterList = scope.filters?.streams;
  if (filterList && !filterList.includes(change.stream)) {
    return false;
  }
  if (!(scope.source?.connector_id && scope.source.connector_id === change.connectorId)) {
    return false;
  }
  const match = findScopeStream(scope, change.stream);
  if (!match) {
    return false;
  }
  if (!(Array.isArray(match.instance_ids) && match.instance_ids.includes(change.connectorInstanceId))) {
    return false;
  }
  if (match.resources?.length && !(change.recordKey && match.resources.includes(change.recordKey))) {
    return false;
  }
  return changePassesTimeConstraint(change, match.time_constraint);
}

function subscriptionCanSeeChange(sub: ActiveSubscription, change: RecordChangeDescriptor): boolean {
  if (
    sub.authorityKind === "trusted_owner_agent" &&
    (!(sub.subjectId && change.ownerSubjectId) || sub.subjectId !== change.ownerSubjectId)
  ) {
    return false;
  }
  if (sub.authorityKind === "trusted_owner_agent") {
    const filterList = sub.scope.filters?.streams;
    return !(filterList && !filterList.includes(change.stream)) && Boolean(findScopeStream(sub.scope, change.stream));
  }
  return inGrantScope(sub.scope, change);
}

/** Makes the opaque token with which this subscriber reads the changes after `version`. */
export type ChangeTokenIssuer = (subscription: ActiveSubscription, change: RecordChangeDescriptor, version: number) => string;

export function deriveClientEventsFromRecordChange(
  change: RecordChangeDescriptor,
  subscriptions: readonly ActiveSubscription[],
  changesAfter: ChangeTokenIssuer
): readonly DerivedEvent[] {
  const out: DerivedEvent[] = [];
  for (const sub of subscriptions) {
    if (sub.status !== "active") {
      continue;
    }
    if (!subscriptionCanSeeChange(sub, change)) {
      continue;
    }
    const scopeStream = findScopeStream(sub.scope, change.stream);
    const includeConnectionId =
      sub.authorityKind === "trusted_owner_agent" ||
      scopeStream?.name === "*" ||
      Boolean(scopeStream?.instance_ids?.length);
    out.push({
      data: {
        ...(sub.authorityKind === "trusted_owner_agent" ? { connector_id: change.connectorId } : {}),
        stream: change.stream,
        ...(includeConnectionId ? { connection_id: change.connectionId ?? null } : {}),
        change_count_hint: 1,
        // The records list answers with versions above the token's, so it points just before this change.
        changes_since: changesAfter(sub, change, Math.max(0, change.version - 1)),
      },
      occurredAt: change.emittedAt,
      subscriptionId: sub.subscriptionId,
      type: "pdpp.records.changed",
    });
  }
  return out;
}

/** Build a `subscription.verify` envelope. */
export function buildVerifyEvent(subscriptionId: string, challenge: string, occurredAt: string): DerivedEvent {
  return {
    data: { challenge },
    occurredAt,
    subscriptionId,
    type: "pdpp.subscription.verify",
  };
}

/** Build a `subscription.test` envelope. */
export function buildTestEvent(subscriptionId: string, occurredAt: string): DerivedEvent {
  return {
    data: {},
    occurredAt,
    subscriptionId,
    type: "pdpp.subscription.test",
  };
}

/** Build a `grant.revoked` envelope. */
export function buildGrantRevokedEvent(subscriptionId: string, occurredAt: string): DerivedEvent {
  return {
    data: {},
    occurredAt,
    subscriptionId,
    type: "pdpp.grant.revoked",
  };
}
