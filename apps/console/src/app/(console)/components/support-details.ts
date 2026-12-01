// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The text "Copy details for support" puts on the clipboard after a page fails to load.
 * It holds only facts that are safe to paste into a support request: the page, the time,
 * the app version, the error's digest or name, and the message with anything secret removed.
 */

const REDACTED = "[removed]";

/** Removes credentials, query strings, tokens, keys and cookies from free text. */
export function redactForSupport(text: string): string {
  return (
    text
      // Addresses: drop user:password@ and anything after ? or #.
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@]+@)?([^\s?#"'<>]*)(?:[?#][^\s"'<>]*)?/gi, "$1$2")
      // Authorization-style headers and bearer tokens.
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
      // name=value or name: value for secret-looking names.
      .replace(
        /\b([\w-]*(?:token|secret|password|passwd|api[-_]?key|apikey|authorization|cookie|session|credential|signature|code)[\w-]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&"']+)/gi,
        `$1$2${REDACTED}`
      )
      // Long opaque strings that look like keys or JWTs.
      .replace(/\b[A-Za-z0-9_-]{24,}(?:\.[A-Za-z0-9_-]{8,}){0,2}\b/g, REDACTED)
  );
}

export type SupportDetailsInput = {
  error: Error & { digest?: string };
  /** Plain page name, e.g. "Settings". */
  page: string;
  now?: Date;
  version?: string | null;
};

export function buildSupportDetails({ error, page, now = new Date(), version }: SupportDetailsInput): string {
  const message = redactForSupport(error.message ?? "").slice(0, 300);
  return [
    `Page: ${page}`,
    `Time: ${now.toISOString()}`,
    version ? `Version: ${version}` : null,
    error.digest ? `Digest: ${error.digest}` : `Error: ${error.name || "Error"}`,
    message ? `Message: ${message}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}
