// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// ECMAScript whitespace, shared with the desktop runner. Keep the set explicit:
// Rust's Unicode whitespace includes characters that JavaScript does not.
const WHITESPACE = "\\u0009-\\u000d\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff";
const ASSISTANCE_TEXT_MAX = 2000;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/gi;
const TRIM = new RegExp(`^[${WHITESPACE}]+|[${WHITESPACE}]+$`, "g");
const SECRET = new RegExp(
  `\\b(bearer|token|password|passwd|cookie|secret|otp)\\b[${WHITESPACE}]*[:=][${WHITESPACE}]*["']?[^"',${WHITESPACE}}]+`,
  "gi"
);
const OTP = /\b\d{6}\b/g;
const URL = new RegExp(`\\b(?:https?|wss?):\\/\\/[^${WHITESPACE}<>"')]+`, "gi");
const KEY = new RegExp(
  `\\b((?:qr[_-]?)?(?:secret|token|password|passwd|cookie|otp|bearer))\\b[${WHITESPACE}]*[:=][${WHITESPACE}]*["']?[^"',${WHITESPACE}}]+`,
  "gi"
);
const ENDPOINT = new RegExp(
  `\\b((?:cdp|playwright|webrtc|neko)[_-]?(?:url|uri|endpoint|token|secret))\\b[${WHITESPACE}]*[:=][${WHITESPACE}]*["']?[^"',${WHITESPACE}}]+`,
  "gi"
);

function boundText(value: string, maxLength: number): string {
  const points = Array.from(value);
  return points.length <= maxLength ? value : `${points.slice(0, maxLength - 1).join("")}…`;
}

export function sanitizeAssistanceTimelineString(value: unknown, maxLength = ASSISTANCE_TEXT_MAX): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.replace(EMAIL, "[REDACTED_EMAIL]").replace(TRIM, "");
  if (!trimmed) {
    return null;
  }
  const redacted = trimmed.replace(SECRET, "$1=[REDACTED]").replace(OTP, "[REDACTED_OTP]");
  return boundText(
    boundText(redacted, ASSISTANCE_TEXT_MAX)
      .replace(URL, "[REDACTED_URL]")
      .replace(KEY, "$1=[REDACTED]")
      .replace(ENDPOINT, "$1=[REDACTED]"),
    maxLength
  );
}

export function interactionDisplayMessage(value: unknown): string {
  return sanitizeAssistanceTimelineString(value) || "Owner assistance requested.";
}
