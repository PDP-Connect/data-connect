// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, type Hash } from "node:crypto";
import type { ColumnMeta } from "./schema.ts";

/** The same ordered target columns that buildRowTransformer uses. */
export type CompareColumn = Pick<ColumnMeta, "name" | "pgType">;
export type CompareRow = readonly unknown[] | Readonly<Record<string, unknown>>;
export interface TableComparison {
	equal: boolean;
	sourceRows: number;
	targetRows: number;
	onlyInSource: number;
	onlyInTarget: number;
}

const jsonTextKey = Symbol("jsonb text");
const jsonNumberKey = Symbol("exact json number");
interface JsonbText {
	readonly [jsonTextKey]: string;
}
interface JsonNumber {
	readonly [jsonNumberKey]: string;
}

/** Wrap a non-NULL `jsonb::text` result. This is distinct from a decoded JSON
 * string and preserves exact JSON numbers and JSON null. Keep SQL NULL as null.
 * Without this lossless target form, pg's decoded JSONB null cannot be told
 * apart from SQL NULL, and already-rounded JS numbers cannot be recovered. */
export function jsonbText(text: string): JsonbText {
	return { [jsonTextKey]: text };
}

function object(value: unknown): value is Record<PropertyKey, unknown> {
	return typeof value === "object" && value !== null;
}

function isJsonbText(value: unknown): value is JsonbText {
	return object(value) && typeof value[jsonTextKey] === "string";
}

function isJsonNumber(value: unknown): value is JsonNumber {
	return object(value) && typeof value[jsonNumberKey] === "string";
}

// Never put a cell, row, identifier or digest into an error or the result.
function invalid(kind: string): never {
	throw new TypeError(
		`Table comparison requires a valid ${kind} representation`,
	);
}

/** A normalized decimal coefficient and power of ten, without Number coercion
 * or expanding a large exponent. JSONB numeric equality ignores scale. */
function decimal(lexeme: string): string {
	const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(lexeme);
	if (!match) return invalid("JSONB number");
	const fraction = match[3] ?? "";
	let coefficient = `${match[2]}${fraction}`.replace(/^0+/, "");
	if (coefficient.length === 0) return "0e0";
	const trailing = /0+$/.exec(coefficient)?.[0].length ?? 0;
	if (trailing > 0) coefficient = coefficient.slice(0, -trailing);
	const power =
		BigInt(match[4] ?? "0") - BigInt(fraction.length) + BigInt(trailing);
	return `${match[1]}${coefficient}e${power}`;
}

/** Node 24 supplies the original primitive token through the reviver context.
 * Capture that token before a JS Number can silently round it. */
function decodeJsonb(text: string): unknown {
	type SourceReviver = (
		key: string,
		value: unknown,
		context?: { source?: string },
	) => unknown;
	const parse = JSON.parse as (
		input: string,
		reviver: SourceReviver,
	) => unknown;
	try {
		return parse(text, (_key, value, context) => {
			if (typeof value !== "number") return value;
			if (typeof context?.source !== "string")
				return invalid("lossless JSONB number");
			return { [jsonNumberKey]: decimal(context.source) };
		});
	} catch {
		return invalid("JSONB text");
	}
}

// A framed sequence: the tag, exact byte length, separator, and bytes. Tags
// distinguish SQL NULL, JSON null, primitives, containers and columns. UTF-16
// preserves exact JS text code units instead of collapsing unpaired surrogates.
function frame(hash: Hash, tag: string, value: string | Uint8Array = ""): void {
	const bytes =
		typeof value === "string" ? Buffer.from(value, "utf16le") : value;
	hash.update(`${tag}${bytes.byteLength}:`, "ascii");
	hash.update(bytes);
}

function json(hash: Hash, value: unknown, ancestors: Set<object>): void {
	if (value === null) {
		frame(hash, "N");
	} else if (typeof value === "string") {
		frame(hash, "S", value);
	} else if (typeof value === "boolean") {
		frame(hash, value ? "Y" : "F");
	} else if (typeof value === "number") {
		// A JS number outside the safe integral range may already have rounded
		// distinct source values. Refuse, never silently certify equality.
		if (
			!Number.isFinite(value) ||
			(Number.isInteger(value) && !Number.isSafeInteger(value))
		)
			return invalid("JSONB number");
		frame(hash, "D", decimal(String(value)));
	} else if (isJsonNumber(value)) {
		frame(hash, "D", value[jsonNumberKey]);
	} else if (object(value)) {
		if (ancestors.has(value)) return invalid("acyclic JSONB");
		ancestors.add(value);
		if (Array.isArray(value)) {
			frame(hash, "A", String(value.length));
			for (const entry of value) json(hash, entry, ancestors);
		} else {
			const prototype = Object.getPrototypeOf(value);
			if (prototype !== Object.prototype && prototype !== null)
				return invalid("JSONB object");
			const keys = Object.keys(value).sort();
			frame(hash, "O", String(keys.length));
			for (const key of keys) {
				frame(hash, "K", key);
				json(hash, value[key], ancestors);
			}
		}
		ancestors.delete(value);
	} else {
		return invalid("JSONB value");
	}
}

