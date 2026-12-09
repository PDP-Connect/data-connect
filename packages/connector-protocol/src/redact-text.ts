// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Free-text redaction with no Node dependency, so a browser (the console's
// "Copy details for support") and the server (transport error text) share ONE
// set of rules.

import { stripForbiddenControlChars } from "./safe-text-preview.ts";

// ─── Redaction of third-party transport text ────────────────────────────────
//
// A cause link is an arbitrary string authored by a transport we do not control
// (undici, Node's TLS/DNS layers, a browser fetch shim). Those layers routinely
// embed the request URL in the message — and a URL can carry userinfo, an
// `access_token` query parameter, or a signed-URL signature. Bounding the length
// does not make that safe: truncation is not redaction, and slicing mid-token
// can leave a usable credential prefix behind.
//
// So the invariant "no URL or header reaches terminal text" is ENFORCED here
// rather than asserted in a doc comment. Redaction runs BEFORE truncation, so a
// secret can never survive as a partial fragment of a cut string.
//
// The rules are deliberately blunt and over-broad: for a transport diagnostic,
// losing a URL costs nothing (the caller attaches its own redacted endpoint,
// and the fault CLASS lives in the code) while leaking one costs a credential.
// What must survive is the transport vocabulary the operator and the connector's
// `retryablePattern` both read — `ECONNRESET`, `ENOTFOUND`,
// `UND_ERR_HEADERS_TIMEOUT` — and none of these rules touch a bare token like
// that.

/** `scheme://…` up to the first whitespace, quote, or closing bracket. Covers
 *  userinfo, query strings, and signed-URL signatures in one bite. */
// biome-ignore lint/style/useUnicodeRegex: Preserve ASCII word boundaries to avoid missing secrets.
const ABSOLUTE_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>)\]}]+/gi;
/** `Authorization: <scheme> <token>` — the scheme AND its token, since a rule
 *  that stopped at the first space would redact the word "Bearer" and leave the
 *  credential itself in the clear. Also bare `Bearer <token>` with no header. */
// biome-ignore lint/style/useUnicodeRegex: Preserve ASCII word boundaries to avoid missing secrets.
const AUTH_HEADER = /\bauthorization\s*[:=]\s*(?:[a-z]+\s+)?[^\s,;)\]}]+/gi;
// biome-ignore lint/style/useUnicodeRegex: Preserve ASCII word boundaries to avoid missing secrets.
const AUTH_SCHEME = /\b(?:bearer|basic|digest)\s+[^\s,;)\]}]+/gi;
/** `key=value` / `key: value` for secret-bearing key names, quoted or not. */
const SECRET_KEY_VALUE =
  // biome-ignore lint/style/useUnicodeRegex: Preserve ASCII word boundaries to avoid missing secrets.
  /\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|token|password|passwd|pwd|secret|cookie|set-cookie|session|auth|response|nonce|cnonce|signature)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&)]+)/gi;
// biome-ignore lint/style/useUnicodeRegex: Preserve ASCII word boundaries to avoid missing secrets.
const EMAIL_ADDRESS = /\b[^\s@,;:<>()[\]]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;
/** Any run of whitespace (incl. the \t\n\r that control-stripping keeps) → one
 *  space, so a multi-line transport dump stays one legible DB row. */
const WHITESPACE_RUN = /\s+/gu;

/**
 * Redact credential-bearing and identifying text out of one third-party cause
 * link. Applied to every link before it is bounded or joined.
 *
 * Order is load-bearing: URL first (so a token inside a URL is removed with the
 * whole URL rather than half-matched by a later rule), then explicit auth
 * headers/schemes, then loose `key=value` secrets, then emails. Control
 * characters go through the shared `stripForbiddenControlChars` primitive — this
 * module does not author a second control-char policy.
 */
export function redactFreeText(text: string): string {
  return stripForbiddenControlChars(text)
    .replace(ABSOLUTE_URL, "[redacted-url]")
    .replace(AUTH_HEADER, "[redacted-authorization]")
    .replace(AUTH_SCHEME, "[redacted-authorization]")
    .replace(SECRET_KEY_VALUE, "[redacted-secret]")
    .replace(EMAIL_ADDRESS, "[redacted-email]")
    .replace(WHITESPACE_RUN, " ")
    .trim();
}
