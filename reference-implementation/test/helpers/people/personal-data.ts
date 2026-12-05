// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A's rows, found from the schema.
 *
 * `server/person-scope-tables.ts` says how each table reaches a person: by an
 * owner column, by a connection (whose owner is `connector_instances.owner_subject_id`),
 * or through another table's key. This file turns that list into one SQL
 * predicate per table, reads the live schema of whichever database the world
 * runs on, and returns the rows that belong to one person.
 *
 * Nothing here knows what a leak looks like. It only answers "which rows are
 * A's?" and "which of their values name A's things?". The replay uses the
 * answers to build what it watches for, so a new personal table, or a new id
 * column in an old one, is watched for without anyone adding it to a list.
 */

import { getDb } from "../../../server/db.ts";
import {
	BY_CONNECTION,
	BY_OTHER_KEY,
	BY_OWNER_COLUMN,
	NEEDS_OWNER_PATH,
} from "../../../server/person-scope-tables.ts";
import { postgresQuery } from "../../../server/postgres-storage.ts";

export type Row = Record<string, unknown>;

export interface PersonalDb {
	readonly backend: "postgres" | "sqlite";
	all(sql: string, params?: readonly unknown[]): Promise<Row[]>;
	run(sql: string, params?: readonly unknown[]): Promise<number>;
}

/** Statements are written with `?`; PostgreSQL wants `$1`, `$2`, ... */
function numbered(sql: string): string {
	let n = 0;
	return sql.replace(/\?/g, () => `$${++n}`);
}

export function openPersonalDb(backend: "postgres" | "sqlite"): PersonalDb {
	if (backend === "postgres") {
		return {
			backend,
			all: async (sql, params = []) =>
				(await postgresQuery<Row>(numbered(sql), [...params])).rows,
			run: async (sql, params = []) =>
				(await postgresQuery(numbered(sql), [...params])).rowCount ?? 0,
		};
	}
	return {
		backend,
		all: async (sql, params = []) =>
			getDb()
				.prepare(sql)
				.all(...(params as never[])) as Row[],
		run: async (sql, params = []) =>
			Number(
				(
					getDb()
						.prepare(sql)
						.run(...(params as never[])) as { changes?: number | bigint }
				).changes ?? 0,
			),
	};
}

export interface ColumnInfo {
	readonly name: string;
	/** How the column holds text: `json` for a JSON column, `text` for a string column, `other` for the rest. */
	readonly kind: "json" | "other" | "text";
	/** The column's declared type, as the database reports it. */
	readonly declared: string;
	/** Part of the primary key. */
	readonly primaryKey: boolean;
	/** Part of any unique index or constraint (the primary key counts). */
	readonly unique: boolean;
}

export interface TableInfo {
	readonly name: string;
	readonly columns: readonly ColumnInfo[];
}

function kindOf(backend: "postgres" | "sqlite", declared: string): ColumnInfo["kind"] {
	const type = declared.toLowerCase();
	if (backend === "postgres") {
		if (type === "json" || type === "jsonb") return "json";
		return type === "text" || type === "character varying" || type === "character" || type === "citext"
			? "text"
			: "other";
	}
	// SQLite types are advice. A declared TEXT column holds JSON as text, and a
	// column with no declared type (an FTS5 column) holds whatever was put in.
	if (type === "" || /char|clob|text/.test(type)) return "text";
	if (type.includes("json")) return "json";
	return "other";
}

