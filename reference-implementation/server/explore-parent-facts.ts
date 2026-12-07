// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ExploreTimelineRecord, TimelineParentFacts } from "../operations/rs-explore-timeline/index.ts";
import { type PersonScope, postgresPersonConnectionFilter, sqlitePersonConnectionFilter } from "./person-scope.ts";

export function parentFactsJson(entries: readonly ExploreTimelineRecord[]): string {
  return JSON.stringify(entries.flatMap((entry, item) =>
    entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
      ? [{ item, connector: entry.connector_id, connection: entry.connector_instance_id, stream: entry.stream, data: entry.data }]
      : []));
}

export function parentFactsQuery(dialect: "sqlite" | "postgres", person: PersonScope, entriesJson: string, snapshotSeq: number) {
  const pg = dialect === "postgres";
  const personFilter = pg
    ? postgresPersonConnectionFilter(person, 3, "p.connector_instance_id")
    : sqlitePersonConnectionFilter(person, "p.connector_instance_id");
  const json = (obj: string, field: string) => pg ? `${obj}->'${field}'` : `json_extract(${obj}, '$.${field}')`;
  const scalar = (obj: string, field: string) => pg ? `${obj}->>'${field}'` : json(obj, field);
  const unpack = (expr: string, alias: string) => pg
    ? `jsonb_array_elements(${expr}) AS ${alias}(value)`
    : `json_each(${expr}) AS ${alias}`;
  const lookup = (doc: string, field: string) => pg
    ? `(${doc} ->> (${field}))`
    : `(SELECT value FROM json_each(${doc}) WHERE key = ${field} AND type IN ('text','integer','real'))`;
  const param = (i: number) => pg ? `$${i}::bigint` : "?";
  const targets = `SELECT DISTINCT ${scalar("req.value", "item")} AS item,
           ${scalar("req.value", "connection")} AS connection,
           ${scalar("req.value", "connector")} AS connector,
           ${scalar("rel.value", "stream")} AS parent_stream,
           CAST(${lookup(json("req.value", "data"), scalar("rel.value", "foreign_key"))} AS TEXT) AS parent_key,
           kind.value AS definition
      FROM ${unpack(pg ? "$1::jsonb" : "?", "req")}
      JOIN connectors AS connector ON connector.connector_id = ${scalar("req.value", "connector")}
      CROSS JOIN ${unpack(json("connector.manifest", "streams"), "child")}
      CROSS JOIN ${unpack(json("child.value", "relationships"), "rel")}
      CROSS JOIN ${unpack(json("connector.manifest", "streams"), "kind")}
     WHERE ${scalar("child.value", "name")} = ${scalar("req.value", "stream")}
       AND ${scalar("rel.value", "cardinality")} = 'has_one'
       AND ${scalar("kind.value", "name")} = ${scalar("rel.value", "stream")}`;
  const sql = `WITH targets AS (${targets}), boundary(max_id) AS (SELECT ${param(2)}),
    unique_targets AS (
      SELECT DISTINCT connector, connection, parent_stream, parent_key FROM targets WHERE parent_key <> ''
    ),
    child_edges AS (
      SELECT DISTINCT t.connection, t.parent_stream, t.parent_key,
             ${scalar("kind.value", "name")} AS stream, ${scalar("rel.value", "foreign_key")} AS foreign_key
        FROM unique_targets t JOIN connectors AS connector ON connector.connector_id = t.connector
        CROSS JOIN ${unpack(json("connector.manifest", "streams"), "kind")}
        CROSS JOIN ${unpack(json("kind.value", "relationships"), "rel")}
       WHERE ${scalar("rel.value", "cardinality")} = 'has_one'
         AND ${scalar("rel.value", "stream")} = t.parent_stream
    ),
    distinct_children AS (
      SELECT DISTINCT e.connection, e.parent_stream, e.parent_key, c.stream, c.record_key
        FROM child_edges e JOIN records c ON c.connector_instance_id = e.connection AND c.stream = e.stream
         AND CAST(${lookup("c.record_json", "e.foreign_key")} AS TEXT) = e.parent_key
         AND c.deleted = ${pg ? "FALSE" : "0"} AND c.id <= (SELECT max_id FROM boundary)
    ),
    counts AS (
      SELECT connection, parent_stream, parent_key, COUNT(*) AS child_count
        FROM distinct_children
       GROUP BY connection, parent_stream, parent_key
    )
    SELECT t.item, t.parent_key, t.parent_stream, t.definition, p.record_json AS parent_data, counts.child_count
      FROM targets t
      JOIN records p ON p.connector_instance_id = t.connection AND p.stream = t.parent_stream AND p.record_key = t.parent_key
       AND p.deleted = ${pg ? "FALSE" : "0"} AND p.id <= (SELECT max_id FROM boundary)
      JOIN counts ON counts.connection = t.connection
       AND counts.parent_stream = t.parent_stream AND counts.parent_key = t.parent_key
     WHERE t.parent_key <> '' AND (${personFilter.sql})`;
  const params = [entriesJson, snapshotSeq, "param" in personFilter ? personFilter.param : personFilter.binds[0]];
  return { sql, params };
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try { return object(JSON.parse(value)); } catch { return undefined; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function projectParentFacts(
  entries: readonly ExploreTimelineRecord[], rows: readonly unknown[]
): readonly ExploreTimelineRecord[] {
  const facts = new Map<number, TimelineParentFacts | null>();
  for (const value of rows) {
    const row = object(value);
    if (!row || typeof row.parent_key !== "string" || typeof row.parent_stream !== "string") continue;
    const item = Number(row.item), childCount = Number(row.child_count);
    if (!Number.isSafeInteger(item) || !Number.isSafeInteger(childCount) || childCount < 1) continue;
    if (facts.has(item)) {
      facts.set(item, null); // Multiple possible declared parents: do not guess which is the container.
      continue;
    }
    const fields = object(object(object(row.definition)?.schema)?.properties);
    const parent = object(row.parent_data);
    const titleField = Object.entries(fields ?? {}).find(([, field]) => object(field)?.x_pdpp_role === "primary-title")?.[0];
    const title = titleField && parent && Object.hasOwn(parent, titleField) ? parent[titleField] : undefined;
    facts.set(item, { record_key: row.parent_key, stream: row.parent_stream, child_count: childCount,
      ...(typeof title === "string" && title.trim() ? { title: title.slice(0, 512) } : {}) });
  }
  return entries.map((entry, i) => {
    const parentFacts = facts.get(i);
    return parentFacts ? { ...entry, parent_facts: parentFacts } : entry;
  });
}
