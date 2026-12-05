// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Put a marker into every piece of a person's text.
 *
 * After the world is built, each text value in the rows that belong to one
 * person (found by their owner paths) is replaced by `MARK-<person>-<table>-<column>`.
 * A string inside a JSON value is replaced by the same marker with its key path
 * added. Any answer a server gives to someone else that holds the marker holds
 * that person's text, wherever the server found it and whatever route it came
 * through. No one has to know which fields a route can return.
 *
 * What cannot take a marker is named in marking-rules.ts. What this file
 * reports, so the test can fail on it:
 *
 *   - `unexercised`: a column that would take a marker, but no row of the
 *     person holds a value in it. Nothing was marked there, so a leak through
 *     it would go unseen.
 *   - `noRows`: a personal table the person has no row in.
 *   - `noPath`: a personal table the schema cannot find the person's rows in.
 *
 * Derived text (index entries, summaries, previews, snapshots) is marked where
 * it is stored, like any other text. It is not rebuilt from the marked source:
 * see the notes in the pull request for each derived table.
 */

import {
	isIdColumn,
	isIdName,
	ownedRowsAddressed,
	type ColumnInfo,
	type PersonalDb,
	type Row,
	personalTableNames,
	type TableInfo,
	uniqueColumnNames,
	WRITTEN_THROUGH,
} from "./personal-data.ts";
import { SKIP_RULES, type SkipRule } from "./marking-rules.ts";

export type PersonLetter = "A" | "B";

export const markerPrefix = (person: PersonLetter) => `MARK-${person}-`;

function glob(pattern: string): RegExp {
	return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
}

/** The rules, compiled, and which of them matched something. */
export class RuleBook {
	readonly used = new Set<SkipRule>();
	private readonly compiled: readonly { column: RegExp; rule: SkipRule; table: RegExp }[];
	readonly rules: readonly SkipRule[];
	constructor(rules: readonly SkipRule[]) {
		this.rules = rules;
		this.compiled = rules.map((rule) => ({
			column: glob(rule.match),
			rule,
			table: glob(rule.table ?? "*"),
		}));
	}
	/** The rule that keeps `column` of `table` (or a JSON key of that name) from taking a marker, if any. */
	find(table: string, column: string, asJsonKey = false): SkipRule | undefined {
		const found = this.compiled.find(
			(entry) =>
				entry.table.test(table) &&
				entry.column.test(column) &&
				!(asJsonKey && entry.rule.columnOnly) &&
				!(!asJsonKey && entry.rule.jsonOnly),
		)?.rule;
		if (found) this.used.add(found);
		return found;
	}
}

function looksLikeJson(value: string): boolean {
	const first = value.trimStart()[0];
	return first === "{" || first === "[";
}

/** `value` with every string leaf replaced by a marker; keys the rules skip are kept. */
function markJson(
	value: unknown,
	stem: string,
	path: string[],
	table: string,
	rules: RuleBook,
	touched: Set<string>,
): unknown {
	if (typeof value === "string") {
		const key = path[path.length - 1];
		if (key !== undefined && (isIdName(key) || rules.find(table, key, true))) return value;
		const marker = `${stem}${path.length > 0 ? `-${path.join(".")}` : ""}`;
		touched.add(marker);
		return marker;
	}
	if (Array.isArray(value))
		return value.map((item) => markJson(item, stem, path, table, rules, touched));
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, inner]) => [
				key,
				markJson(inner, stem, [...path, key], table, rules, touched),
			]),
		);
	return value;
}

export type ColumnStatus = "id" | "marked" | "skipped";

export interface ColumnReport {
	readonly column: string;
	/** `marked` columns with no value in any of the person's rows. */
	readonly exercised: boolean;
	readonly rule?: SkipRule;
	readonly status: ColumnStatus;
	readonly table: string;
}

export interface MarkReport {
	readonly columns: readonly ColumnReport[];
	/** The text of every marker written, up to the column: what to search answers for. */
	readonly stems: readonly string[];
	readonly rowsMarked: number;
	/** Rules that matched no column and no JSON key of this person's rows. */
	readonly unusedRules: readonly SkipRule[];
}

