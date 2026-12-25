// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The words of a text, for the PostgreSQL word index.
 *
 * SQLite's FTS5 decides, for both databases: this module runs its `unicode61`
 * tokenizer (the one `lexical_search_index` uses on SQLite) on an in-memory
 * table and hands PostgreSQL the result as a tsvector. PostgreSQL's own parser
 * keeps an address, link or path as one word, and refuses a text whose tsvector
 * would pass 1 MB; a hand-written copy of the tokenizer would drift from it
 * (it follows its own Unicode tables). The same table checks a found row and
 * cuts its excerpt, so a match means the same on both databases.
 */

import { setImmediate as yieldImmediate } from "node:timers/promises";
import { isPostgresStorageBackend } from "./postgres-storage.ts";
import { fingerprintSearchFields } from "./search-field-fingerprint.ts";
import { SqliteDriver } from "./sqlite-driver.ts";

/** Part of the saved index fingerprint: change it when the words of an unchanged text change. */
export const POSTGRES_WORDS_SUFFIX = "|words:fts5-unicode61";

/**
 * The fingerprint `lexical_search_meta` stores: the declared fields and, on
 * PostgreSQL, how their text was split into words, because there the server
 * writes the words. SQLite's index splits the text itself, so nothing is added.
 */
export function lexicalIndexFingerprint(declaredFields: readonly string[]): string {
  const fields = fingerprintSearchFields(declaredFields);
  return isPostgresStorageBackend() ? `${fields}${POSTGRES_WORDS_SUFFIX}` : fields;
}

/** True when the saved index has the declared fields and only its words come from the splitter before this one. */
export function onlyWordsAreOld(savedFingerprint: string | null | undefined, newFingerprint: string): boolean {
  return typeof savedFingerprint === "string" && newFingerprint === `${savedFingerprint}${POSTGRES_WORDS_SUFFIX}`;
}

/**
 * Markers among the words of a document. No word contains "#".
 * `UNPLACED`: some word positions are missing, so PostgreSQL cannot decide a phrase here.
 * `CUT`: the text has more different words than fit; the last ones are missing.
 */
const UNPLACED = "#unplaced";
const CUT = "#cut";
/** The tsquery (as text) that finds the documents with missing words. */
export const CUT_DOCUMENT_QUERY = `'${CUT}'`;

// PostgreSQL's limits (textsearch-limitations): a word under 2 KB, a tsvector
// under 1 MB (words and positions together), positions to 16,383, 255 per word.
const MAX_WORD_BYTES = 2046;
const MAX_DOCUMENT_BYTES = 1_048_575;
const MAX_POSITION = 16_383;
const MAX_POSITIONS_PER_WORD = 255;

const MARK_START = "<mark>";
const MARK_END = "</mark>";
const EXCERPT_WORDS = 48;
/** FTS5's snippet() costs matches squared, so a long text gives it only the piece around its first match. */
const EXCERPT_WHOLE_TEXT_CHARS = 4000;
const EXCERPT_CHARS_BEFORE = 200;

const TURN_MS = 20;

interface Word {
  positions: number[];
  text: string;
}

interface Tokenizer {
  excerpt: (text: string, ftsQuery: string) => string | undefined;
  highlight: (text: string, ftsQuery: string) => string | undefined;
  words: (text: string) => { offset: number; term: string }[];
}

/** The part of the driver used here. */
interface TextDatabase {
  exec: (sql: string) => unknown;
  prepare: (sql: string) => {
    all: <T>(...params: unknown[]) => T[];
    get: <T>(...params: unknown[]) => T | undefined;
    run: (...params: unknown[]) => unknown;
  };
}

let tokenizer: Tokenizer | null = null;

function openTokenizer(): Tokenizer {
  const db = new SqliteDriver(":memory:", { timeout: 0 }) as unknown as TextDatabase;
  db.exec(`
    CREATE VIRTUAL TABLE texts USING fts5(text, tokenize='unicode61');
    CREATE VIRTUAL TABLE words USING fts5vocab(texts, 'instance');
  `);
  const begin = db.prepare("BEGIN");
  const rollback = db.prepare("ROLLBACK");
  const insert = db.prepare("INSERT INTO texts(rowid, text) VALUES (1, ?)");
  const selectWords = db.prepare("SELECT term, offset FROM words ORDER BY offset");
  const matched = (expression: string) => db.prepare(`SELECT ${expression} AS marked FROM texts WHERE texts MATCH ?`);
  const selectExcerpt = matched(`snippet(texts, 0, '${MARK_START}', '${MARK_END}', '…', ${EXCERPT_WORDS})`);
  const selectHighlight = matched(`highlight(texts, 0, '${MARK_START}', '${MARK_END}')`);
  // The table holds one text at a time; rolling back removes it without tokenizing it again.
  const withText = <T>(text: string, read: () => T): T => {
    begin.run();
    try {
      insert.run(text);
      return read();
    } finally {
      rollback.run();
    }
  };
  return {
    excerpt: (text, ftsQuery) => withText(text, () => selectExcerpt.get<{ marked: string }>(ftsQuery)?.marked),
    highlight: (text, ftsQuery) => withText(text, () => selectHighlight.get<{ marked: string }>(ftsQuery)?.marked),
    words: (text) => withText(text, () => selectWords.all<{ offset: number; term: string }>()),
  };
}

