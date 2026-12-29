// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Decides whether a connector update may install without the owner. It compares the installed manifest with the
 * manifest of the update. An update within the same major version installs on its own unless it does one of these:
 *   - needs the person: another kind of sign-in (`capabilities.auth`, the setup modality, the kind of credential or
 *     which of its values is secret), or a required sign-in value the installed setup does not have;
 *   - asks for different access: `runtime_requirements`, wherever it stands, or a sign-in scope or address;
 *   - stops copying something: a stream removed or renamed, or a field gone;
 *   - names its records differently (`capabilities.record_identity`, or a stream's `primary_key`);
 *   - comes from another publisher or names another source;
 *   - says something in a top-level, stream or capability key this list does not know, or cannot be read.
 *
 * What an app already may read does not grow with any other change. An approval names its streams and fields one by
 * one (`*` is written out when it is given) and keeps its own time field, so a new stream or field and another
 * `consent_time_field` change no existing approval.
 *
 * `source_declaration` (what consent and grants are read from, carrying a copy of the streams and a digest of itself)
 * is judged by the same rules, not as one value: see `judgeDeclaration`.
 *
 * The caller passes the exact manifest of the candidate digest it is about to install. This file reads nothing but the
 * two manifests and imports nothing of this server, so a publisher can run it to learn what needs a major version.
 */
import { isDeepStrictEqual } from "node:util";

/**
 * The number of this rule. A held or failed update records it, and one recorded under another number is judged again.
 * Raise it whenever `classifyUpdate` can answer differently for the same two manifests, and after a repair of a fault
 * that refused good updates.
 */
export const UPDATE_RULE = 3;

export type UpdateHoldReason =
  /** The update removes a stream or a field. */
  | "removed_streams"
  /** The update needs the owner to sign in or set up something. */
  | "sign_in"
  /** The update asks for different access. */
  | "permissions"
  /** The update names its records differently. */
  | "renames_records"
  /** Another publisher or source identity. */
  | "different_publisher"
  /** The major version number goes up. */
  | "new_major_version"
  /** A manifest or a part of it that cannot be read or placed. */
  | "unknown";

/** Every reason, the one the person will feel first. A held update shows that one. */
export const HOLD_PRECEDENCE: readonly UpdateHoldReason[] = [
  "removed_streams",
  "sign_in",
  "permissions",
  "renames_records",
  "different_publisher",
  "new_major_version",
  "unknown",
];

export type UpdateVerdict =
  | { readonly action: "auto" }
  | {
      readonly action: "hold";
      readonly reason: UpdateHoldReason;
      /** Person-facing labels of the streams that were removed (`display.label`, else the stream name). */
      readonly kinds: readonly string[];
    };

/** Top-level keys that change neither what is copied from where nor what the person must do. */
const HARMLESS_TOP_LEVEL_KEYS = new Set([
  "version", // judged by its major number
  "manifest_uri",
  "display_name",
  "display",
  "brand",
  "reason_display_messages",
  "external_docs",
  // Read only by a mobile host that runs the connector in its own page view. This server does not read it.
  "mobile",
  "options_schema",
  "profiles",
  "protocol_capabilities",
  "protocol_version",
]);
const JUDGED_TOP_LEVEL_KEYS = new Set([
  "streams",
  "setup",
  "capabilities",
  "runtime_requirements",
  "source_declaration",
  "source",
  "connector_id",
  "connector_key",
]);
const KNOWN_STREAM_KEYS = new Set([
  "name",
  "display",
  "description",
  "schema",
  "primary_key",
  "cursor_field",
  "cursor_shape",
  "consent_time_field",
  "consent_time_content_may_exceed",
  "semantics",
  "required",
  "query",
  "views",
  "relationships",
  "parent_streams",
  "selection",
  "selected_by_default",
  "incremental",
  "state_stream",
  "coverage_policy",
  "coverage_strategy",
  "coverage_stores",
  "freshness_strategy",
  "compaction_class",
  "compaction_class_note",
  "compaction_fingerprint",
]);
const KNOWN_DECLARATION_KEYS = new Set([
  "declaration_version",
  "display",
  "protocol_version",
  "source",
  "publisher",
  "streams",
  "extensions",
]);
const KNOWN_CAPABILITY_KEYS = new Set([
  "auth",
  "browser_surface_kind",
  "declared_reason_tokens",
  "handles_moved_start_date",
  "host_blob_write",
  "human_interaction",
  "proven",
  "public_listing",
  "record_identity",
  "refresh_policy",
]);
const KNOWN_SETUP_KEYS = new Set(["modality", "credential_capture", "deployment_config", "manual_or_upload"]);

type Json = Record<string, unknown>;

interface Findings {
  readonly reasons: Set<UpdateHoldReason>;
  readonly removed: Set<string>;
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const record = (value: unknown): Json => (isRecord(value) ? value : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const keysOfBoth = (before: Json, after: Json): Set<string> => new Set([...Object.keys(before), ...Object.keys(after)]);

function without(value: unknown, ...keys: string[]): unknown {
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

/** What an entry is called; the rest of an entry is words and how it is shown. */
function nameOf(entry: unknown): unknown {
  return isRecord(entry) ? (entry.logical_key ?? entry.key ?? entry) : entry;
}

/** Whether `after` names something that `before` does not. */
function gains(before: unknown[], after: unknown[]): boolean {
  const had = before.map(nameOf);
  return after.map(nameOf).some((name) => !had.some((old) => isDeepStrictEqual(old, name)));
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

/** Streams and fields that are gone, records named by other fields, and stream keys that cannot be placed. */
function judgeStreams(before: Json[], after: Json[], found: Findings): void {
  const next = new Map(after.map((stream) => [String(stream.name), stream]));
  const previous = new Map(before.map((stream) => [String(stream.name), stream]));
  for (const [name, stream] of previous) {
    const now = next.get(name);
    if (!now) {
      found.reasons.add("removed_streams");
      found.removed.add(labelOf(stream));
      continue;
    }
    if (fieldIsGone(stream.schema, now.schema)) found.reasons.add("removed_streams");
    // Under another key the next sync would store the same records a second time.
    if (!isDeepStrictEqual(stream.primary_key, now.primary_key)) found.reasons.add("renames_records");
  }
  for (const [name, stream] of next) {
    const was = previous.get(name) ?? {};
    const unknownChange = [...keysOfBoth(was, stream)].some(
      (key) => !(KNOWN_STREAM_KEYS.has(key) || isDeepStrictEqual(was[key], stream[key]))
    );
    if (unknownChange) found.reasons.add("unknown");
  }
}

/** A field gone anywhere in a schema: among its own fields, or inside an object or the entries of a list. */
function fieldIsGone(before: unknown, after: unknown): boolean {
  if (isDeepStrictEqual(before, after)) return false;
  if (Array.isArray(before)) return before.some((entry, index) => fieldIsGone(entry, list(after)[index]));
  const was = record(before);
  const now = record(after);
  const fields = record(now.properties);
  return (
    Object.entries(record(was.properties)).some(
      ([name, field]) => !Object.hasOwn(fields, name) || fieldIsGone(field, fields[name])
    ) ||
    (was.items !== undefined && fieldIsGone(was.items, now.items))
  );
}

/** Every `runtime_requirements` inside a value, by where it stands. */
function requirementsIn(value: unknown, path = "", found: Json = {}): Json {
  if (!(isRecord(value) || Array.isArray(value))) return found;
  for (const [key, inner] of Object.entries(value)) {
    if (key === "runtime_requirements") found[`${path}/${key}`] = inner;
    else requirementsIn(inner, `${path}/${key}`, found);
  }
  return found;
}

function withoutRequirements(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutRequirements);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "runtime_requirements")
      .map(([key, inner]) => [key, withoutRequirements(inner)])
  );
}

/** Sign-in values a person or operator must supply: environment names, deployment settings and required tokens. */
function authNeeds(auth: Json): unknown[] {
  return [
    ...list(auth.required),
    ...list(auth.deployment_config).map((entry) => record(entry).logical_key ?? entry),
    ...list(auth.connection_config)
      .filter((entry) => record(entry).required !== false)
      .map((entry) => record(entry).bundle_field ?? entry),
  ];
}

const AUTH_ACCESS_KEYS = [
  "scopes",
  "resource_groups",
  "authorization_url",
  "authorization_params",
  "token_url",
  "userinfo_url",
  "revocation_url",
];
/** Judged by what they add (`authNeeds`), or words, or how a token already held is read. */
const AUTH_OTHER_KEYS = [
  "required",
  "deployment_config",
  "connection_config",
  "env_bundle_kind",
  "legacy_bundle_field_aliases",
  "provider_identity_label",
  "label",
  "description",
];

function judgeAuth(before: unknown, after: unknown, found: Findings): void {
  if (isDeepStrictEqual(before, after)) return;
  const was = record(before);
  const now = record(after);
  if (AUTH_ACCESS_KEYS.some((key) => !isDeepStrictEqual(was[key], now[key]))) found.reasons.add("permissions");
  const rest = (auth: Json) => without(auth, ...AUTH_ACCESS_KEYS, ...AUTH_OTHER_KEYS);
  if (!isDeepStrictEqual(rest(was), rest(now)) || gains(authNeeds(was), authNeeds(now))) found.reasons.add("sign_in");
}

/** No setup, and a setup that words a file import, ask for no sign-in. */
function signInModality(setup: Json): unknown {
  return setup.modality === "manual_or_upload" ? undefined : setup.modality;
}

/** The names of the values the setup form insists on. A capture marked optional as a whole insists on none. */
function requiredSetupValues(setup: Json): unknown[] {
  const capture = record(setup.credential_capture);
  if (capture.required === false) return [];
  return list(capture.fields)
    .filter((field) => record(field).required !== false)
    .map((field) => record(field).name);
}

/**
 * Whether the saved credential no longer answers the form: it is of another kind, one of its values changes between
 * secret and not, or a capture that could be left out as a whole may not be any more.
 */
function credentialChanged(before: unknown, after: unknown): boolean {
  if (!(isRecord(before) && isRecord(after))) return false;
  const kindOf = (capture: Json) => capture.kind ?? capture.credential_kind;
  const secrets = new Map(list(before.fields).map((field) => [record(field).name, record(field).secret === true]));
  return (
    kindOf(before) !== kindOf(after) ||
    (before.required === false && after.required !== false) ||
    list(after.fields).some((field) => {
      const was = secrets.get(record(field).name);
      return was !== undefined && was !== (record(field).secret === true);
    })
  );
}

function judgeSetup(before: unknown, after: unknown, found: Findings): void {
  if (isDeepStrictEqual(before, after)) return;
  const was = record(before);
  const now = record(after);
  const addsOptionalExtra = signInModality(was) === undefined && record(now.credential_capture).required === false;
  if (
    (signInModality(was) !== signInModality(now) && !addsOptionalExtra) ||
    credentialChanged(was.credential_capture, now.credential_capture) ||
    gains(requiredSetupValues(was), requiredSetupValues(now)) ||
    gains(list(was.deployment_config), list(now.deployment_config))
  ) {
    found.reasons.add("sign_in");
  }
  if ([...keysOfBoth(was, now)].some((key) => !(KNOWN_SETUP_KEYS.has(key) || isDeepStrictEqual(was[key], now[key])))) {
    found.reasons.add("unknown");
  }
}

/** Another source, or the same one under another connector name. The source's `display` is words. */
function judgeSource(before: unknown, after: unknown, found: Findings): void {
  if (!isDeepStrictEqual(without(before, "display"), without(after, "display"))) {
    found.reasons.add("different_publisher");
  }
}

/** What only the declaration says is judged by the rules of the manifest; a part it does not know holds. */
function judgeDeclaration(before: unknown, after: unknown, found: Findings): void {
  if (isDeepStrictEqual(before, after)) return;
  if (!(isRecord(before) && isRecord(after))) {
    found.reasons.add("unknown");
    return;
  }
  const oldStreams = streamsOf(before);
  const newStreams = streamsOf(after);
  if (oldStreams && newStreams) judgeStreams(oldStreams, newStreams, found);
  else found.reasons.add("unknown");
  judgeSource(before.source, after.source, found);
  if (!isDeepStrictEqual(before.publisher, after.publisher)) found.reasons.add("different_publisher");
  if (!isDeepStrictEqual(requirementsIn(before), requirementsIn(after))) found.reasons.add("permissions");
  if (!isDeepStrictEqual(withoutRequirements(before.extensions), withoutRequirements(after.extensions))) {
    found.reasons.add("unknown");
  }
  if ([...keysOfBoth(before, after)].some((key) => !(KNOWN_DECLARATION_KEYS.has(key) || isDeepStrictEqual(before[key], after[key])))) {
    found.reasons.add("unknown");
  }
}

function majorOf(version: unknown): number | null {
  const major = typeof version === "string" ? /^\s*v?(\d+)(?:[.+-]|$)/u.exec(version)?.[1] : undefined;
  return major === undefined ? null : Number(major);
}

function judgeVersion(before: unknown, after: unknown, found: Findings): void {
  if (before === after) return;
  const was = majorOf(before);
  const now = majorOf(after);
  if (was === null || now === null || now < was) found.reasons.add("unknown");
  else if (now > was) found.reasons.add("new_major_version");
}

function judgeManifest(before: Json, after: Json, found: Findings): void {
  judgeVersion(before.version, after.version, found);
  judgeSetup(before.setup, after.setup, found);
  judgeSource(before.source, after.source, found);
  if (before.connector_id !== after.connector_id || before.connector_key !== after.connector_key) {
    found.reasons.add("different_publisher");
  }
  const was = record(before.capabilities);
  const now = record(after.capabilities);
  if ([...keysOfBoth(was, now)].some((key) => !(KNOWN_CAPABILITY_KEYS.has(key) || isDeepStrictEqual(was[key], now[key])))) {
    found.reasons.add("unknown");
  }
  judgeAuth(was.auth, now.auth, found);
  if (!isDeepStrictEqual(record(before.capabilities).record_identity, record(after.capabilities).record_identity)) {
    found.reasons.add("renames_records");
  }
  if (
    !(
      isDeepStrictEqual(before.runtime_requirements, after.runtime_requirements) &&
      isDeepStrictEqual(requirementsIn(before.capabilities), requirementsIn(after.capabilities))
    )
  ) {
    found.reasons.add("permissions");
  }
  const capabilities = [before.capabilities, after.capabilities];
  if (!isDeepStrictEqual(...(capabilities as [unknown, unknown])) && capabilities.some((value) => value !== undefined && !isRecord(value))) {
    found.reasons.add("unknown");
  }
  judgeDeclaration(before.source_declaration, after.source_declaration, found);
  for (const key of keysOfBoth(before, after)) {
    if (HARMLESS_TOP_LEVEL_KEYS.has(key) || JUDGED_TOP_LEVEL_KEYS.has(key)) continue;
    if (!isDeepStrictEqual(before[key], after[key])) found.reasons.add("unknown");
  }
}

function judge(before: unknown, after: unknown): Findings {
  const found: Findings = { reasons: new Set(), removed: new Set() };
  const oldStreams = isRecord(before) ? streamsOf(before) : null;
  const newStreams = isRecord(after) ? streamsOf(after) : null;
  if (!(oldStreams && newStreams)) {
    found.reasons.add("unknown");
    return found;
  }
  judgeStreams(oldStreams, newStreams, found);
  judgeManifest(before as Json, after as Json, found);
  return found;
}

const inOrder = ({ reasons }: Findings): UpdateHoldReason[] => HOLD_PRECEDENCE.filter((reason) => reasons.has(reason));

/** Every reason this update waits for; none means it installs on its own. */
export function updateHoldReasons(before: unknown, after: unknown): UpdateHoldReason[] {
  return inOrder(judge(before, after));
}

export function classifyUpdate(before: unknown, after: unknown): UpdateVerdict {
  const found = judge(before, after);
  const [first] = inOrder(found);
  if (!first) return { action: "auto" };
  return { action: "hold", kinds: first === "removed_streams" ? [...found.removed] : [], reason: first };
}