/** Every base table of the live schema, with each column's kind and key membership. */
export async function readSchema(db: PersonalDb): Promise<Map<string, TableInfo>> {
	const out = new Map<string, TableInfo>();
	if (db.backend === "sqlite") {
		const tables = await db.all(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
		);
		for (const { name } of tables as { name: string }[]) {
			const unique = new Set<string>();
			for (const index of (await db.all(`PRAGMA index_list("${name}")`)) as {
				name: string;
				unique: number;
			}[]) {
				if (!index.unique) continue;
				for (const part of (await db.all(`PRAGMA index_info("${index.name}")`)) as {
					name: string | null;
				}[])
					if (part.name) unique.add(part.name);
			}
			const columns = (await db.all(`PRAGMA table_info("${name}")`)) as {
				name: string;
				pk: number;
				type: string;
			}[];
			out.set(name, {
				columns: columns.map((column) => ({
					declared: column.type,
					kind: kindOf("sqlite", column.type),
					name: column.name,
					primaryKey: column.pk > 0,
					unique: column.pk > 0 || unique.has(column.name),
				})),
				name,
			});
		}
		return out;
	}
	const columns = (await db.all(
		`SELECT c.table_name, c.column_name, c.data_type
		   FROM information_schema.columns AS c
		   JOIN information_schema.tables AS t USING (table_schema, table_name)
		  WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE'
		  ORDER BY c.table_name, c.ordinal_position`,
	)) as { column_name: string; data_type: string; table_name: string }[];
	const keys = (await db.all(
		`SELECT t.relname AS table_name, a.attname AS column_name, i.indisprimary AS is_primary
		   FROM pg_index AS i
		   JOIN pg_class AS t ON t.oid = i.indrelid
		   JOIN pg_namespace AS n ON n.oid = t.relnamespace
		   JOIN pg_attribute AS a ON a.attrelid = t.oid AND a.attnum = ANY (i.indkey)
		  WHERE i.indisunique AND n.nspname = current_schema()`,
	)) as { column_name: string; is_primary: boolean; table_name: string }[];
	const primary = new Set(keys.filter((key) => key.is_primary).map((key) => `${key.table_name}.${key.column_name}`));
	const unique = new Set(keys.map((key) => `${key.table_name}.${key.column_name}`));
	const byTable = new Map<string, ColumnInfo[]>();
	for (const column of columns) {
		const list = byTable.get(column.table_name) ?? [];
		list.push({
			declared: column.data_type,
			kind: kindOf("postgres", column.data_type),
			name: column.column_name,
			primaryKey: primary.has(`${column.table_name}.${column.column_name}`),
			unique: unique.has(`${column.table_name}.${column.column_name}`),
		});
		byTable.set(column.table_name, list);
	}
	for (const [name, list] of byTable) out.set(name, { columns: list, name });
	return out;
}

/**
 * A person's connections, as a subquery. A table that names a connection has
 * no foreign key to `connector_instances`, so a row can name a connection with
 * no row there (see server/person-scope.ts); such a row has no owner and is not
 * returned for anyone.
 */
const A_CONNECTIONS =
	"SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?";

/**
 * The tables in BY_OTHER_KEY whose owner path is a chain of columns that the
 * schema names, as a predicate with one `?` for the person. Each entry is the
 * chain `server/person-scope-tables.ts` describes in words, written out.
 */
const OTHER_KEY_OWNER_PREDICATE: Readonly<Record<string, string>> = {
	agent_connect_attempts: `grant_id IN (SELECT grant_id FROM grants WHERE subject_id = ?)`,
	browser_surface_replacement_selection_override_audit_outbox: `replacement_batch_id IN (SELECT replacement_batch_id FROM browser_surface_replacement_selection_override_batches WHERE surface_subject_id = ?)`,
	client_event_attempts: `queue_id IN (SELECT queue_id FROM client_event_queue WHERE subscription_id IN (SELECT subscription_id FROM client_event_subscriptions WHERE subject_id = ?))`,
	client_event_queue: `subscription_id IN (SELECT subscription_id FROM client_event_subscriptions WHERE subject_id = ?)`,
	consent_exchange_codes: `token_id IN (SELECT token_id FROM tokens WHERE subject_id = ?)`,
	device_ingest_credentials: `device_id IN (SELECT device_id FROM device_exporters WHERE owner_subject_id = ?)`,
	grant_package_members: `package_id IN (SELECT package_id FROM grant_packages WHERE subject_id = ?)`,
	oauth_authorization_codes: `grant_id IN (SELECT grant_id FROM grants WHERE subject_id = ?)`,
	presentation_screen_states: `lease_id IN (SELECT lease_id FROM browser_surface_leases WHERE surface_subject_id = ?)`,
	// SQLite's full-text index keeps each indexed row's text in a shadow table
	// keyed by the index row's rowid.
	lexical_search_index_content: `id IN (SELECT rowid FROM lexical_search_index WHERE connector_instance_id IN (${A_CONNECTIONS}))`,
	lexical_search_index_docsize: `id IN (SELECT rowid FROM lexical_search_index WHERE connector_instance_id IN (${A_CONNECTIONS}))`,
};

