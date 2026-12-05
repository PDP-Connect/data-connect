// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Hides secret-valued fields from event data before it is shown as raw JSON.
 *
 * It walks any JSON value (objects and arrays, at any depth). A key counts as
 * secret when it matches the list below ignoring case, dashes and underscores,
 * so `access_token`, `Access-Token` and `accessToken` are all hidden.
 */

const SECRET_KEYS = new Set(
  ["interaction_response", "access_token", "refresh_token", "device_code", "user_code"].map(normalizeKey),
);

const REDACTED = "<redacted>";

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

export function redactSecrets(value: unknown): unknown {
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
