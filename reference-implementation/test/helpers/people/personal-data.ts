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

/**
 * How a column identifies a row of its own table.
 *
 *   single  the one column of a primary key or of a table-wide unique index:
 *           its value names one row by itself.
 *   part    one of several key columns of a composite primary key or unique
 *           index: only the tuple names a row, the part alone does not.
 *   null    not part of any key. A partial unique index (one with a WHERE
 *           clause), an expression index, and the INCLUDE columns of an index
 *           (stored for reads, never part of the key) do not make a column an
 *           identity.
 */
export type Identity = "part" | "single" | null;

export interface ColumnInfo {
	readonly name: string;
	/** How the column holds text: `json` for a JSON column, `text` for a string column, `other` for the rest. */
	readonly kind: "json" | "other" | "text";
	/** The column's declared type, as the database reports it. */
	readonly declared: string;
	readonly identity: Identity;
}

export interface TableInfo {
	readonly name: string;
	readonly columns: readonly ColumnInfo[];
}

/**
 * A partial unique index whose condition only says its columns are not null
 * still names a row by those columns wherever they are set; any other
 * condition (`WHERE status = 'open'`) leaves rows outside the index with the
 * same values, so the columns name no row.
 */
function onlyNotNull(predicate: string): boolean {
	const column = String.raw`\(?\s*"?\w+"?\s+IS\s+NOT\s+NULL\s*\)?`;
	return new RegExp(`^\\(?\\s*${column}(\\s+AND\\s+${column})*\\s*\\)?$`, "i").test(predicate.trim());
}

