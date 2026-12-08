// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const MARKUP_OPENER = /^<(?:!--|!\[CDATA\[|!doctype\b|\?xml\b|\/?[a-z][\w:-]*(?:\s|\/?>))/i;
const SCRIPT_OPENER = /^(?:\/\*|(?:[!(]\s*)?(?:async\s+)?function(?:\s+[$\w]+)?\s*\(|(?:const|let|var)\s+[$\w]+\s*=)/;
const COMPACT_CODE = /^(?:[\w$.]+=(?:[[{(]|[^=]+;$)|[\w$.]+\([^)]*\);$|\(.*=>.*\)|[.#]?[\w.-]+\{[\w-]+:)/;
const LEADING_LINE_COMMENTS = /^(?:\/\/[^\r\n]*(?:\r\n?|\n)\s*)+/;

/** Page source is technical data unless the schema declares formatted text for reading. */
export function isPageCode(value: unknown, schema?: unknown): boolean {
  if (typeof value !== "string") return false;
  if (schema && typeof schema === "object" && "contentMediaType" in schema &&
    schema.contentMediaType === "text/markdown") return false;

  const text = value.trim();
  // A line comment alone is ambiguous. The following text must supply the script evidence.
  const script = text.replace(LEADING_LINE_COMMENTS, "");
  return MARKUP_OPENER.test(text) || SCRIPT_OPENER.test(script) ||
    (!/\s/.test(script) && COMPACT_CODE.test(script));
}

/** Recognize a complete HTTP(S) address. Keep phrases and other URI schemes as text. */
export function recordWebUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^https?:\/\/[^/]/i.test(text) || /[\s<>\\]/.test(text)) return null;
  return URL.parse(text);
}