/**
 * Mark every text value in `subject`'s rows. Returns what was marked and what
 * could not be.
 */
export async function markPerson(
	db: PersonalDb,
	schema: ReadonlyMap<string, TableInfo>,
	subject: string,
	person: PersonLetter,
	rules: readonly SkipRule[] = SKIP_RULES,
): Promise<MarkReport> {
	const book = new RuleBook(rules);
	const keyNames = uniqueColumnNames(schema);
	const columns: ColumnReport[] = [];
	const stems = new Set<string>();
	let rowsMarked = 0;
	for (const table of personalTableNames()) {
		const info = schema.get(table);
		if (!info || WRITTEN_THROUGH[table]) continue;
		const rows = await ownedRowsAddressed(db, table, subject);
		if (rows === null) continue;
		const textual = info.columns.filter((column) => column.kind !== "other");
		const plan = new Map<string, ColumnStatus>();
		for (const column of textual) {
			const rule = book.find(table, column.name);
			const status: ColumnStatus = isIdColumn(column, keyNames)
				? "id"
				: rule
					? "skipped"
					: "marked";
			plan.set(column.name, status);
			columns.push({
				column: column.name,
				exercised:
					status !== "marked" || rows.some(({ row }) => row[column.name] != null),
				...(rule && status === "skipped" ? { rule } : {}),
				status,
				table,
			});
		}
		for (const { address, row } of rows) {
			const changes = new Map<string, string>();
			for (const column of textual) {
				if (plan.get(column.name) !== "marked") continue;
				const stem = `${markerPrefix(person)}${table}-${column.name}`;
				const next = markValue(row[column.name], column, stem, table, book, stems);
				if (next !== undefined) changes.set(column.name, next);
			}
			if (changes.size === 0) continue;
			await updateRow(db, table, address, changes, textual);
			rowsMarked += 1;
		}
	}
	return {
		columns,
		rowsMarked,
		stems: [...stems].sort(),
		unusedRules: rules.filter((rule) => !book.used.has(rule)),
	};
}

/** The new text for one value, or `undefined` when it holds none (null, a number, a blob). */
function markValue(
	value: unknown,
	column: ColumnInfo,
	stem: string,
	table: string,
	rules: RuleBook,
	stems: Set<string>,
): string | undefined {
	if (value === null || value === undefined) return undefined;
	const touched = new Set<string>();
	let out: string | undefined;
	if (column.kind === "json" && typeof value === "object") {
		out = JSON.stringify(markJson(value, stem, [], table, rules, touched));
	} else if (typeof value === "string") {
		let parsed: unknown;
		if (looksLikeJson(value)) {
			try {
				parsed = JSON.parse(value);
			} catch {
				parsed = undefined;
			}
		}
		if (parsed !== null && typeof parsed === "object")
			out = JSON.stringify(markJson(parsed, stem, [], table, rules, touched));
		else {
			touched.add(stem);
			out = stem;
		}
	}
	if (out === undefined) return undefined;
	stems.add(stem);
	return out;
}

async function updateRow(
	db: PersonalDb,
	table: string,
	address: string,
	changes: ReadonlyMap<string, string>,
	columns: readonly ColumnInfo[],
): Promise<void> {
	const names = [...changes.keys()];
	const sets = names
		.map((name) => {
			const json = columns.find((column) => column.name === name)?.kind === "json";
			return `"${name}" = ${db.backend === "postgres" && json ? "?::jsonb" : "?"}`;
		})
		.join(", ");
	const where = db.backend === "postgres" ? "ctid = ?::tid" : "rowid = ?";
	const changed = await db.run(
		`UPDATE "${table}" SET ${sets} WHERE ${where}`,
		[...names.map((name) => changes.get(name)), db.backend === "sqlite" ? Number(address) : address],
	);
	if (changed !== 1)
		throw new Error(`${table}: marking a row at ${address} changed ${changed} rows, not 1`);
}

export type { Row };