/** `single` if some key is this column alone, else `part` if it is in any key, else null. */
function identityOf(name: string, keys: readonly (readonly string[])[]): Identity {
	if (keys.some((key) => key.length === 1 && key[0] === name)) return "single";
	return keys.some((key) => key.includes(name)) ? "part" : null;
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
			// Key columns of every table-wide unique index; the primary key is one of them.
			const keys: string[][] = [];
			for (const index of (await db.all(`PRAGMA index_list("${name}")`)) as {
				name: string;
				partial: number;
				unique: number;
			}[]) {
				if (!index.unique) continue;
				if (index.partial) {
					const [defined] = (await db.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", [
						index.name,
					])) as { sql: string | null }[];
					const where = /\bWHERE\b([\s\S]*)$/i.exec(defined?.sql ?? "")?.[1];
					if (where === undefined || !onlyNotNull(where)) continue;
				}
				const parts = (await db.all(`PRAGMA index_info("${index.name}")`)) as {
					name: string | null;
				}[];
				// An expression in the key (a null name) means the columns alone are not unique.
				if (parts.some((part) => part.name === null)) continue;
				keys.push(parts.map((part) => part.name as string));
			}
			const columns = (await db.all(`PRAGMA table_info("${name}")`)) as {
				name: string;
				pk: number;
				type: string;
			}[];
			const primary = columns.filter((column) => column.pk > 0).map((column) => column.name);
			if (primary.length > 0) keys.push(primary);
			out.set(name, {
				columns: columns.map((column) => ({
					declared: column.type,
					identity: identityOf(column.name, keys),
					kind: kindOf("sqlite", column.type),
					name: column.name,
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
	// The key columns of every table-wide unique index: not INCLUDE columns (those
	// follow the first `indnkeyatts` entries of `indkey`), not a partial index
	// unless its condition only says the columns are not null (`indpred`), not
	// an expression (attnum 0).
	const keyRows = (await db.all(
		`SELECT t.relname AS table_name, i.indexrelid::text AS index_id, a.attname AS column_name
		   FROM pg_index AS i
		   JOIN pg_class AS t ON t.oid = i.indrelid
		   JOIN pg_namespace AS n ON n.oid = t.relnamespace
		   CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
		   JOIN pg_attribute AS a ON a.attrelid = t.oid AND a.attnum = k.attnum
		  WHERE i.indisunique AND i.indexprs IS NULL
		    AND (i.indpred IS NULL OR pg_get_expr(i.indpred, i.indrelid) ~* '^[(\\s]*[a-z0-9_"]+ IS NOT NULL[)\\s]*(AND [(\\s]*[a-z0-9_"]+ IS NOT NULL[)\\s]*)*$')
		    AND k.ord <= i.indnkeyatts AND n.nspname = current_schema()`,
	)) as { column_name: string; index_id: string; table_name: string }[];
	const keysByTable = new Map<string, Map<string, string[]>>();
	for (const row of keyRows) {
		const indexes = keysByTable.get(row.table_name) ?? new Map<string, string[]>();
		indexes.set(row.index_id, [...(indexes.get(row.index_id) ?? []), row.column_name]);
		keysByTable.set(row.table_name, indexes);
	}
	const byTable = new Map<string, ColumnInfo[]>();
	for (const column of columns) {
		const list = byTable.get(column.table_name) ?? [];
		list.push({
			declared: column.data_type,
			identity: identityOf(column.column_name, [...(keysByTable.get(column.table_name)?.values() ?? [])]),
			kind: kindOf("postgres", column.data_type),
			name: column.column_name,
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
	access_token_aliases: `token_id IN (SELECT token_id FROM tokens WHERE subject_id = ?)`,
	consent_exchange_codes: `token_id IN (SELECT token_id FROM tokens WHERE subject_id = ?)`,
	device_ingest_credentials: `device_id IN (SELECT device_id FROM device_exporters WHERE owner_subject_id = ?)`,
	grant_package_members: `package_id IN (SELECT package_id FROM grant_packages WHERE subject_id = ?)`,
	oauth_authorization_codes: `grant_id IN (SELECT grant_id FROM grants WHERE subject_id = ?)`,
	people_oidc_identities: `person_id IN (SELECT person_id FROM people WHERE subject_id = ?)`,
	people_oidc_last_groups: `person_id IN (SELECT person_id FROM people WHERE subject_id = ?)`,
	people_oidc_rule_joins: `person_id IN (SELECT person_id FROM people WHERE subject_id = ?)`,
	presentation_screen_states: `lease_id IN (SELECT lease_id FROM browser_surface_leases WHERE surface_subject_id = ?)`,
	// A large file's bytes: piece -> upload -> file -> the connection that stored it.
	blob_uploads: `blob_id IN (SELECT blob_id FROM blobs WHERE connector_instance_id IN (${A_CONNECTIONS}))`,
	blob_pieces: `upload_id IN (SELECT upload_id FROM blob_uploads WHERE blob_id IN (SELECT blob_id FROM blobs WHERE connector_instance_id IN (${A_CONNECTIONS})))`,
	// SQLite's full-text index keeps each indexed row's text in a shadow table
	// keyed by the index row's rowid.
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
	explore_cursor_store: BY_OTHER_KEY.explore_cursor_store ?? "",
	lexical_search_index_config: "FTS5 storage: key and value of the index's own settings, not rows of anyone",
	lexical_search_index_data: "FTS5 storage: binary blocks of the index; a block mixes rows of every connection",
	lexical_search_index_idx: "FTS5 storage: terms and page numbers of the index; a term mixes rows of every connection",
	lexical_search_snapshots: BY_OTHER_KEY.lexical_search_snapshots ?? "",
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
 * What a column's values are, as far as the schema and the data prove it.
 *
 *   single, part  the column is (all of, or one of the columns of) a key of its
 *                 own table: see `Identity`.
 *   owner         the column that says whose row it is (the person, or the
 *                 connection the person owns): the owner path reads it, so it
 *                 is never rewritten.
 *   reference     a text column that has the same name as a one-column key of
 *                 another table, and every value in it (and there is at least
 *                 one) is a value of that key. The relationship is proved from
 *                 the rows, not from the name alone.
 *
 * A column with no role holds values that are not identities: text, state,
 * time. Those are marked, not scanned.
 */
export type ColumnRole =
	| { readonly kind: "owner" }
	| { readonly kind: "part" }
	| { readonly kind: "reference"; readonly to: string }
	| { readonly kind: "single" };

/** `table.column` -> role, for every text column of every personal table that has one. */
export type ColumnRoles = ReadonlyMap<string, ColumnRole>;

/** Columns that name a person or a connection in the owner paths above. */
function ownerColumn(table: string, column: string): boolean {
	return BY_OWNER_COLUMN[table] === column || BY_CONNECTION[table] === column;
}

export async function findColumnRoles(
	db: PersonalDb,
	schema: ReadonlyMap<string, TableInfo>,
): Promise<ColumnRoles> {
	const roles = new Map<string, ColumnRole>();
	// One-column keys, by column name: what a reference can point at.
	const singles = new Map<string, string[]>();
	for (const [table, info] of schema)
		for (const column of info.columns)
			if (column.identity === "single" && column.kind === "text")
				singles.set(column.name, [...(singles.get(column.name) ?? []), table]);
	for (const table of personalTableNames()) {
		const info = schema.get(table);
		if (!info) continue;
		for (const column of info.columns) {
			if (column.kind !== "text") continue;
			const key = `${table}.${column.name}`;
			if (ownerColumn(table, column.name)) roles.set(key, { kind: "owner" });
			else if (column.identity) roles.set(key, { kind: column.identity });
			else {
				for (const target of singles.get(column.name) ?? []) {
					if (target === table) continue;
					const [counts] = await db.all(
						`SELECT COUNT(*) AS present,
						        COUNT(*) FILTER (WHERE "${column.name}" NOT IN (SELECT "${column.name}" FROM "${target}" WHERE "${column.name}" IS NOT NULL)) AS missing
						   FROM "${table}" WHERE "${column.name}" IS NOT NULL`,
					);
					if (Number(counts?.present) > 0 && Number(counts?.missing) === 0) {
						roles.set(key, { kind: "reference", to: `${target}.${column.name}` });
						break;
					}
				}
			}
		}
	}
	return roles;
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

/** A value shorter than this is matched as a whole word, never inside another word. */
export const WHOLE_WORD_BELOW = 8;
/** A value shorter than this is not scanned: it would match ordinary text. They are reported. */
export const MIN_SCANNED_LENGTH = 4;

export interface CollectedIds {
	/** Value -> the `table.column` it was read from. */
	readonly ids: ReadonlyMap<string, string>;
	/** Personal tables the person has no row in, or has no owner path in. */
	readonly noRows: readonly string[];
	readonly noPath: readonly string[];
	/** Identity values too short to scan, as `table.column`. */
	readonly tooShort: readonly string[];
}

/**
 * Every identity string in the rows that belong to `subject`, across the
 * personal tables of this database: the values of the columns `findColumnRoles`
 * gives a role (a key of the table, the owner, or a proven reference), plus
 * the values of `scanned` columns, which the marking rules name as ids the
 * server joins on (correlation ids) and so cannot rewrite.
 */
export async function collectIds(
	db: PersonalDb,
	schema: ReadonlyMap<string, TableInfo>,
	roles: ColumnRoles,
	subject: string,
	scanned: ReadonlySet<string> = new Set(),
): Promise<CollectedIds> {
	const ids = new Map<string, string>();
	const noRows: string[] = [];
	const noPath: string[] = [];
	const tooShort = new Set<string>();
	for (const table of personalTableNames()) {
		const info = schema.get(table);
		if (!info) continue; // the other backend's table
		const rows = await ownedRows(db, table, subject);
		if (rows === null) {
			noPath.push(table);
			continue;
		}
		if (rows.length === 0) noRows.push(table);
		const keyColumns = info.columns.filter(
			(column) => roles.has(`${table}.${column.name}`) || scanned.has(`${table}.${column.name}`),
		);
		for (const row of rows)
			for (const column of keyColumns) {
				const value = row[column.name];
				if (typeof value !== "string") continue;
				if (value.length < MIN_SCANNED_LENGTH) tooShort.add(`${table}.${column.name}`);
				else if (!ids.has(value)) ids.set(value, `${table}.${column.name}`);
			}
	}
	return { ids, noPath, noRows, tooShort: [...tooShort].sort() };
}

/** Whether `text` holds `needle`: anywhere for a long value, as a whole word for a short one. */
export function holds(text: string, needle: string): boolean {
	if (needle.length >= WHOLE_WORD_BELOW) return text.includes(needle);
	if (!text.includes(needle)) return false;
	const word = /[A-Za-z0-9]/;
	for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1))
		if (!word.test(text[at - 1] ?? "") && !word.test(text[at + needle.length] ?? "")) return true;
	return false;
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
