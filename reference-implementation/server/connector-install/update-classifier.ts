// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Decides whether a connector update may install without the owner. It compares the installed manifest
 * with the manifest of the update. The answer is conservative: any difference it cannot place in the
 * "safe" list below, and any manifest it cannot read, holds the update.
 *
 * An update is held when it changes sign-in, the permissions it requests (`runtime_requirements`), or
 * the stream set. A stream's removal or rename makes reads under an existing grant return 404, so those
 * updates are always held. A change to the declaration text (labels, descriptions, brand, reason
 * messages) or a field added to a stream keeps every grant's access and installs on its own.
 */
import { isDeepStrictEqual } from "node:util";

export type UpdateHoldReason =
  /** The update changes how the owner signs in. */
  | "sign_in"
  /** The update asks for different permissions (`runtime_requirements`). */
  | "permissions"
  /** The update adds a stream. */
  | "new_streams"
  /** The update removes or renames a stream. */
  | "removed_streams"
  /** The update changes something the classifier cannot place, or a manifest could not be read. */
  | "unknown";

export type UpdateVerdict =
  | { readonly action: "auto" }
  | {
      readonly action: "hold";
      readonly reason: UpdateHoldReason;
      /** Person-facing labels of the streams that were added or removed (`display.label`, else the stream name). */
      readonly kinds: readonly string[];
    };

/**
 * One reason per held update: the one the person will feel first. A removal stops data, so it comes first. Signing in
 * again beats different access: when accepting the update would also make the person sign in again, the line says that.
 */
export const HOLD_PRECEDENCE: readonly UpdateHoldReason[] = ["removed_streams", "sign_in", "permissions", "new_streams", "unknown"];

/** Keys inside `setup` that only word the sign-in form. A change to them alone is not a sign-in change. */
const SETUP_TEXT_KEYS = new Set(["label", "description", "submit_label", "placeholder", "help", "hint", "rationale"]);

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutText(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutText);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !SETUP_TEXT_KEYS.has(key))
      .map(([key, inner]) => [key, withoutText(inner)])
  );
}

function streamsOf(manifest: Json): Json[] | null {
  const streams = manifest.streams;
  if (!Array.isArray(streams) || !streams.every((stream) => isRecord(stream) && typeof stream.name === "string")) {
    return null;
  }
  return streams as Json[];
}

function labelOf(stream: Json): string {
  const display = stream.display;
  if (isRecord(display) && typeof display.label === "string" && display.label.trim()) return display.label.trim();
  return String(stream.name);
}

function propertyNames(stream: Json): string[] | null {
  const schema = stream.schema;
  if (!isRecord(schema)) return null;
  return isRecord(schema.properties) ? Object.keys(schema.properties) : [];
}

/** What a stream's existing readers and grants rely on: its identity fields and the fields it already served. */
function streamShapeChanged(before: Json, after: Json): boolean {
  for (const key of ["primary_key", "cursor_field", "consent_time_field", "required"]) {
    if (!isDeepStrictEqual(before[key], after[key])) return true;
  }
  const was = propertyNames(before);
  const now = propertyNames(after);
  if (was === null || now === null) return true;
  const kept = new Set(now);
  return was.some((name) => !kept.has(name));
}

export function classifyUpdate(before: unknown, after: unknown): UpdateVerdict {
  if (!isRecord(before) || !isRecord(after)) return { action: "hold", kinds: [], reason: "unknown" };
  const oldStreams = streamsOf(before);
  const newStreams = streamsOf(after);
  if (!oldStreams || !newStreams) return { action: "hold", kinds: [], reason: "unknown" };
  const reasons = new Set<UpdateHoldReason>();
  const oldByName = new Map(oldStreams.map((stream) => [String(stream.name), stream]));
  const newByName = new Map(newStreams.map((stream) => [String(stream.name), stream]));
  const removed = oldStreams.filter((stream) => !newByName.has(String(stream.name))).map(labelOf);
  const added = newStreams.filter((stream) => !oldByName.has(String(stream.name))).map(labelOf);
  if (removed.length) reasons.add("removed_streams");
  if (added.length) reasons.add("new_streams");
  if (before.connector_id !== after.connector_id || !isDeepStrictEqual(before.source, after.source)) {
    reasons.add("unknown");
  }
  if (
    !isDeepStrictEqual(withoutText(before.setup), withoutText(after.setup)) ||
    !isDeepStrictEqual(isRecord(before.capabilities) ? before.capabilities.auth : undefined,
      isRecord(after.capabilities) ? after.capabilities.auth : undefined)
  ) {
    reasons.add("sign_in");
  }
  if (!isDeepStrictEqual(before.runtime_requirements, after.runtime_requirements)) reasons.add("permissions");
  for (const [name, stream] of oldByName) {
    const next = newByName.get(name);
    if (next && streamShapeChanged(stream, next)) reasons.add("unknown");
  }
  const reason = HOLD_PRECEDENCE.find((candidate) => reasons.has(candidate));
  if (!reason) return { action: "auto" };
  return { action: "hold", kinds: reason === "removed_streams" ? removed : reason === "new_streams" ? added : [], reason };
}