/**
 * Tables the database writes itself when another table is written, so they
 * cannot be written directly. Marking the table they derive from marks them.
 */
export const WRITTEN_THROUGH: Readonly<Record<string, string>> = {
	lexical_search_index_content: "lexical_search_index",
	lexical_search_index_docsize: "lexical_search_index",
};

/**
 * Tables that hold or summarize a person's data and that no column of the row
 * ties to a person. Each is listed in server/person-scope-tables.ts with the
 * reason (BY_OTHER_KEY entries that name digests or handles, FTS5 storage that
 * holds binary blocks, and NEEDS_OWNER_PATH). The proof cannot find A's rows in
 * them and says so: they are open work, reported by the test, never guessed at.
 */
export const NO_MECHANICAL_OWNER_PATH: Readonly<Record<string, string>> = {
	dataset_summary_projection: NEEDS_OWNER_PATH.dataset_summary_projection ?? "",
	dataset_summary_stream_projection: NEEDS_OWNER_PATH.dataset_summary_stream_projection ?? "",
	explore_cursor_store: BY_OTHER_KEY.explore_cursor_store ?? "",
	lexical_search_index_config: "FTS5 storage: key and value of the index's own settings, not rows of anyone",
	lexical_search_index_data: "FTS5 storage: binary blocks of the index; a block mixes rows of every connection",
	lexical_search_index_idx: "FTS5 storage: terms and page numbers of the index; a term mixes rows of every connection",
	lexical_search_snapshots: BY_OTHER_KEY.lexical_search_snapshots ?? "",
	retained_size_global: NEEDS_OWNER_PATH.retained_size_global ?? "",
	rs_opaque_cursors: BY_OTHER_KEY.rs_opaque_cursors ?? "",
	semantic_search_snapshots: BY_OTHER_KEY.semantic_search_snapshots ?? "",
};

/** Every table the person list says holds or reaches a person's data. */
export function personalTableNames(): string[] {
	return [
		...Object.keys(BY_OWNER_COLUMN),
		...Object.keys(BY_CONNECTION),
		...Object.keys(BY_OTHER_KEY),
		...Object.keys(NEEDS_OWNER_PATH),
	].sort();
}

export interface OwnerPredicate {
	readonly params: readonly unknown[];
	readonly sql: string;
}

/**
 * The predicate that picks one person's rows out of a personal table, or
 * `null` when the table has no owner path the schema can follow.
 */
export function ownerPredicate(table: string, subject: string): OwnerPredicate | null {
	const owner = BY_OWNER_COLUMN[table];
	if (owner) return { params: [subject], sql: `"${owner}" = ?` };
	const connection = BY_CONNECTION[table];
	if (connection)
		return { params: [subject], sql: `"${connection}" IN (${A_CONNECTIONS})` };
	const chained = OTHER_KEY_OWNER_PREDICATE[table];
	if (chained) {
		const marks = chained.match(/\?/g)?.length ?? 0;
		return { params: Array.from({ length: marks }, () => subject), sql: chained };
	}
	return null;
}

/**
 * Whether a column holds an id: a value some row of the table or of another
 * table is found by. Its values are watched for as ids, never rewritten.
 * It is a key or a unique column, a column named like another table's key (a
 * reference), or a column whose name ends in `_id`, `_ids` or `_key`.
 */