type ColumnEncoder = (hash: Hash, value: unknown) => void;
function integer(value: unknown): string {
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "number" && Number.isSafeInteger(value))
		return BigInt(value).toString();
	if (typeof value === "string" && /^[+-]?\d+$/.test(value))
		return BigInt(value).toString();
	return invalid("exact integer");
}

function encoderFor(column: CompareColumn): ColumnEncoder {
	switch (column.pgType.toUpperCase()) {
		case "BIGINT":
		case "BIGSERIAL":
		case "INT8":
		case "INTEGER":
		case "SERIAL":
		case "INT":
		case "INT4":
		case "SMALLINT":
		case "SMALLSERIAL":
		case "INT2":
			return (hash, value) => frame(hash, "I", integer(value));
		case "BOOLEAN":
		case "BOOL":
			return (hash, value) => {
				if (value === true || value === 1 || value === 1n || value === "1")
					frame(hash, "Y");
				else if (
					value === false ||
					value === 0 ||
					value === 0n ||
					value === "0"
				)
					frame(hash, "F");
				else invalid("boolean");
			};
		case "BYTEA":
			return (hash, value) => {
				if (!(value instanceof Uint8Array)) return invalid("BYTEA bytes");
				frame(hash, "B", value);
			};
		case "TEXT":
		case "VARCHAR":
			return (hash, value) => {
				if (typeof value !== "string") return invalid("text");
				frame(hash, "T", value);
			};
		case "JSONB":
			return (hash, value) => {
				frame(hash, "J");
				json(
					hash,
					isJsonbText(value) ? decodeJsonb(value[jsonTextKey]) : value,
					new Set(),
				);
			};
		default:
			// Do not guess the comparison semantics of an unexpected schema type.
			return invalid("supported target column type");
	}
}

function rowDigest(
	row: CompareRow,
	columns: readonly CompareColumn[],
	encoders: readonly ColumnEncoder[],
): string {
	const hash = createHash("sha256");
	const tuple = Array.isArray(row) ? row : null;
	if (tuple !== null && tuple.length !== columns.length)
		return invalid("row width");
	if (tuple === null && !object(row)) return invalid("row");
	for (const [index, column] of columns.entries()) {
		const named = row as Readonly<Record<string, unknown>>;
		if (tuple === null && !Object.hasOwn(named, column.name))
			return invalid("row column");
		const value = tuple === null ? named[column.name] : tuple[index];
		if (value === null)
			frame(hash, "Q"); // SQL NULL, distinct from empty and JSON null.
		else encoders[index]!(hash, value);
	}
	return hash.digest("hex");
}

/** Compare already-transformed SQLite tuples and target pg rows (or ordered
 * tuples). A source digest balance is the only per-row state. Target rows
 * consume a matching balance; unmatched rows increment a count immediately.
 * A digest collision is the usual cryptographic equality assumption, not a
 * mathematical proof. Neither content nor row identifiers leave this function.
 * For exact JSONB verification, select the target column as text and wrap
 * non-NULL values with jsonbText; decoded driver values lose some distinctions.
 */
export async function compareTableContents(
	source: AsyncIterable<CompareRow>,
	target: AsyncIterable<CompareRow>,
	columns: readonly CompareColumn[],
): Promise<TableComparison> {
	const encoders = columns.map(encoderFor);
	const names = new Set(columns.map((column) => column.name));
	if (names.size !== columns.length || columns.length === 0)
		return invalid("distinct nonempty column list");
	const balance = new Map<string, number>();
	let sourceRows = 0;
	let targetRows = 0;
	let matched = 0;
	for await (const row of source) {
		const digest = rowDigest(row, columns, encoders);
		sourceRows += 1;
		if (!Number.isSafeInteger(sourceRows)) return invalid("row count");
		balance.set(digest, (balance.get(digest) ?? 0) + 1);
	}
	for await (const row of target) {
		const digest = rowDigest(row, columns, encoders);
		targetRows += 1;
		if (!Number.isSafeInteger(targetRows)) return invalid("row count");
		const count = balance.get(digest);
		if (count === undefined) continue;
		matched += 1;
		if (count === 1) balance.delete(digest);
		else balance.set(digest, count - 1);
	}
	const onlyInSource = sourceRows - matched;
	const onlyInTarget = targetRows - matched;
	return {
		equal: onlyInSource === 0 && onlyInTarget === 0,
		sourceRows,
		targetRows,
		onlyInSource,
		onlyInTarget,
	};
}
