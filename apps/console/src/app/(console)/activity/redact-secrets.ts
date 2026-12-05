// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Hides secret-valued fields from event data before it is shown as raw JSON.
 *
 * It walks any JSON value (objects and arrays, at any depth). A key counts as
 * secret when it matches the list below ignoring case, dashes and underscores,
 * so `access_token`, `Access-Token` and `accessToken` are all hidden. A bare
 * `code` is not on the list: it is too common a field name to hide.
 *
 * A text value is scanned for the same keys written as `key=value`,
 * `key: value` or `"key": "value"`, so a secret pasted into a message is hidden.
 */

const SECRET_KEY_NAMES = [
  "interaction_response",
  "access_token",
  "refresh_token",
  "id_token",
  "device_code",
  "user_code",
  "client_secret",
  "password",
  "authorization",
];

const SECRET_KEYS = new Set(SECRET_KEY_NAMES.map(normalizeKey));

const SECRET_IN_TEXT = new RegExp(
  `(${SECRET_KEY_NAMES.map((name) => name.replace(/_/g, "[-_]?")).join("|")})(["']?\\s*[:=]\\s*["']?)(?:(?:Bearer|Basic)\\s+)?[^\\s"',;&}]+`,
  "gi",
);

const REDACTED = "<redacted>";

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(SECRET_IN_TEXT, `$1$2${REDACTED}`);
  }
  if (Array.isArray(value)) {
    return value.map(redactSecrets);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEYS.has(normalizeKey(k)) ? REDACTED : redactSecrets(v);
    }
    return out;
  }
  return value;
}
