// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { jsonPathForTopLevelField } from "./record-filters.ts";
import { indexedEventDayField } from "./record-event-day.ts";

/**
 * A record's relationship to its parent is stored in the child record's own JSON (`message_bodies.message_id`).
 * Reading a record with `expand[]=message_bodies`, or listing `filter[message_id]=…`, therefore asks `records` for
 * "rows of this stream whose `message_id` is X". With no index on that expression the answer is a walk over every
 * row of the child stream, parsing each row's JSON to compare one field. On an instance with about 140,000 Gmail
 * messages that walk took 2.5 to 6 seconds and was the whole cost of opening one message.
 *
 * One index per declared foreign-key field name, on `(connector_instance_id, stream, <field>)`, turns the lookup into
 * a keyed probe. Event date ranges likewise use an index on the first ten characters of the payload's timestamp,
 * after removing leading ASCII whitespace. This file is what both databases share: which indexes are declared
 * (from the installed connectors'
 * manifests), what each is called, and the one expression the reads and the index must both spell the same way,
 * because the planner matches it textually. Building them differs by database and lives beside each:
 * `postgres-relation-key-indexes.ts` (background, concurrent) and `sqlite-relation-key-indexes.ts` (at start-up).
 * Reads work without them, only slower.
 */

/** Both databases name the index `idx_records_relkey_<slug>_<hash>`. */
export const RECORDS_RELATION_KEY_INDEX_PREFIX = "idx_records_relkey_";

const HASH_HEX_LENGTH = 16;
const NAME_SLUG_MAX = 20;
/** Plain identifiers only: no declared connector uses anything else, and nothing from a manifest reaches SQL as more. */
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
/** What every relationship-key index name looks like; the PostgreSQL bootstrap fingerprint ignores exactly these on `records`. */
export const RELATION_KEY_INDEX_NAME_PATTERN = `^${RECORDS_RELATION_KEY_INDEX_PREFIX}([a-z0-9_]{1,${NAME_SLUG_MAX}}_)?[0-9a-f]{${HASH_HEX_LENGTH}}$`;

/** PostgreSQL: `(record_json->>'<field>')`, what every top-level JSON text read in `postgres-records.ts` uses. */
export function postgresRecordJsonTextExpression(field: string): string {
	return `(record_json->>'${field.replace(/'/g, "''")}')`;
}

/** SQLite: `json_extract(record_json, '$."<field>"')`, what every top-level JSON read in `records.ts` uses. */
export function sqliteRecordJsonTextExpression(field: string): string {
	return `json_extract(record_json, '${jsonPathForTopLevelField(field).replace(/'/g, "''")}')`;
}

export interface DeclaredRelationKeyIndex {
	readonly field: string;
	readonly name: string;
	readonly eventDay?: true;
}

/**
 * Event range keys come from the payload. Old records may have no stored semantic time, or may still hold a
 * different field's time while repair is pending. A placement range would lose those rows. The expression index
 * covers existing payloads when built and follows subsequent writes without a backfill or a new column.
 */
export function eventDayIndex(field: string): DeclaredRelationKeyIndex {
	return { field, name: relationKeyIndexName(`event-day:${field}`), eventDay: true };
}

export function postgresEventDayExpression(field: string): string {
	return `(left(ltrim(${postgresRecordJsonTextExpression(field)}, E' \\t\\n\\r\\f\\x0B'), 10) COLLATE "C")`;
}

export function sqliteEventDayExpression(field: string): string {
	return `substr(ltrim(${sqliteRecordJsonTextExpression(field)}, char(32, 9, 10, 13, 12, 11)), 1, 10)`;
}

/** `idx_records_relkey_<slug>_<hash>`: a readable slug plus 64 bits of a hash of the field, so two fields never share a name. */
export function relationKeyIndexName(field: string): string {
	const slug = field
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, NAME_SLUG_MAX)
		.replace(/_+$/g, "");
	const hash = createHash("sha256")
		.update(field)
		.digest("hex")
		.slice(0, HASH_HEX_LENGTH);
	return `${RECORDS_RELATION_KEY_INDEX_PREFIX}${slug ? `${slug}_` : ""}${hash}`;
}

function arrayOf(value: unknown): readonly unknown[] {
	return Array.isArray(value) ? value : [];
}

/**
 * The indexes the installed connectors' manifests declare: one per distinct foreign key or dated event field,
 * in stable order. A name that is not a plain identifier is not declared.
 */
export function declaredRelationKeyIndexes(
	manifests: readonly unknown[],
): DeclaredRelationKeyIndex[] {
	const fields = new Set<string>();
	const eventFields = new Set<string>();
	for (const manifest of manifests) {
		for (const stream of arrayOf(
			(manifest as { streams?: unknown } | null)?.streams,
		)) {
			const eventField = indexedEventDayField(stream as Parameters<typeof indexedEventDayField>[0]);
			if (eventField) eventFields.add(eventField);
			for (const relationship of arrayOf(
				(stream as { relationships?: unknown } | null)?.relationships,
			)) {
				const field = (relationship as { foreign_key?: unknown } | null)
					?.foreign_key;
				if (typeof field === "string" && FIELD_NAME.test(field)) {
					fields.add(field);
				}
			}
		}
	}
	return [
		...[...fields].sort().map((field) => ({ field, name: relationKeyIndexName(field) })),
		...[...eventFields].sort().map(eventDayIndex),
	];
}

/** The declared set as one comparable string: a change in it is what makes the builders run again. */
export function declaredRelationKeyIndexesSignature(
	declared: readonly DeclaredRelationKeyIndex[],
): string {
	return declared.map((index) => index.name).join(",");
}

/** The installed connectors' manifests as stored in the `connectors` catalog table, parsed; a row that is not JSON declares nothing. */
export function parseCatalogManifests(rows: readonly { manifest: string }[]): unknown[] {
	const manifests: unknown[] = [];
	for (const row of rows) {
		try {
			manifests.push(JSON.parse(row.manifest));
		} catch {
			// Not JSON: declares nothing.
		}
	}
	return manifests;
}
