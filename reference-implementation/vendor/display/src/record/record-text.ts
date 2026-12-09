// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { mediaTypeEssence, recordTextMediaType } from "./formatted-text-signs.ts";

const DOCUMENT_OPENER = /^<(?:!doctype\s+html\b|\?xml\s+[^>]+\?>)/i;
const HTML_FRAGMENT = /^<(article|aside|body|div|footer|form|h[1-6]|head|header|html|main|nav|ol|p|pre|script|section|style|table|ul)(?:\s[^<>]*)?>[\s\S]*<\/\1\s*>$/i;
const FUNCTION_BODY = /^(?:[!(]\s*)?(?:async\s+)?function(?:\s+[$\w]+)?\s*\([^()]*\)\s*\{[\s\S]*\}\s*\)?\s*(?:\(\))?;?$/;
const STRUCTURED_DECLARATION = /^(?:const|let|var)\s+[$\w]+\s*=\s*(?:\{[\s\S]*\}|\[[\s\S]*\]);?$/;
const COMPACT_CODE = /^(?:[\w$.]+=(?:[[{(]|[^=]+;$)|[\w$.]+\([^)]*\);$|\(.*=>.*\)|[.#]?[\w.-]+\{[\w-]+:)/;
const LEADING_COMMENTS = /^(?:(?:\/\/[^\r\n]*(?:\r\n?|\n)|\/\*[\s\S]*?\*\/)\s*)+/;

/** Page source is technical data unless the schema declares the field as text for reading. */
export function isPageCode(value: unknown, schema?: unknown): boolean {
  if (typeof value !== "string") return false;
  const declared = mediaTypeEssence(recordTextMediaType(schema));
  if (declared === "text/markdown" || declared === "text/plain") return false;

  const text = value.trim();
  // A tag, comment, or assignment prefix can be part of a message. Require evidence from the whole value.
  const script = text.replace(LEADING_COMMENTS, "");
  return DOCUMENT_OPENER.test(text) || HTML_FRAGMENT.test(text) || FUNCTION_BODY.test(script) ||
    STRUCTURED_DECLARATION.test(script) || (!/\s/.test(script) && COMPACT_CODE.test(script));
}

/** Recognize a complete HTTP(S) address. Keep phrases and other URI schemes as text. */
export function recordWebUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^https?:\/\/[^/]/i.test(text) || /[\s<>\\]/.test(text)) return null;
  return URL.parse(text);
}