export function isIdColumn(column: ColumnInfo, keyNames: ReadonlySet<string>): boolean {
	return column.unique || keyNames.has(column.name) || isIdName(column.name);
}

/** A name that says its value is an id: `id`, `*_id`, `*_ids`, `*_key`. */
export function isIdName(name: string): boolean {
	return name === "id" || /_(?:ids?|key)$/.test(name);
}

/** The names of every unique column in the schema. */
export function uniqueColumnNames(schema: ReadonlyMap<string, TableInfo>): Set<string> {
	return new Set(
		[...schema.values()].flatMap((table) =>
			table.columns.filter((column) => column.unique).map((column) => column.name),
		),
	);
}

/** A's rows of one table, every column, each with the address `updateRow` finds it by. */
export async function ownedRowsAddressed(
	db: PersonalDb,
	table: string,
	subject: string,
): Promise<{ address: string; row: Row }[] | null> {
	const predicate = ownerPredicate(table, subject);
	if (!predicate) return null;
	const address = db.backend === "postgres" ? `ctid::text` : "rowid";
	const rows = await db.all(
		`SELECT ${address} AS "__address", * FROM "${table}" WHERE ${predicate.sql}`,
		predicate.params,
	);
	return rows.map((row) => {
		const { __address, ...rest } = row;
		return { address: String(__address), row: rest };
	});
}

/** A's rows of one table, every column. */
export async function ownedRows(
	db: PersonalDb,
	table: string,
	subject: string,
): Promise<Row[] | null> {
	const predicate = ownerPredicate(table, subject);
	if (!predicate) return null;
	return db.all(`SELECT * FROM "${table}" WHERE ${predicate.sql}`, predicate.params);
}

/** What an id has to be to count: shorter strings match ordinary words. */
export const MIN_ID_LENGTH = 8;

export interface CollectedIds {
	/** Value -> the `table.column` it was read from. */
	readonly ids: ReadonlyMap<string, string>;
	/** Personal tables the person has no row in, or has no owner path in. */
	readonly noRows: readonly string[];
	readonly noPath: readonly string[];
}

/**
 * Every id string of 8 characters or more in the rows that belong to
 * `subject`, across the personal tables of this database. An id is a value in
 * a column `isIdColumn` names: a primary-key or unique column, a column named
 * like one (a `client_id` in a token row names a client some other table keys
 * by `client_id`), or one named `*_id` or `*_key`.
 */
export async function collectIds(
	db: PersonalDb,
	schema: ReadonlyMap<string, TableInfo>,
	subject: string,
): Promise<CollectedIds> {
	const ids = new Map<string, string>();
	const noRows: string[] = [];
	const noPath: string[] = [];
	const keyNames = uniqueColumnNames(schema);
	for (const table of personalTableNames()) {
		const info = schema.get(table);
		if (!info) continue; // the other backend's table
		const rows = await ownedRows(db, table, subject);
		if (rows === null) {
			noPath.push(table);
			continue;
		}
		if (rows.length === 0) noRows.push(table);
		const keyColumns = info.columns.filter((column) => isIdColumn(column, keyNames));
		for (const row of rows)
			for (const column of keyColumns) {
				const value = row[column.name];
				if (typeof value === "string" && value.length >= MIN_ID_LENGTH)
					if (!ids.has(value)) ids.set(value, `${table}.${column.name}`);
			}
	}
	return { ids, noPath, noRows };
}

/**
 * The ids that name only `mine`. A value both people hold (the connector's own
 * id, the stream names, an app both people use) says nothing about whose answer
 * it is in, so it is not watched for.
 */
export function idsOnlyIn(
	mine: ReadonlyMap<string, string>,
	theirs: ReadonlyMap<string, string>,
): Map<string, string> {
	return new Map([...mine].filter(([value]) => !theirs.has(value)));
}
