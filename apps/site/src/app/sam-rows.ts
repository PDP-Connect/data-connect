// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Sam's records as the app draws them. Each row is made by the console's own code: the explorer's
// presentTimelineRecords (names, kinds, amounts from the source's manifest) and exploreRecordRow (the
// visible title, source and time). Runs at build time only; it reads e2e/scenes/scenes/site-person.ts.

import { readFileSync } from "node:fs";
import path from "node:path";
import { manifestConnectorKey, presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { SAM_SOURCES } from "../../../../e2e/scenes/scenes/site-person.ts";
import { exploreRecordRow, exploreRecordSecond } from "../../../console/src/app/(console)/explore/explore-presentation.ts";
import { recordTimeValue } from "../../../console/src/app/(console)/explore/record-calendar-day.ts";

export interface SamRow {
  readonly key: string;
  /** The app's connector id, for the mark. */
  readonly connectorId: string;
  readonly source: string;
  /** The title the app gives the record. */
  readonly name: string;
  /** The app's second line (the record's own words, else its kind). */
  readonly second: string;
  /** The amount as the app writes it, or empty when the record has no amount. */
  readonly amount: string;
  /** The date the app shows, or empty when the record has no time of its own. */
  readonly date: string;
  /** The record's own time, ISO, for sorting, or empty when it has none. */
  readonly day: string;
}

/** The services in the practice account the app's pictures show, for the page to say which of them are in development. */
export const SAM_SERVICES: readonly { readonly id: string; readonly name: string }[] = SAM_SOURCES.map((source) => ({ id: source.connector, name: source.displayName }));

type Data = Record<string, unknown>;
export type Manifest = { connector_id: string; connector_key?: string; streams?: { name: string; schema?: { properties?: Record<string, unknown> } }[] };

export const dollars = (cents: number): string =>
  `$${(Math.abs(cents) / 100).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;

const SHIPPED = "../../reference-implementation/test/fixtures/shipped-manifests/connectors";
const MANIFESTS: Manifest[] = SAM_SOURCES.map((source) => JSON.parse(readFileSync(path.join(process.cwd(), SHIPPED, source.connector, "manifest.json"), "utf8")) as Manifest);
/** The name each manifest gives its connector (the app matches records to manifests by it; it can differ from the folder name, as "apple-contacts" does). */
const MANIFEST_KEYS: string[] = MANIFESTS.map((manifest) => manifestConnectorKey(manifest));
const keyOf = (connector: string): string => MANIFEST_KEYS[SAM_SOURCES.findIndex((source) => source.connector === connector)] ?? connector;

/** A week and more after the scene's last day, so the app writes every record as a date and none as "2 days ago". */
const NOW = Date.parse("2026-12-01T12:00:00Z");
const ZONE = "America/Los_Angeles";
const LANGUAGE = "en-US";

/** Every record by id, with the source and stream it belongs to. */
const INDEX = new Map<string, { connector: string; stream: string; data: Data }>();
const BY_STREAM = new Map<string, { key: string; data: Data }[]>();
for (const source of SAM_SOURCES) {
  for (const stream of source.streams) {
    for (const record of stream.records) {
      INDEX.set(record.key, { connector: source.connector, data: record.data, stream: stream.stream });
      const name = `${keyOf(source.connector)}/${stream.stream}`;
      BY_STREAM.set(name, [...(BY_STREAM.get(name) ?? []), { data: record.data, key: record.key }]);
    }
  }
}

/** The connector id of a source's display name ("Chase" is "chase"). */
export function connectorIdOf(sourceName: string): string {
  for (const source of SAM_SOURCES) if (source.displayName === sourceName) return source.connector;
  throw new Error(`No source named ${sourceName}`);
}

/** The display name of a connector id ("chase" is "Chase"). */
export function displayNameOf(connectorId: string): string {
  for (const source of SAM_SOURCES) if (source.connector === connectorId) return source.displayName;
  throw new Error(`No source with connector ${connectorId}`);
}

/** The shipped manifest of a practice source, as the app reads it (the same file the rows are drawn from). */
export function shippedManifest(connector: string): Manifest {
  const manifest = MANIFESTS[SAM_SOURCES.findIndex((source) => source.connector === connector)];
  if (!manifest) throw new Error(`No source with connector ${connector}`);
  return manifest;
}

/** The fields a source's manifest declares for a stream. */
export function declaredFields(connector: string, stream: string): string[] {
  const manifest = MANIFESTS[SAM_SOURCES.findIndex((source) => source.connector === connector)];
  return Object.keys(manifest?.streams?.find((candidate) => candidate.name === stream)?.schema?.properties ?? {});
}

const projected = (connector: string, stream: string, data: Data): Data => {
  const declared = new Set(declaredFields(connector, stream));
  return Object.fromEntries(Object.entries(data).filter(([field]) => declared.has(field)));
};

/** Stand-in for the data source the console passes in: the manifests, and a lookup of a stream's records by one field. */
const dataSource = {
  listConnectorManifests: async () => MANIFESTS,
  queryRecords: async (manifestKey: string, stream: string, options: { filter?: Record<string, string>; limit?: number }) => {
    const [[field, value] = []] = Object.entries(options.filter ?? {});
    const found = (BY_STREAM.get(`${manifestKey}/${stream}`) ?? []).filter((record) => field !== undefined && record.data[field] === value);
    const connector = SAM_SOURCES[MANIFEST_KEYS.indexOf(manifestKey)]?.connector ?? manifestKey;
    return { data: found.slice(0, options.limit ?? 1).map((record) => ({ data: projected(connector, stream, record.data), key: record.key })) };
  },
};

/**
 * The rows for these record ids, one per record, in the app's own order of presentation.
 * `onlyDeclared` (the default) hands the app only the fields the manifest declares, so a row can never show another.
 */
export async function samRows(ids: readonly string[], onlyDeclared = true): Promise<SamRow[]> {
  const wanted = ids.map((id) => {
    const found = INDEX.get(id);
    if (!found) throw new Error(`No record ${id} in Sam's sources`);
    return { ...found, id };
  });
  const sources = SAM_SOURCES.map((source) => ({
    connection_id: source.connector,
    connector_display_name: source.displayName,
    connector_id: keyOf(source.connector),
    connector_instance_id: source.connector,
    display_name: source.displayName,
    membership_state: "complete" as const,
    streams: source.streams.map((stream) => stream.stream),
  }));
  const timeline = wanted.map((record) => ({
    connector_id: keyOf(record.connector),
    connector_instance_id: record.connector,
    data: onlyDeclared ? projected(record.connector, record.stream, record.data) : record.data,
    // The day the record was copied: the scene's day. The app falls back to it for a record with no time of its own; the rows below do not show it.
    emitted_at: "2026-11-20T20:00:00Z",
    object: "timeline_record" as const,
    record_key: record.id,
    stream: record.stream,
  }));
  const entries = await presentTimelineRecords(timeline, sources as never, dataSource as never);
  return entries.map((entry) => {
    const displayAt = recordTimeValue(entry);
    const row = exploreRecordRow({ ...entry, displayAt }, NOW, ZONE, LANGUAGE);
    // The app marks a time that came from the record itself (displayIsSemantic); any other is only the day the record was copied, which says nothing about the record.
    const own = entry.displayIsSemantic;
    return {
      amount: entry.preview?.amount && entry.preview.amountHasCurrency !== false ? entry.preview.amount : "",
      // The scene's own name for the connector (the folder name the marks are drawn from), not the manifest's.
      connectorId: INDEX.get(entry.recordId)?.connector ?? entry.connectorId,
      date: own ? row.time : "",
      day: own ? displayAt : "",
      key: entry.recordId,
      name: row.title,
      second: exploreRecordSecond(entry, { account: row.source }) ?? "",
      source: row.source,
    };
  });
}
