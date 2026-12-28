// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Decides whether a connector update may install without the owner. It compares the installed manifest
 * with the manifest of the update, and it works from an allow-list: a manifest is installed on its own only
 * when every difference between the two is one of the few listed below. Any other difference, a key this
 * list does not know, and any manifest it cannot read, holds the update.
 *
 * `source_declaration` (what consent and grants are read from, carrying a copy of the streams and a digest of itself)
 * is compared by the same rules, not as one value: see `declarationChanged`.
 *
 * Allowed to differ (none of them changes what a grant can read or what the source asks of the person):
 *   - top level: `version`, `manifest_uri`, `display_name`, `brand`, `reason_display_messages`;
 *   - per stream: `display` and `description` (words), and properties ADDED to `schema.properties` (an
 *     existing property must stay the same).
 * Held with a reason the person can read: a changed `setup` or `capabilities.auth` (sign_in), a changed
 * `runtime_requirements` (permissions), an added stream (new_streams), a removed or renamed stream
 * (removed_streams; reads under an existing grant return 404). Everything else is `unknown`.
 *
 * The caller passes the exact manifest of the candidate digest it is about to install.
 */
import { isDeepStrictEqual } from "node:util";
import { publicListingTierError } from "../public-listing-tier.ts";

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

const FREE_TOP_LEVEL_KEYS = new Set(["version", "manifest_uri", "display_name", "brand", "reason_display_messages"]);
const FREE_STREAM_KEYS = new Set(["display", "description"]);

/** True when `after` keeps everything `before` declared in the schema; properties may be added. */
function schemaOnlyGrows(before: unknown, after: unknown): boolean {
  if (!isRecord(before) || !isRecord(after)) return isDeepStrictEqual(before, after);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (key === "properties") {
      const was = before.properties;
      const now = after.properties;
      if (!isRecord(was) || !isRecord(now)) {
        if (!isDeepStrictEqual(was, now)) return false;
        continue;
      }
      for (const [name, declared] of Object.entries(was)) {
        if (!isDeepStrictEqual(declared, now[name])) return false;
      }
    } else if (!isDeepStrictEqual(before[key], after[key])) {
      return false;
    }
  }
  return true;
}

/** Whether a stream present on both sides differs in anything but the allow-listed words and added properties. */
function streamChangedBeyondAllowList(before: Json, after: Json): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (FREE_STREAM_KEYS.has(key)) continue;
    if (key === "schema") {
      if (!schemaOnlyGrows(before.schema, after.schema)) return true;
    } else if (!isDeepStrictEqual(before[key], after[key])) {
      return true;
    }
  }
  return false;
}

function withoutAuthAndFreeCapabilities(capabilities: unknown): unknown {
  if (!isRecord(capabilities)) return capabilities;
  const rest = { ...capabilities };
  Reflect.deleteProperty(rest, "auth");
  // Whether the connector or the server starts the positions again after an earlier start date: no right, no setup.
  if (typeof rest.handles_moved_start_date === "boolean") Reflect.deleteProperty(rest, "handles_moved_start_date");
  const listing = rest.public_listing;
  // A known release tier changes discovery, not the rights or setup of an existing connection.
  // An invalid listing keeps the conservative hold path.
  if (isRecord(listing) && publicListingTierError(listing) === null) {
    const remainingListing = { ...listing };
    Reflect.deleteProperty(remainingListing, "tier");
    rest.public_listing = remainingListing;
  }
  return rest;
}

/**
 * Whether the declaration says something else now, by the rules of the manifest: each of its streams may differ only in
 * words and added properties, its own words and its version are free, and anything else in it must stay the same.
 */
function declarationChanged(before: unknown, after: unknown): boolean {
  if (!isRecord(before) || !isRecord(after)) return !isDeepStrictEqual(before, after);
  const oldStreams = streamsOf(before);
  const newStreams = streamsOf(after);
  if (!oldStreams || !newStreams || oldStreams.length !== newStreams.length) return true;
  const newByName = new Map(newStreams.map((stream) => [String(stream.name), stream]));
  if (oldStreams.some((stream) => {
    const next = newByName.get(String(stream.name));
    return !next || streamChangedBeyondAllowList(stream, next);
  })) {
    return true;
  }
  const rest = (declaration: Json) =>
    Object.fromEntries(Object.entries(declaration).filter(([key]) => !FREE_DECLARATION_KEYS.has(key)));
  return !isDeepStrictEqual(rest(before), rest(after));
}

/** The declaration's words, its version (a digest of all of it), and its streams, which are compared one by one. */
const FREE_DECLARATION_KEYS = new Set(["declaration_version", "display", "streams"]);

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
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (FREE_TOP_LEVEL_KEYS.has(key) || key === "streams") continue;
    if (key === "setup") {
      if (!isDeepStrictEqual(withoutText(before.setup), withoutText(after.setup))) reasons.add("sign_in");
    } else if (key === "runtime_requirements") {
      if (!isDeepStrictEqual(before.runtime_requirements, after.runtime_requirements)) reasons.add("permissions");
    } else if (key === "capabilities") {
      if (!isDeepStrictEqual(isRecord(before.capabilities) ? before.capabilities.auth : undefined,
        isRecord(after.capabilities) ? after.capabilities.auth : undefined)) {
        reasons.add("sign_in");
      }
      if (!isDeepStrictEqual(withoutAuthAndFreeCapabilities(before.capabilities), withoutAuthAndFreeCapabilities(after.capabilities))) {
        reasons.add("unknown");
      }
    } else if (key === "source_declaration") {
      if (declarationChanged(before.source_declaration, after.source_declaration)) reasons.add("unknown");
    } else if (!isDeepStrictEqual(before[key], after[key])) {
      reasons.add("unknown");
    }
  }
  for (const [name, stream] of oldByName) {
    const next = newByName.get(name);
    if (next && streamChangedBeyondAllowList(stream, next)) reasons.add("unknown");
  }
  const reason = HOLD_PRECEDENCE.find((candidate) => reasons.has(candidate));
  if (!reason) return { action: "auto" };
  return { action: "hold", kinds: reason === "removed_streams" ? removed : reason === "new_streams" ? added : [], reason };
}
