// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Keeps what a person typed during a run out of everything the run keeps (Core section 10, "Credential handling").
 *
 * A connector gets the answer to its question and may repeat it in its own words: a progress line, a reason to skip, a
 * second question, an error. That text goes to the timeline, to known gaps, to progress and to the debug trace. So
 * the values are taken out once, where a line from the connector arrives, and not at each place that keeps text.
 *
 * Everything a message says is text, except what is named here: records, state and blobs are data, and names, keys,
 * positions and codes are what the run is accounted by. A changed value there would be wrong data, not a safer message.
 */

import { redactKnownSecrets } from "./stderr-redact.ts";

const DATA_MESSAGE_TYPES = new Set(["RECORD", "STATE", "BLOB"]);
/** The members of a message that stay as they are sent, whole. */
const DATA_MEMBERS = new Set([
  // What the message is, and the closed lists of words the protocol defines.
  "boundary_claim",
  "kind",
  "owner_action",
  "progress_posture",
  "recovery_hint",
  "response_contract",
  "sensitivity",
  "status",
  "type",
  // What it is about.
  "assistance_request_id",
  "gap_id",
  "lease_id",
  "parent_stream",
  "request_id",
  "state_stream",
  "stream",
  "streams",
  // Records and positions at the source.
  "continuation",
  "detail_locator",
  "empty_keys",
  "gap_keys",
  "hydrated_keys",
  "list_cursor",
  "optional_skip_keys",
  "record_key",
  "required_keys",
  "resource_ids",
  "resources",
  "time_range",
  "unchanged_keys",
]);
const ERROR_CODES = new Set(["action", "class", "code", "recovery_hint"]);
const MEASURE_CODES = new Set(["object", "previous_state", "reason", "retry_tokens_remaining", "state", "trigger"]);
const SCHEMA_KEYWORDS = new Set(["const", "enum", "format", "required", "type"]);
/** The names inside a member that the runtime reads as code, at any depth of that member. The rest of it is text. */
const CODES_IN: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["attachment_hydration_failure_outcome", MEASURE_CODES],
  ["attachment_recovery_outcome", MEASURE_CODES],
  ["attachments", new Set(["id", "kind", "ref", "surface_id"])],
  ["collection_rate", MEASURE_CODES],
  ["error", ERROR_CODES],
  ["input_schema", SCHEMA_KEYWORDS],
  ["last_error", ERROR_CODES],
  ["provider_budget", MEASURE_CODES],
  ["schema", SCHEMA_KEYWORDS],
]);
const NO_CODES: ReadonlySet<string> = new Set();
/** A `reason` is a code, or free text from a connector that sends no code. */
const REASON_CODE_RE = /^[a-z][a-z0-9_]*$/;

function redactText(value: unknown, secrets: readonly string[], codes: ReadonlySet<string>): unknown {
  if (typeof value === "string") {
    return redactKnownSecrets(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactText(item, secrets, codes));
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        // A question may have a field called `type`: a schema keyword never holds an object.
        codes.has(key) && !isPlainObject(item) ? item : redactText(item, secrets, codes),
      ])
    );
  }
  return value;
}

/**
 * The same question without the prefilled values that hold a typed one: with the mark in its place, the mark could be
 * sent as the answer. The names in `properties` are fields, so one called `default` is not a prefilled value.
 */
function withoutTypedDefaults(schema: unknown, secrets: readonly string[], namesFields = false): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => withoutTypedDefaults(item, secrets));
  }
  if (!isPlainObject(schema)) {
    return schema;
  }
  const holdsTyped = (value: unknown) =>
    JSON.stringify(redactText(value, secrets, NO_CODES)) !== JSON.stringify(value);
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key, item]) => namesFields || key !== "default" || !holdsTyped(item))
      .map(([key, item]) => [key, withoutTypedDefaults(item, secrets, !namesFields && key === "properties")])
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Takes the typed values out of the text of one connector message, in place. */
export function redactTypedValuesInMessage(message: Record<string, unknown>, secrets: readonly string[]): void {
  if (secrets.length === 0 || DATA_MESSAGE_TYPES.has(String(message.type))) {
    return;
  }
  for (const [member, value] of Object.entries(message)) {
    if (DATA_MEMBERS.has(member) || (member === "reason" && REASON_CODE_RE.test(String(value)))) {
      continue;
    }
    const codes = CODES_IN.get(member) ?? NO_CODES;
    message[member] = redactText(codes === SCHEMA_KEYWORDS ? withoutTypedDefaults(value, secrets) : value, secrets, codes);
  }
}

/** Takes the held secrets out of one raw protocol line, where a value may be written with JSON escapes. */
export function redactHeldSecretsInLine(line: string, secrets: readonly string[]): string {
  return redactKnownSecrets(line, [...secrets, ...secrets.map((secret) => JSON.stringify(secret).slice(1, -1))]);
}

/** The values a schema fixes for one field: `const` and `enum`, also as the choices of `oneOf` or `anyOf`. */
function offeredValues(property: unknown): unknown[] {
  if (!isPlainObject(property)) {
    return [];
  }
  const { anyOf, const: only, enum: listed, oneOf } = property;
  return [only, listed, [oneOf, anyOf].flat().flatMap(offeredValues)].flat();
}

/**
 * The values of an answer that are the person's own. A choice that the question offered is not: the connector wrote
 * it, and it is often an ordinary word.
 */
export function typedAnswerValues(answer: unknown, schema: unknown): string[] {
  if (!isPlainObject(answer)) {
    return [];
  }
  const properties = isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties : {};
  return Object.entries(answer).flatMap(([name, value]) => {
    if (offeredValues(properties[name]).includes(value) || (typeof value !== "string" && typeof value !== "number")) {
      return [];
    }
    const text = String(value);
    return [text, text.trim()];
  });
}
