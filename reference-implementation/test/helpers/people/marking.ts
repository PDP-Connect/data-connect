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
 * What is not rewritten:
 *   - a column with a role (a key, the owner, a proven reference): its values
 *     are watched for as ids instead (personal-data.ts `findColumnRoles`);
 *   - a column or JSON key a rule in marking-rules.ts names, each with the
 *     reason it cannot take a marker and the shape its values must have;
 *   - a JSON string that is itself a known id.
 *
 * What this file reports, so the test can fail on it. Every count is of what
 * was written and read back, not of what was present:
 *   - `rewritten`: values (strings, for JSON) replaced by a marker. A stem is
 *     reported only for a column where at least one was replaced and every
 *     changed row, read back from the database, holds it.
 *   - `present` with nothing rewritten: structure only (an empty object, only
 *     numbers, only ids): there is nothing in it to mark, so it is not clean,
 *     it is untested.
 *   - a column with no value at all.
 */

import { grantDigest } from "../../../lib/grant-digest.ts";
import {
	ownedRows,
	ownedRowsAddressed,
	type ColumnInfo,
	type ColumnRoles,
	type PersonalDb,
	type Row,
	personalTableNames,
	type TableInfo,
	WRITTEN_THROUGH,
} from "./personal-data.ts";
import { hasShape, SKIP_RULES, type SkipRule } from "./marking-rules.ts";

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

/** A value the rules left alone, with the rule: the test checks it has the shape the rule says. */
export interface SkippedValue {
	readonly column: string;
	/** The JSON key it was under, when it was inside a JSON value. */
	readonly key?: string;
	readonly rule: SkipRule;
	readonly table: string;
	readonly value: string;
}

export interface JsonWork {
	readonly knownIds: ReadonlySet<string>;
	/** String leaves kept because they are known ids. */
	kept: number;
	rewritten: number;
	readonly rules: RuleBook;
	readonly skipped: SkippedValue[];
	readonly table: string;
	readonly column: string;
}

/** `value` with every string leaf replaced by a marker; keys the rules skip, and known ids, are kept. */
export function markJson(value: unknown, stem: string, path: string[], work: JsonWork): unknown {
	if (typeof value === "string") {
		if (value === "") return value;
		if (work.knownIds.has(value)) {
			work.kept += 1;
			return value;
		}
		// A marker this pass would write is already there (the rows were marked before): count it as written again,
		// so marking twice reports the same markers, and a rule that keeps token-shaped text does not keep a marker.
		if (value === `${stem}${path.length > 0 ? `-${path.join(".")}` : ""}`) {
			work.rewritten += 1;
			return value;
		}
		const key = path[path.length - 1];
		const rule = key === undefined ? undefined : work.rules.find(work.table, key, true);
		// A rule keeps a JSON string only if it has the shape the rule says; any other string is text.
		if (rule && key !== undefined && hasShape(rule.expects, value)) {
			work.skipped.push({ column: work.column, key, rule, table: work.table, value });
			return value;
		}
		work.rewritten += 1;
		return `${stem}${path.length > 0 ? `-${path.join(".")}` : ""}`;
	}
	if (Array.isArray(value)) return value.map((item) => markJson(item, stem, path, work));
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, inner]) => [key, markJson(inner, stem, [...path, key], work)]),
		);
	return value;
}

export type ColumnStatus = "id" | "marked" | "scanned" | "skipped";

export interface ColumnReport {
	readonly column: string;
	/** Of those, the string leaves kept because they are ids the proof watches for by value. */
	readonly kept: number;
	/** Non-null values the person's rows hold in the column. */
	readonly present: number;
	/** Of those, the strings replaced by a marker (for JSON, string leaves). */
	readonly rewritten: number;
	readonly rule?: SkipRule;
	/** `id`: has a role, watched as an id. `scanned`: skipped by a rule that also watches its values. */
	readonly status: ColumnStatus;
	readonly table: string;
}

/**
 * What a column's values let the proof see. A column is `exercised` only if at
 * least one marker was written into it: a value that is there but holds only
 * numbers, booleans, empty strings, fixed values a rule keeps, or ids kept as
 * they are, took no marker, so a leak of that column's text would have nothing
 * to show up as.
 */
export function exercise(column: Pick<ColumnReport, "present" | "rewritten">): "exercised" | "structural" | "unexercised" {
	if (column.present === 0) return "unexercised";
	return column.rewritten > 0 ? "exercised" : "structural";
}

export interface MarkReport {
	readonly columns: readonly ColumnReport[];
	readonly rowsMarked: number;
	/** Values the rules left alone, for the shape check. */
	readonly skipped: readonly SkippedValue[];
	/** The marker text up to the column, for every column where a marker was written and read back. */
	readonly stems: readonly string[];
	/** Rules that matched no column and no JSON key of this person's rows. */
	readonly unusedRules: readonly SkipRule[];
}

/** The `table.column` names the rules say to watch for as ids. */
export function scannedColumns(
	schema: ReadonlyMap<string, TableInfo>,
	roles: ColumnRoles,
	rules: readonly SkipRule[] = SKIP_RULES,
): Set<string> {
	const book = new RuleBook(rules);
	const out = new Set<string>();
	for (const table of personalTableNames()) {
		const info = schema.get(table);
		if (!info) continue;
		for (const column of info.columns) {
			if (roles.has(`${table}.${column.name}`) || column.kind === "other") continue;
			if (book.find(table, column.name)?.scan) out.add(`${table}.${column.name}`);
		}
	}
	return out;
}

const text = (value: unknown) => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

