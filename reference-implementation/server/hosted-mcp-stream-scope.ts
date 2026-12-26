// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-stream scope narrowing for the hosted MCP picker: which fields, and
 * over what dates.
 *
 * The picker used to grant every field of every checked stream, with no date
 * bound, and told the owner so: "Everything in each data type you check, with
 * no date limit." That sentence described an unbuilt feature as though it
 * were a property of the protocol. It is not. `spec-core.md:761` makes
 * `fields` a protocol-enforced allowlist and `spec-core.md:758-759` makes
 * `time_range` a protocol-enforced window; the resource server already
 * enforces both. The controls were missing, not the mechanism.
 *
 * This module owns the middle of that path: what a stream is *capable* of
 * offering, and how a submitted narrowing is validated back into a selection
 * the existing resolver accepts. Rendering lives in the consent-UI helpers;
 * resolution into a grant stays in `core-source-authorization.ts`, which
 * already handles both fields and time ranges correctly.
 *
 * **Capability is declared, never assumed.** Two manifest signals decide what
 * the picker may offer for a stream:
 *
 *   - `selection.fields` — whether field narrowing is supported at all.
 *     `resolveFields` rejects a field list on a stream without it.
 *   - `consent_time_field` — the field a time window is evaluated against.
 *     `spec-core.md:547` makes its absence the normative signal that a stream
 *     does not support time filtering, and `resolveTimeConstraint` fails on a
 *     `time_range` for such a stream.
 *
 * Offering a control the declaration does not support would produce a 400 at
 * issuance, after the owner had already made a choice. So the capability
 * check happens before anything is rendered, and a stream that cannot be
 * narrowed simply shows no control — silence is the correct rendering of an
 * inapplicable option.
 *
 * **Schema-required fields are the consent floor.** `spec-core.md:764` states
 * that required fields are always included regardless of the requested list,
 * because a record missing them is not a valid record of that stream. The UI
 * therefore renders them checked and disabled rather than hiding them: the
 * owner should see what they cannot exclude, not be quietly overruled after
 * unchecking it.
 */

/** The manifest facts the picker needs to decide what it may offer. */
export interface StreamScopeSource {
  readonly consent_time_content_may_exceed?: boolean | null;
  readonly consent_time_field?: string | null;
  readonly name: string;
  readonly schema?: {
    readonly properties?: Record<string, unknown> | null;
    readonly required?: readonly string[] | null;
  } | null;
  readonly selection?: { readonly fields?: boolean | null } | null;
}

/** What the picker may offer for one stream, resolved from its declaration. */
export interface StreamScopeCapability {
  /** Field names the owner may switch off. Empty when narrowing is unsupported. */
  readonly optionalFields: readonly string[];
  /** Field names always included; rendered checked and disabled. */
  readonly requiredFields: readonly string[];
  /** True when this stream declares `selection.fields`. */
  readonly supportsFieldNarrowing: boolean;
  /** The declaration says a record can hold data from outside its own date (a period or a summary). */
  readonly timeContentMayExceed: boolean;
  /** The date or date-time field a person may filter, or null when no date limit is allowed. */
  readonly timeField: string | null;
  /**
   * The declared format of the time field: `date` or `date-time`. Null when the stream has no time field, or when
   * its format is neither, in which case no date limit can be offered.
   */
  readonly timeFieldFormat: "date" | "date-time" | null;
  /** A record of this stream can come without a date; a date limit leaves it out. */
  readonly undatedPossible: boolean;
}

/** True when a record of this stream can come without a value in `field`: the schema leaves it out of `required` or allows null. */
export function canLackValue(schema: { properties?: Record<string, unknown> | null; required?: unknown } | null | undefined, field: string): boolean {
  const type = (schema?.properties?.[field] as { type?: unknown } | null | undefined)?.type;
  return !(Array.isArray(schema?.required) && schema.required.includes(field)) || type === "null" || (Array.isArray(type) && type.includes("null"));
}

