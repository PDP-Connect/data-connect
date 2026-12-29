// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readStoredTime } from "../../../../../../reference-implementation/vendor/display/src/time/read-stored-time.ts";
import { holdAppliesTo } from "../../../../../../reference-implementation/server/connector-install/add-install-policy.ts";

/** Why an update waits for the person. Mirrors the reference server's classifier. */
export type HeldUpdateReason =
  | "sign_in"
  | "permissions"
  | "new_streams"
  | "removed_streams"
  | "different_publisher"
  | "new_major_version"
  | "renames_records"
  | "unknown";

export interface HeldUpdateView {
  readonly at: string | null;
  readonly digest: string;
  /** The person-facing labels of the streams that are added or removed (server: `display.label`). */
  readonly kinds: readonly string[];
  readonly reason: HeldUpdateReason;
  readonly version: string | null;
}

export interface SourceAutoUpdateView {
  readonly held: HeldUpdateView | null;
  readonly blocked?: { readonly at: string | null } | null;
  /** The automatic install of this release failed. The server clears it when that version or a newer one installs. */
  readonly installFailed: { readonly at: string | null; readonly digest: string; readonly version: string | null } | null;
  /** When a failed first sync could not be undone: that update may be the cause. */
  /** `affectsYou`: the failed sync was one of this person's own. False when it was someone else's or the server did not say. */
  readonly mayBeCause: { readonly affectsYou: boolean; readonly at: string | null } | null;
  /** The newest release that stopped a sync and was rolled back; the sentences date it. */
  readonly skipped: { readonly affectsYou: boolean; readonly at: string | null; readonly cause?: "stopped_sync" | "two_tries"; readonly digest: string; readonly version: string | null } | null;
  /** Every release that was skipped, newest or not. A release in this set is never offered or installed again. */
  readonly skippedDigests: readonly string[];
  readonly updatedAt: string | null;
  readonly updatedVersion: string | null;
}

export interface ConnectorAutoUpdateView {
  readonly connectors: ReadonlyMap<string, SourceAutoUpdateView>;
  /** Keep both spellings when the server registers them as independent connectors. */
  readonly exactConnectors?: ReadonlyMap<string, SourceAutoUpdateView>;
  readonly enabled: boolean;
}

/**
 * How a connector's key is compared: trimmed, and `_` read as `-` (the catalog spells keys with hyphens, manifests with
 * either). Kept here, not borrowed from the install presentation, so the install client stays free of the setup planner.
 */
export function autoUpdateKey(key: string): string {
  return key.trim().replaceAll("_", "-");
}

const REASONS: readonly HeldUpdateReason[] = [
  "sign_in",
  "permissions",
  "new_streams",
  "removed_streams",
  "different_publisher",
  "new_major_version",
  "renames_records",
  "unknown",
];

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * A time a sentence will write as a date, by the same strict reading the date words use. One that is not a time
 * (a day that does not exist, hour 24) reads as absent: the page then has no date line, and does not fail.
 */
function dateText(value: unknown): string | null {
  const at = text(value);
  return at !== null && readStoredTime(at).kind !== "unreadable" ? at : null;
}

function readHeld(value: unknown): HeldUpdateView | null {
  const held = record(value);
  const at = dateText(held?.at);
  const digest = text(held?.digest);
  const reason = REASONS.find((candidate) => candidate === held?.reason);
  // A bad date is not a reason to tell the person that the held release will install on its own.
  if (!held || !digest) return null;
  const kinds = Array.isArray(held.kinds) ? held.kinds.filter((kind): kind is string => typeof kind === "string") : [];
  // A reason this app does not know still holds the update: it reads as the "unknown" case.
  return { at, digest, kinds, reason: reason ?? "unknown", version: text(held.version) };
}

/** Reads `GET /v1/owner/connector-install/auto-update`. Anything unreadable is "not known", never a guess. */
export function parseConnectorAutoUpdate(payload: unknown): ConnectorAutoUpdateView | null {
  const body = record(payload);
  const data = record(body?.data);
  if (body?.object !== "connector_auto_update" || !data || typeof data.enabled !== "boolean") return null;
  const connectors = new Map<string, SourceAutoUpdateView>();
  const exactConnectors = new Map<string, SourceAutoUpdateView>();
  for (const [connectorId, raw] of Object.entries(record(data.connectors) ?? {})) {
    const row = record(raw);
    if (!row) continue;
    const skipped = record(row.skipped);
    const skippedAt = dateText(skipped?.at);
    const skippedDigest = text(skipped?.digest);
    const failed = record(row.install_failed);
    const failedAt = dateText(failed?.at);
    const failedDigest = text(failed?.digest);
    const causeRow = record(row.may_be_cause);
    const cause = dateText(causeRow?.at);
    const blocked = record(row.blocked);
    const source: SourceAutoUpdateView = {
      held: readHeld(row.held),
      ...(blocked && Object.hasOwn(blocked, "at") ? { blocked: { at: dateText(blocked.at) } } : {}),
      installFailed: failedDigest ? { at: failedAt, digest: failedDigest, version: text(failed?.version) } : null,
      mayBeCause: causeRow && Object.hasOwn(causeRow, "at") ? { affectsYou: causeRow.affects_you === true, at: cause } : null,
      skipped: skippedDigest ? { affectsYou: skipped?.affects_you === true, at: skippedAt, cause: skipped?.cause === "two_tries" ? "two_tries" : "stopped_sync", digest: skippedDigest, version: text(skipped?.version) } : null,
      skippedDigests: [
        ...new Set([
          ...(Array.isArray(row.skipped_digests) ? row.skipped_digests.map((entry) => text(record(entry)?.digest)) : []),
          skippedDigest,
        ].filter((digest): digest is string => digest !== null)),
      ],
      updatedAt: dateText(row.updated_at),
      updatedVersion: text(row.updated_version),
    };
    exactConnectors.set(connectorId.trim(), source);
    connectors.set(autoUpdateKey(connectorId), source);
  }
  return { connectors, exactConnectors, enabled: data.enabled };
}

/** The state of one connector, by any spelling of its key. */
export function autoUpdateFor(view: ConnectorAutoUpdateView | null, ...keys: readonly (string | null | undefined)[]): SourceAutoUpdateView | null {
  for (const key of keys) {
    const found = key ? view?.connectors.get(autoUpdateKey(key)) : undefined;
    if (found) return found;
  }
  return null;
}

/** Whether this release was skipped for good (it stopped a sync). A skipped release is never offered. */
export function isSkippedRelease(auto: SourceAutoUpdateView | null, digest: string | undefined): boolean {
  return auto !== null && digest !== undefined && auto.skippedDigests.includes(digest);
}

/**
 * Whether an update the page would offer waits for the person, and the hold that says why. One rule for every page:
 * it waits when the switch is off or not known, when this release is held, or when automatic updates are blocked for the source.
 * (A skipped release is not offered at all: ask `isSkippedRelease` first.)
 */
export function updateWaitsForPerson(view: ConnectorAutoUpdateView | null, auto: SourceAutoUpdateView | null, digest: string | undefined): { held: HeldUpdateView | null; waits: boolean } {
  const held = auto?.held && holdAppliesTo(auto.held, digest) ? auto.held : null;
  return { held, waits: view?.enabled !== true || held !== null || Boolean(auto?.blocked) };
}
