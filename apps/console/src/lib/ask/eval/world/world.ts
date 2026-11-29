// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The test world seen through the shapes the MCP tools return: the grant's
 * `schema` map, `search` hits and `read_record_field` windows, plus a record
 * lookup by handle. Pure functions over the fixtures; no network, no browser.
 */

import { parseStreamFieldMeanings } from "../../field-meaning.ts";
import type { Handle, PersonId } from "../turn-format.ts";
import { type ManifestStreamFixture, type RecordFixture, SOURCES_BY_PERSON, type SourceFixture } from "./sources.ts";

/** The fixed clock every conversation runs at. */
export const NOW = "2026-11-29T09:00:00Z";
export const PEOPLE: readonly PersonId[] = Object.keys(SOURCES_BY_PERSON);
export const SEARCH_PAGE_SIZE = 25;

export const handleOf = (connectionId: string, stream: string, recordId: string): Handle =>
  `${connectionId}/${stream}:${recordId}`;

export function parseHandle(handle: Handle): { connectionId: string; recordId: string; stream: string } | null {
  const slash = handle.indexOf("/");
  const colon = handle.indexOf(":", slash + 1);
  if (slash < 1 || colon < 0) {
    return null;
  }
  return {
    connectionId: handle.slice(0, slash),
    recordId: handle.slice(colon + 1),
    stream: handle.slice(slash + 1, colon),
  };
}

export const sourcesOf = (person: PersonId): readonly SourceFixture[] => SOURCES_BY_PERSON[person] ?? [];
export const connectionsOf = (person: PersonId): string[] => sourcesOf(person).map((s) => s.connectionId);

export interface LocatedRecord {
  readonly data: Readonly<Record<string, unknown>>;
  readonly handle: Handle;
  readonly manifestStream: ManifestStreamFixture;
  readonly person: PersonId;
  readonly record: RecordFixture;
  readonly source: SourceFixture;
}

function* allRecords(person: PersonId): Generator<LocatedRecord> {
  for (const source of sourcesOf(person)) {
    for (const manifestStream of source.manifest.streams) {
      for (const record of source.records[manifestStream.name] ?? []) {
        yield {
          data: record.data,
          handle: handleOf(source.connectionId, manifestStream.name, record.id),
          manifestStream,
          person,
          record,
          source,
        };
      }
    }
  }
}

const BY_HANDLE: ReadonlyMap<Handle, LocatedRecord> = new Map(
  PEOPLE.flatMap((person) => [...allRecords(person)].map((r) => [r.handle, r] as const))
);

/** The record behind a handle, for any person; undefined when no such record exists. */
export const lookupRecord = (handle: Handle): LocatedRecord | undefined => BY_HANDLE.get(handle);

// ── schema ────────────────────────────────────────────────────────────────────

/** What `schema` returns for a stream's grant: one entry per stream, fields with capability detail. */
export function schemaMap(person: PersonId) {
  const streams = sourcesOf(person).flatMap((source) =>
    source.manifest.streams.map((s) => ({
      connection_display_name: source.manifest.display_name,
      connection_id: source.connectionId,
      connector_key: source.manifest.connector_key,
      cursor_field: null,
      // Same shape the server builds: the role string is copied through, the full field schema rides along.
      field_capabilities: Object.fromEntries(
        Object.entries(s.schema.properties).map(([field, schema]) => [
          field,
          {
            granted: true,
            lexical_search: { declared: s.query.search.lexical_fields.includes(field), usable: true },
            ...(typeof schema.x_pdpp_role === "string" ? { role: schema.x_pdpp_role } : {}),
            schema,
          },
        ])
      ),
      granted: true,
      primary_key: s.primary_key,
      record_count: (source.records[s.name] ?? []).length,
      stream: s.name,
    }))
  );
  return { data: { streams }, provider_url: "https://dataconnect.example", request_id: null };
}

/** The meaning of every field of a stream, read only through the declaration parser. */
export function fieldMeanings(located: LocatedRecord) {
  return parseStreamFieldMeanings(located.manifestStream.schema);
}

// ── search ────────────────────────────────────────────────────────────────────

const stem = (t: string): string => {
  if (t.length > 4 && t.endsWith("ies")) {
    return `${t.slice(0, -3)}y`;
  }
  return t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t;
};
export const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(stem);

export interface SearchHit {
  readonly connection_id: string;
  readonly connector_key: string;
  readonly display_name: string;
  readonly id: Handle;
  readonly record_key: string;
  readonly snippet: string;
  readonly stream: string;
  readonly title: string;
  readonly url: string;
}

function titleOf(r: LocatedRecord): string {
  const { fields } = fieldMeanings(r);
  const field = Object.keys(fields).find((f) => fields[f]?.kind === "title");
  return field && typeof r.data[field] === "string" ? (r.data[field] as string) : r.record.id;
}

function toHit(r: LocatedRecord): SearchHit {
  const lexical = r.manifestStream.query.search.lexical_fields;
  const firstText = lexical.map((f) => r.data[f]).find((v): v is string => typeof v === "string") ?? "";
  return {
    connection_id: r.source.connectionId,
    connector_key: r.source.manifest.connector_key,
    display_name: r.source.manifest.display_name,
    id: r.handle,
    record_key: r.record.id,
    snippet: firstText.slice(0, 160),
    stream: r.manifestStream.name,
    title: titleOf(r),
    url: `https://dataconnect.example/records/${encodeURIComponent(r.handle)}`,
  };
}

/** Lexical search over the lexical fields: every query token must prefix-match a record token. Pages of 25. */
export function searchWorld(person: PersonId, q: string, opts: { cursor?: string; limit?: number } = {}) {
  const wanted = tokens(q);
  const hits = [...allRecords(person)].filter((r) => {
    const have = r.manifestStream.query.search.lexical_fields.flatMap((f) =>
      typeof r.data[f] === "string" ? tokens(r.data[f] as string) : []
    );
    return wanted.length > 0 && wanted.every((w) => have.some((h) => h.startsWith(w)));
  });
  const limit = opts.limit ?? SEARCH_PAGE_SIZE;
  const start = Number(opts.cursor ?? 0);
  const next = start + limit;
  return {
    next_cursor: next < hits.length ? String(next) : null,
    request_id: null,
    results: hits.slice(start, next).map(toHit),
  };
}

// ── read_record_field ─────────────────────────────────────────────────────────

/** A window of one field, the shape `read_record_field` returns. */
export function readRecordField(
  handle: Handle,
  fieldPath: string,
  opts: { limit_chars?: number; offset_chars?: number } = {}
) {
  const found = lookupRecord(handle);
  if (!found) {
    return null;
  }
  const value = found.data[fieldPath];
  const full = typeof value === "string" ? value : JSON.stringify(value ?? null);
  const start = opts.offset_chars ?? 0;
  const limit = opts.limit_chars ?? 2048;
  const end = Math.min(full.length, start + limit);
  return {
    field: {
      path: fieldPath,
      text_like: typeof value === "string",
      type: typeof value === "string" ? "string" : typeof value,
    },
    provider_url: "https://dataconnect.example",
    record: {
      connection_id: found.source.connectionId,
      id: handle,
      record_id: found.record.id,
      stream: found.manifestStream.name,
    },
    request_id: null,
    window: {
      complete: end >= full.length,
      end_chars: end,
      limit_chars: limit,
      start_chars: start,
      text: full.slice(start, end),
    },
  };
}