/**
 * Mark every text value in `subject`'s rows. Returns what was marked and what
 * could not be.
 */
export async function markPerson(
	db: PersonalDb,
	schema: ReadonlyMap<string, TableInfo>,
	roles: ColumnRoles,
	knownIds: ReadonlySet<string>,
	subject: string,
	person: PersonLetter,
	rules: readonly SkipRule[] = SKIP_RULES,
): Promise<MarkReport> {
	const book = new RuleBook(rules);
	const columns: ColumnReport[] = [];
	const skipped: SkippedValue[] = [];
	const stems = new Set<string>();
	let rowsMarked = 0;
	for (const table of personalTableNames()) {
		const info = schema.get(table);
		if (!info || WRITTEN_THROUGH[table]) continue;
		const rows = await ownedRowsAddressed(db, table, subject);
		if (rows === null) continue;
		const textual = info.columns.filter((column) => column.kind !== "other");
		const status = new Map<string, { rule?: SkipRule; status: ColumnStatus }>();
		for (const column of textual) {
			const rule = book.find(table, column.name);
			status.set(
				column.name,
				roles.has(`${table}.${column.name}`)
					? { status: "id" }
					: rule
						? { rule, status: rule.scan ? "scanned" : "skipped" }
						: { status: "marked" },
			);
		}
		const rewritten = new Map<string, number>();
		const kept = new Map<string, number>();
		const rowsChanged = new Map<string, number>();
		const present = new Map<string, number>();
		for (const { address, row } of rows) {
			const changes = new Map<string, string>();
			for (const column of textual) {
				const value = row[column.name];
				if (value === null || value === undefined) continue;
				present.set(column.name, (present.get(column.name) ?? 0) + 1);
				const entry = status.get(column.name);
				if (entry?.status !== "marked") {
					if (entry?.rule) skipped.push({ column: column.name, rule: entry.rule, table, value: text(value) });
					continue;
				}
				const stem = `${markerPrefix(person)}${table}-${column.name}`;
				const result = markValue(value, column, stem, { knownIds, rules: book, skipped, table, column: column.name });
				if (result === undefined) continue;
				rewritten.set(column.name, (rewritten.get(column.name) ?? 0) + result.rewritten);
				kept.set(column.name, (kept.get(column.name) ?? 0) + result.kept);
				if (result.rewritten === 0) continue;
				changes.set(column.name, result.text);
				rowsChanged.set(column.name, (rowsChanged.get(column.name) ?? 0) + 1);
			}
			if (changes.size === 0) continue;
			await updateRow(db, table, address, changes, textual);
			rowsMarked += 1;
		}
		// Read the rows back: a stem counts only if every row changed holds it.
		const after = (await ownedRows(db, table, subject)) ?? [];
		for (const column of textual) {
			const stem = `${markerPrefix(person)}${table}-${column.name}`;
			const changed = rowsChanged.get(column.name) ?? 0;
			if (changed > 0) {
				const holding = after.filter((row) => text(row[column.name]).includes(stem)).length;
				if (holding !== changed)
					throw new Error(
						`${table}.${column.name}: ${changed} rows were marked but ${holding} hold the marker when read back`,
					);
				stems.add(stem);
			}
			const entry = status.get(column.name);
			columns.push({
				column: column.name,
				kept: kept.get(column.name) ?? 0,
				present: present.get(column.name) ?? 0,
				rewritten: rewritten.get(column.name) ?? 0,
				...(entry?.rule ? { rule: entry.rule } : {}),
				status: entry?.status ?? "marked",
				table,
			});
		}
	}
	return {
		columns,
		rowsMarked,
		skipped,
		stems: [...stems].sort(),
		unusedRules: rules.filter((rule) => !book.used.has(rule)),
	};
}

/** The new text for one value and how many strings in it were replaced; `undefined` when it holds no text (a number, a blob). */
export function markValue(
	value: unknown,
	column: ColumnInfo,
	stem: string,
	work: Omit<JsonWork, "kept" | "rewritten">,
): { kept: number; rewritten: number; text: string } | undefined {
	const json: JsonWork = { ...work, kept: 0, rewritten: 0 };
	if (column.kind === "json" && typeof value === "object") {
		// Marking first: the counts are read after it has walked the value.
		const text = JSON.stringify(markJson(value, stem, [], json));
		return { kept: json.kept, rewritten: json.rewritten, text };
	}
	if (typeof value !== "string") return undefined;
	if (value === "") return { kept: 0, rewritten: 0, text: value };
	let parsed: unknown;
	if (looksLikeJson(value)) {
		try {
			parsed = JSON.parse(value);
		} catch {
			parsed = undefined;
		}
	}
	if (parsed !== null && typeof parsed === "object") {
		const out = JSON.stringify(markJson(parsed, stem, [], json));
		return { kept: json.kept, rewritten: json.rewritten, text: json.rewritten > 0 ? out : value };
	}
	if (work.knownIds.has(value)) return { kept: 1, rewritten: 0, text: value };
	return { kept: 0, rewritten: 1, text: stem };
}

async function updateRow(
	db: PersonalDb,
	table: string,
	address: string,
	changes: ReadonlyMap<string, string>,
	columns: readonly ColumnInfo[],
): Promise<void> {
	const grant = table === "grants" ? changes.get("grant_json") : undefined;
	// A stored grant is served only with its own digest (lib/grant-digest.ts), so a marked one gets a new digest.
	if (grant !== undefined) changes = new Map([...changes, ["grant_digest", grantDigest(grant)]]);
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
