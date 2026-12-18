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

const NUMBER_ONLY_RE = /^[-+]?\d+(?:[.,]\d+)?%?$/;
const BOOLEAN_ONLY_RE = /^(?:true|false)$/i;
// A serialized list or object (for example `["pop","rock"]`) is data, not words a person would title a record with.
const STRUCTURED_VALUE_RE = /^[[{]/;

export function humanRecordTitle(value: string | undefined): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  if (!text || /^\(no .+\)$/.test(text) || /(?:^|[-_])(id|uuid|guid)$/i.test(text) || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text) || NUMBER_ONLY_RE.test(text) || BOOLEAN_ONLY_RE.test(text) || STRUCTURED_VALUE_RE.test(text)) {
    return undefined;
  }
  return text;
}

/** Shared title screening: the one place both the preview builder and the console decide what text can name a row. */
const TITLE_MAX_CHARS = 120;
const UNBROKEN_TOKEN_MIN_CHARS = 32;
const OPAQUE_TOKEN_MIN_CHARS = 16;
const HEX_MIN_CHARS = 8;
const BASE64_WORD_MIN_CHARS = 12;
const BASE64_CASE_CHANGES = 3;
const TITLE_EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const TITLE_URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+$/i;
const EMBEDDED_EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const EMBEDDED_URL_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|(?<![\p{L}\p{N}])www\.)\S+/iu;
const OPAQUE_ID_RE = /^[A-Za-z0-9+/_=-]+$/;
const ID_MARK_RE = /[0-9+/=_]/;
const HEX_RE = /^[0-9a-f]+$/i;
const LETTERS_ONLY_RE = /^\p{L}+$/u;
const CASE_CHANGE_RE = /\p{Ll}\p{Lu}/gu;
const CODE_LIKE_RE = /[{}]|;\s*$|=>|<\/?[a-z][^>]*>|<!|\w\(\)|^\s*(?:const|let|var)\s+[\w$]+\s*=|^\s*function\s*[\w$]*\s*\(|^\s*def\s+\w+\s*\(|^\s*import\s+.+\s+from\s+["']/i;
const PLAIN_WORD_RE = /^\p{L}[\p{L}'\u2019-]*$/u;

function looksBase64(text: string): boolean {
  return text.length >= BASE64_WORD_MIN_CHARS && LETTERS_ONLY_RE.test(text) && (text.match(CASE_CHANGE_RE)?.length ?? 0) >= BASE64_CASE_CHANGES;
}

function looksOpaque(text: string): boolean {
  return (text.length >= OPAQUE_TOKEN_MIN_CHARS && OPAQUE_ID_RE.test(text) && ID_MARK_RE.test(text)) ||
    (text.length >= HEX_MIN_CHARS && HEX_RE.test(text) && (/\d/.test(text) || text.length >= OPAQUE_TOKEN_MIN_CHARS)) ||
    looksBase64(text);
}

/**
 * Text a person reads as a name. A declared title is the author's word, so it is screened only for
 * shapes no one would call a name (placeholders, ids, a whole address or link, hashes); it is shown as
 * text, so markup in it is harmless. Text the record only happens to carry (`strict`) must also be
 * words: no code, no address or link anywhere in it (it is refused whole, never trimmed to a
 * fragment), and a lone token has to be one plain word.
 */
export function humanTitleText(value: string | undefined, strict = false, limit = TITLE_MAX_CHARS): string | undefined {
  const text = humanRecordTitle(value);
  if (!text || TITLE_EMAIL_RE.test(text) || TITLE_URL_RE.test(text)) return undefined;
  if (strict && (CODE_LIKE_RE.test(text) || EMBEDDED_EMAIL_RE.test(text) || EMBEDDED_URL_RE.test(text))) return undefined;
  if (!/\s/.test(text)) {
    if (text.length >= UNBROKEN_TOKEN_MIN_CHARS || looksOpaque(text) || (strict && !PLAIN_WORD_RE.test(text))) return undefined;
  }
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}\u2026` : text;
}