/** One stream's submitted narrowing, already validated against its capability. */
export interface StreamScopeSelection {
  /** Resolved allowlist, or null to request every field (the default). */
  readonly fields: readonly string[] | null;
  /** Resolved window, or null for no temporal bound (the default). */
  readonly timeRange: { since?: string; until?: string } | null;
}

/** A rejected narrowing. The picker re-renders rather than minting a grant. */
export interface StreamScopeError {
  readonly message: string;
  readonly streamName: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Resolve what a stream's declaration permits the picker to offer.
 *
 * Required fields are reported even when narrowing is unsupported, so the
 * caller can always describe the resolved scope honestly; `optionalFields` is
 * what gates whether a control appears at all.
 */
export function resolveStreamScopeCapability(stream: StreamScopeSource): StreamScopeCapability {
  const properties = stream.schema?.properties;
  const allFields = properties && typeof properties === "object" ? Object.keys(properties).sort() : [];
  const declaredRequired = Array.isArray(stream.schema?.required) ? stream.schema.required : [];
  const required = allFields.filter((field) => declaredRequired.includes(field));
  const supportsFieldNarrowing = stream.selection?.fields === true && allFields.length > 0;
  const timeField = isNonEmptyString(stream.consent_time_field) ? stream.consent_time_field.trim() : null;
  const declaredFormat = timeField ? (properties?.[timeField] as { format?: unknown } | undefined)?.format : undefined;
  const timeFieldFormat = declaredFormat === "date" || declaredFormat === "date-time" ? declaredFormat : null;
  return Object.freeze({
    optionalFields: Object.freeze(supportsFieldNarrowing ? allFields.filter((f) => !required.includes(f)) : []),
    requiredFields: Object.freeze(required),
    supportsFieldNarrowing,
    timeContentMayExceed: timeFieldFormat !== null && stream.consent_time_content_may_exceed === true,
    timeField: timeFieldFormat ? timeField : null,
    timeFieldFormat,
    undatedPossible: timeFieldFormat !== null && timeField !== null && canLackValue(stream.schema, timeField),
  });
}

/**
 * Normalize a submitted date bound into the bound the grant carries, of the
 * type of the stream's `consent_time_field` (Core: a bound has the field's
 * type and the server never converts one into the other).
 *
 * The form offers a day. For a `date-time` field the grant carries an
 * instant; for a `date` field it carries the full-date itself. `since` is
 * inclusive and `until` is exclusive (Core, "Time constraint semantics":
 * `record[field] < until`), so an `until` of the same day becomes the
 * *following* day (an instant at its first moment, or that full-date) —
 * otherwise picking a single day as both bounds would authorize an empty
 * window, which is never what someone choosing a date range means.
 *
 * Returns null for a blank value and undefined for an unparseable one, so the
 * caller can tell "not set" from "wrong".
 */
export function normalizeScopeBound(
  value: unknown,
  bound: "since" | "until",
  format: "date" | "date-time" = "date-time"
): string | null | undefined {
  if (!isNonEmptyString(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (!ISO_DATE.test(trimmed)) {
    return undefined;
  }
  const parsed = Date.parse(`${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== trimmed) {
    return undefined;
  }
  const instant = bound === "until" ? parsed + 24 * 60 * 60 * 1000 : parsed;
  const iso = new Date(instant).toISOString();
  return format === "date" ? iso.slice(0, 10) : iso;
}

/**
 * Validate one stream's submitted narrowing against what its declaration
 * permits.
 *
 * Every branch here fails closed. The submitted values arrive from a form the
 * owner's browser rendered, so they are as client-controlled as anything else
 * on the request: a field name absent from the schema, or a date window on a
 * stream with no `consent_time_field`, is rejected rather than passed down to
 * be caught later. Catching it later would still be safe — the resolver
 * validates too — but it would surface as an opaque 400 after the owner
 * pressed Allow, instead of as a correction on the page they are looking at.
 *
 * An empty field selection is an error rather than an implicit "everything":
 * the owner unchecking every optional field on a stream they left checked is
 * a contradiction the page should resolve with them, not silently reinterpret.
 */
export function resolveStreamScopeSelection(
  stream: StreamScopeSource,
  submitted: { fields?: readonly string[] | null; since?: unknown; until?: unknown }
): { error: StreamScopeError } | { selection: StreamScopeSelection } {
  const capability = resolveStreamScopeCapability(stream);
  const streamName = stream.name;

  let fields: readonly string[] | null = null;
  const submittedFields = submitted.fields;
  if (Array.isArray(submittedFields)) {
    if (!capability.supportsFieldNarrowing) {
      return { error: { message: `${streamName} does not support choosing fields.`, streamName } };
    }
    const permitted = new Set([...capability.requiredFields, ...capability.optionalFields]);
    const chosen = submittedFields.filter(isNonEmptyString).map((field) => field.trim());
    const unknown = chosen.filter((field) => !permitted.has(field));
    if (unknown.length > 0) {
      return { error: { message: `${streamName} has no field named ${unknown[0]}.`, streamName } };
    }
    // The consent floor: required fields are always included, so a submission
    // that omits them is completed rather than rejected (spec-core.md:764).
    const resolved = [...new Set([...chosen, ...capability.requiredFields])].sort();
    if (resolved.length === 0) {
      return { error: { message: `Choose at least one field in ${streamName}, or uncheck it.`, streamName } };
    }
    // A null narrowing means the client detail builder emits the explicit full-field selector.
    const isEverything = resolved.length === permitted.size;
    fields = isEverything ? null : resolved;
  }

  const format = capability.timeFieldFormat ?? "date-time";
  const since = normalizeScopeBound(submitted.since, "since", format);
  const until = normalizeScopeBound(submitted.until, "until", format);
  if (since === undefined || until === undefined) {
    return { error: { message: `Enter dates for ${streamName} as YYYY-MM-DD.`, streamName } };
  }
  if ((since || until) && !(capability.timeField && capability.timeFieldFormat)) {
    return { error: { message: `${streamName} cannot be limited by date.`, streamName } };
  }
  if (since && until && Date.parse(since) > Date.parse(until)) {
    return { error: { message: `The start date for ${streamName} must come before the end date.`, streamName } };
  }

  return {
    selection: Object.freeze({
      fields,
      timeRange:
        since || until
          ? Object.freeze({ ...(since ? { since } : {}), ...(until ? { until } : {}) })
          : null,
    }),
  };
}

// ─── Form encoding ───────────────────────────────────────────────────────────
//
// Scope controls travel as their own named inputs rather than inside the
// stream checkbox's value. The checkbox value identifies WHICH stream; these
// carry HOW MUCH of it. Folding them together would mean the checkbox value
// changes whenever the owner edits a date, which breaks the tri-state parent
// logic that keys on it and makes the submitted identity of a stream depend
// on unrelated edits.
//
// Neither encoding is a security boundary — every value here is
// client-controlled either way, which is why `resolveStreamScopeSelection`
// validates all of it against the declaration.
//
// Inputs are keyed by the source's stable `(connectorId, connectionId)`
// identity, not by its position on the page. The POST iterates the submitted
// selections, whose order comes from the form body rather than from the GET's
// render order, so a positional index would not survive the round trip
// reliably — and a mismatched index would silently apply one source's
// narrowing to another. The naming otherwise follows the sibling per-source
// narrowing controls in the non-picker consent flow.

/** base64url so a name cannot collide with the `__` separator. */
export function encodeScopeStreamKey(name: string): string {
  return Buffer.from(name, "utf8").toString("base64url");
}

function decodeScopeStreamKey(encoded: string): string | null {
  // Node's base64url decoder is lenient: it drops characters outside the
  // alphabet and decodes whatever is left, so `!!!junk!!!` yields mojibake
  // rather than failing. Round-tripping is what makes the decode strict —
  // only a key this function could itself have produced is accepted, so a
  // malformed input is dropped instead of becoming a plausible stream name in
  // an error message the owner reads.
  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    if (!decoded || encodeScopeStreamKey(decoded) !== encoded) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

/** Input name for a stream's field checkboxes. */
export function scopeFieldsInputName(sourceKey: string, streamName: string): string {
  return `narrow_fields_${encodeScopeStreamKey(sourceKey)}__${encodeScopeStreamKey(streamName)}`;
}

/** Input name for a stream's start-date control. */
export function scopeSinceInputName(sourceKey: string, streamName: string): string {
  return `narrow_since_${encodeScopeStreamKey(sourceKey)}__${encodeScopeStreamKey(streamName)}`;
}

/** Input name for a stream's end-date control. */
export function scopeUntilInputName(sourceKey: string, streamName: string): string {
  return `narrow_until_${encodeScopeStreamKey(sourceKey)}__${encodeScopeStreamKey(streamName)}`;
}

/** One stream's raw submitted scope, before validation. */
export interface SubmittedStreamScope {
  fields?: string[] | null;
  since?: string;
  until?: string;
}

function normalizeSubmittedList(value: unknown): string[] {
  let fields: unknown[];
  if (Array.isArray(value)) {
    fields = value;
  } else if (typeof value === "string") {
    fields = [value];
  } else if (value && typeof value === "object") {
    // qs yields a numeric-keyed object rather than an array once repeated
    // params exceed its arrayLimit, which per-field checkboxes reach easily.
    fields = Object.values(value as Record<string, unknown>);
  } else {
    throw Object.assign(new Error("Stream fields must be a field name or list of field names"), {
      code: "invalid_request",
    });
  }
  if (!fields.every(isNonEmptyString)) {
    throw Object.assign(new Error("Stream fields must contain only nonempty field names"), {
      code: "invalid_request",
    });
  }
  return fields;
}

/**
 * Recover per-stream scope from a submitted form body, keyed by stream name.
 *
 * Only inputs belonging to `sourceKey` are read, so one source's controls can
 * never narrow another's — two connected accounts of the same connector have
 * the same stream names, and cross-applying their windows would silently
 * grant the wrong scope. Unparseable keys are skipped rather than guessed at;
 * a stream with no submitted controls simply has no entry, which
 * `resolveStreamScopeSelection` reads as "no narrowing requested".
 */
export function parseSubmittedStreamScopes(
  body: Record<string, unknown> | null | undefined,
  sourceKey: string
): Map<string, SubmittedStreamScope> {
  const scopes = new Map<string, SubmittedStreamScope>();
  if (!body || typeof body !== "object") {
    return scopes;
  }
  const encodedSource = encodeScopeStreamKey(sourceKey);
  const prefixes = [
    { key: "fields" as const, prefix: `narrow_fields_${encodedSource}__` },
    { key: "since" as const, prefix: `narrow_since_${encodedSource}__` },
    { key: "until" as const, prefix: `narrow_until_${encodedSource}__` },
  ];
  for (const [name, value] of Object.entries(body)) {
    for (const { key, prefix } of prefixes) {
      if (!name.startsWith(prefix)) {
        continue;
      }
      const streamName = decodeScopeStreamKey(name.slice(prefix.length));
      if (!streamName) {
        continue;
      }
      const existing = scopes.get(streamName) ?? {};
      if (key === "fields") {
        existing.fields = normalizeSubmittedList(value);
      } else {
        if (typeof value !== "string") {
          throw Object.assign(new Error("Stream date bounds must be strings"), { code: "invalid_request" });
        }
        if (value.trim()) {
          existing[key] = value.trim();
        }
      }
      scopes.set(streamName, existing);
    }
  }
  return scopes;
}

/**
 * Describe a resolved scope in the owner's terms.
 *
 * `spec-core.md:545` requires the temporal bound to be rendered in
 * human-readable form — "playlists created on or after January 1, 2026", not
 * "playlists in time_range". The time field is humanized the same way stream
 * names are, so `create_time` reads as "created".
 */
export function describeStreamScope(
  capability: StreamScopeCapability,
  selection: StreamScopeSelection,
  formatDate: (iso: string) => string
): string {
  const totalFields = capability.requiredFields.length + capability.optionalFields.length;
  const fieldPart = selection.fields ? `${selection.fields.length} of ${totalFields} fields` : "Everything";
  const range = selection.timeRange;
  if (!range) {
    return `${fieldPart} · all dates`;
  }
  const verb = describeTimeField(capability.timeField);
  if (range.since && range.until) {
    // `until` is exclusive; the owner picked the last day they wanted, so
    // report that day rather than the boundary instant stored in the grant.
    return `${fieldPart} · ${verb} ${formatDate(range.since)} to ${formatDate(exclusiveEndToLastDay(range.until))}`;
  }
  if (range.since) {
    return `${fieldPart} · ${verb} on or after ${formatDate(range.since)}`;
  }
  return `${fieldPart} · ${verb} before ${formatDate(range.until as string)}`;
}

/** Roll an exclusive end instant back to the last day it includes. */
export function exclusiveEndToLastDay(untilIso: string): string {
  const parsed = Date.parse(untilIso);
  if (!Number.isFinite(parsed)) {
    return untilIso;
  }
  return new Date(parsed - 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Turn a `consent_time_field` into the verb an owner reads, so temporal
 * consent renders as "messages sent on or after 1 March 2026" rather than
 * "messages in time_range" (`spec-core.md:545`).
 *
 * The stem list is derived from the actual fleet rather than guessed: across
 * the shipped manifests the common declarations are `created_at`,
 * `order_date`, `timestamp`, `created_utc`, `create_time`, `start_date`,
 * `observed_on`, `sent_at`, and a long tail of `*_at`/`*_date` variants. Both
 * affix positions occur (`date_received` as well as `received_at`), so both
 * are stripped.
 *
 * An unrecognized field falls back to "dated" rather than printing the raw
 * name: `rtime_last_played` is not something to show someone deciding whether
 * to share their data, and a slightly generic sentence beats a leaked
 * identifier.
 */
export function describeTimeField(field: string | null): string {
  if (!field) {
    return "dated";
  }
  // Reduce to the last meaningful word. Fleet fields carry affixes on both
  // sides (`date_received` and `received_at`) and arbitrary qualifiers in
  // front (`message_received_at`, `rtime_last_played`), so strip the temporal
  // affixes and then keep the final remaining segment.
  const segments = field
    .toLowerCase()
    .replace(/^(date|time)[_\s]+/, "")
    .replace(/[_\s]*(at|time|date|on|utc|ts)$/g, "")
    .split(/[_\s]+/)
    .filter((part) => part && !["first", "last", "rtime", "message", "source"].includes(part));
  const stem = segments[segments.length - 1] ?? "";
  switch (stem) {
    case "create":
    case "created":
      return "created";
    case "update":
    case "updated":
    case "modified":
      return "updated";
    case "send":
    case "sent":
      return "sent";
    case "receive":
    case "received":
    case "deliver":
    case "delivered":
      return "received";
    case "start":
    case "started":
      return "started";
    case "play":
    case "played":
      return "played";
    case "watch":
    case "watched":
      return "watched";
    case "add":
    case "added":
      return "added";
    case "star":
    case "starred":
      return "starred";
    case "take":
    case "taken":
      return "taken";
    case "order":
      return "ordered";
    case "request":
    case "requested":
      return "requested";
    case "export":
    case "exported":
      return "exported";
    case "observe":
    case "observed":
      return "recorded";
    case "occur":
    case "occurred":
    case "event":
    case "timestamp":
    case "activity":
      return "recorded";
    default:
      return "dated";
  }
}
