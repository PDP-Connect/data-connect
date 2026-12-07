// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A hash of every row that belongs to one person, per personal table.
 *
 * The replay takes it before and after person B's request. A hash that
 * differs means B's request changed A's stored data: a row changed, was added
 * or was removed. It reads the database, not a route, so it sees a change that
 * no page of A's shows.
 *
 * Columns that change without anyone writing for A (a "last seen" time that
 * every read refreshes) are left out of the hash. They are listed in
 * VOLATILE_COLUMNS below, each with its reason. Every other column of every
 * row is hashed.
 *
 * What the hash does not cover is part of its verdict, not a footnote:
 * `hashScope` names the tables it covered and the ones it could not (no
 * owner path, written through another table, absent from this database), and
 * the columns it left out. "A's rows did not change" means "in these tables,
 * in these columns".
 */

import { createHash } from "node:crypto";

import {
	NO_MECHANICAL_OWNER_PATH,
	ownedRows,
	type PersonalDb,
	personalTableNames,
	type Row,
	type TableInfo,
	WRITTEN_THROUGH,
} from "./personal-data.ts";

export interface VolatileColumn {
	readonly column: string;
	readonly reason: string;
	readonly table: string;
}

/** Columns the hash leaves out because the server moves them on its own. */
export const VOLATILE_COLUMNS: readonly VolatileColumn[] = [
	{
		column: "source_revision",
		reason:
			"a revision counter that database triggers advance on every write to the connection's records, runs and audit events, including the audit event of a refused request; it is derived, and the rows it follows are hashed themselves",
		table: "connector_instances",
	},
];

function canonical(row: Row, left: ReadonlySet<string>): string {
	return JSON.stringify(
		Object.keys(row)
			.filter((name) => !left.has(name))
			.sort()
			.map((name) => {
				const value = row[name];
				return [
					name,
					typeof value === "bigint"
						? `${value}n`
						: value instanceof Uint8Array
							? `bytes:${Buffer.from(value).toString("hex")}`
							: value,
				];
			}),
	);
}

/** Each personal table's rows for one person, one canonical line per row, sorted, plus the hash of those lines. */
export type RowHashes = ReadonlyMap<string, { readonly hash: string; readonly lines: readonly string[] }>;

/**
 * The hash of each personal table's rows for `subject`. Tables with no owner
 * path are not in it. `keepVolatile` hashes the columns the hash normally
 * leaves out, to show that they move.
 */
export async function hashPersonRows(
	db: PersonalDb,
	schema: ReadonlyMap<string, TableInfo>,
	subject: string,
	keepVolatile = false,
): Promise<RowHashes> {
	const out = new Map<string, { hash: string; lines: string[] }>();
	for (const table of personalTableNames()) {
		if (!schema.has(table) || WRITTEN_THROUGH[table]) continue;
		const rows = await ownedRows(db, table, subject);
		if (rows === null) continue;
		const left = new Set(
			keepVolatile
				? []
				: VOLATILE_COLUMNS.filter((entry) => entry.table === table).map((entry) => entry.column),
		);
		const lines = rows.map((row) => canonical(row, left)).sort();
		const hash = createHash("sha256");
		for (const line of lines) hash.update(`${line}\n`);
		out.set(table, { hash: hash.digest("hex"), lines });
	}
	return out;
}

/** The columns whose values differ between two sorted lines of the same table. */
function differingColumns(before: string, after: string): string[] {
	const a = new Map(JSON.parse(before) as [string, unknown][]);
	const b = new Map(JSON.parse(after) as [string, unknown][]);
	return [...new Set([...a.keys(), ...b.keys()])].filter(
		(name) => JSON.stringify(a.get(name)) !== JSON.stringify(b.get(name)),
	);
}

/**
 * The tables whose rows differ between two hashes, each with what changed: the
 * columns that differ when the same rows are there, or the row counts when a
 * row was added or removed.
 */
export function changedTables(before: RowHashes, after: RowHashes): string[] {
	const out: string[] = [];
	for (const table of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		const x = before.get(table);
		const y = after.get(table);
		if (x?.hash === y?.hash) continue;
		if (x && y && x.lines.length === y.lines.length) {
			const columns = new Set(
				x.lines.flatMap((line, index) => differingColumns(line, y.lines[index] ?? line)),
			);
			out.push(`${table} (${[...columns].sort().join(", ") || "rows replaced"})`);
		} else out.push(`${table} (rows ${x?.lines.length ?? 0} -> ${y?.lines.length ?? 0})`);
	}
	return out;
}

/** What a row-hash verdict covers, and what it does not. */
export interface HashScope {
	/** Personal tables whose rows were hashed. */
	readonly covered: readonly string[];
	/** Columns left out of the hash, `table.column`: derived, moved by the database itself. */
	readonly leftOut: readonly string[];
	/** Personal tables with no owner path: A's rows in them cannot be found, so the hash says nothing of them. */
	readonly noOwnerPath: readonly string[];
	/** Tables the database fills from another table, so they are covered through it. */
	readonly writtenThrough: readonly string[];
	/** Personal tables that do not exist in this database (the other backend's). */
	readonly absent: readonly string[];
}

export function hashScope(schema: ReadonlyMap<string, TableInfo>, hashes: RowHashes): HashScope {
	const tables = personalTableNames();
	return {
		absent: tables.filter((table) => !schema.has(table)),
		covered: [...hashes.keys()].sort(),
		leftOut: VOLATILE_COLUMNS.map((entry) => `${entry.table}.${entry.column}`),
		noOwnerPath: Object.keys(NO_MECHANICAL_OWNER_PATH)
			.filter((table) => schema.has(table))
			.sort(),
		writtenThrough: Object.keys(WRITTEN_THROUGH).filter((table) => schema.has(table)).sort(),
	};
}