/** The words of a text in their order; `offset` counts words from 0. */
function tokenize(text: string): { offset: number; term: string }[] {
  tokenizer ??= openTokenizer();
  return tokenizer.words(text).map(({ offset, term }) => ({ offset, term: fitWord(term) }));
}

/** Cuts an over-long word the same way in a text and in a query; `searchExcerpt` then compares the whole word. */
function fitWord(word: string): string {
  const bytes = Buffer.from(word);
  if (bytes.length <= MAX_WORD_BYTES) {
    return word;
  }
  let end = MAX_WORD_BYTES;
  while (((bytes[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return bytes.toString("utf8", 0, end);
}

/** Words hold letters, digits and private-use characters only, so quoting needs no escapes. */
function quoted(word: string): string {
  return `'${word}'`;
}

function documentBytes(word: Word, positions: number): number {
  // Two bytes of alignment and two for the count, in the worst case.
  return Buffer.byteLength(word.text) + (positions > 0 ? 4 + 2 * positions : 0);
}

/**
 * The tsvector (as text) of one indexed value. Never larger than PostgreSQL
 * accepts: positions go first, then the last words, each with its marker.
 */
export function postgresSearchDocument(text: string): string {
  const words = new Map<string, Word>();
  let allPlaced = true;
  for (const { offset, term } of tokenize(text)) {
    let word = words.get(term);
    if (!word) {
      word = { positions: [], text: term };
      words.set(term, word);
    }
    if (offset < MAX_POSITION && word.positions.length < MAX_POSITIONS_PER_WORD) {
      word.positions.push(offset + 1);
    } else {
      allPlaced = false;
    }
  }
  const size = (withPositions: boolean) => {
    let bytes = 0;
    for (const word of words.values()) {
      bytes += documentBytes(word, withPositions ? word.positions.length : 0);
    }
    return bytes;
  };
  const room = MAX_DOCUMENT_BYTES - UNPLACED.length - CUT.length;
  const withPositions = size(true) <= room;
  const parts: string[] = [];
  if (!(allPlaced && withPositions)) {
    parts.push(quoted(UNPLACED));
  }
  let left = withPositions || size(false) <= room ? Number.POSITIVE_INFINITY : room;
  for (const word of words.values()) {
    left -= documentBytes(word, 0);
    if (left < 0) {
      parts.push(quoted(CUT));
      break;
    }
    const positions = withPositions && word.positions.length > 0 ? `:${word.positions.join(",")}` : "";
    parts.push(quoted(word.text) + positions);
  }
  return parts.join(" ");
}

/** Adds each entry's document. Long lists take a while, so other requests go in between. */
export async function withPostgresSearchDocuments<T extends { text: string }>(
  entries: readonly T[]
): Promise<(T & { document: string })[]> {
  const result: (T & { document: string })[] = [];
  let turnStarted = performance.now();
  for (const entry of entries) {
    result.push({ ...entry, document: postgresSearchDocument(entry.text) });
    if (performance.now() - turnStarted > TURN_MS) {
      // biome-ignore lint/performance/noAwaitInLoops: the pause is the point.
      await yieldImmediate();
      turnStarted = performance.now();
    }
  }
  return result;
}

export interface PostgresWordQuery {
  /** Finds the candidates. */
  document: string;
  /** Orders the matches. */
  rank: string;
}

/** FTS5 query for user text: parts between spaces are phrases, and all must match. */
export function ftsUserTextQuery(q: string, operator: " " | " OR " = " "): string {
  const terms = String(q || "")
    .split(/\s+/)
    .filter((term) => term.length > 0)
    .map((term) => `"${term.replaceAll('"', '""')}"`);
  return terms.length > 0 ? terms.join(operator) : '""';
}

/**
 * The same query as two tsquery texts, or null when it has no word at all.
 * `document` may also match an unplaced document whose words stand apart;
 * `searchExcerpt` decides those.
 */
export function postgresWordQuery(q: string): PostgresWordQuery | null {
  const phrases = q
    .split(/\s+/)
    .map((part) => tokenize(part).map(({ term }) => quoted(term)))
    .filter((phrase) => phrase.length > 0);
  if (phrases.length === 0) {
    return null;
  }
  const rank = phrases.map((phrase) => `(${phrase.join(" <-> ")})`).join(" & ");
  const anyOrder = phrases.flat().join(" & ");
  const hasPhrase = phrases.some((phrase) => phrase.length > 1);
  return { document: hasPhrase ? `(${rank}) | (${anyOrder} & ${quoted(UNPLACED)})` : rank, rank };
}

/**
 * The excerpt of `text` with its matches marked, or null when the text does not match `q`.
 */
export function searchExcerpt(text: string, q: string): string | null {
  tokenizer ??= openTokenizer();
  const query = ftsUserTextQuery(q);
  if (text.length <= EXCERPT_WHOLE_TEXT_CHARS) {
    return tokenizer.excerpt(text, query) ?? null;
  }
  const highlighted = tokenizer.highlight(text, query);
  if (highlighted === undefined) {
    return null;
  }
  const start = Math.max(0, highlighted.indexOf(MARK_START) - EXCERPT_CHARS_BEFORE);
  const piece = text.slice(start, start + EXCERPT_WHOLE_TEXT_CHARS);
  // The other parts of the query can stand outside the piece.
  return tokenizer.excerpt(piece, ftsUserTextQuery(q, " OR ")) ?? piece.slice(0, EXCERPT_CHARS_BEFORE * 2);
}
