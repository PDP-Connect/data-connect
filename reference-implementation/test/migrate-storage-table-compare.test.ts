// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "pg";
import {
	compareTableContents,
	jsonbText,
	type CompareColumn,
	type CompareRow,
} from "../scripts/migrate-storage/table-compare.ts";
import type {
	ColumnMeta,
	TableMeta,
} from "../scripts/migrate-storage/schema.ts";
import {
	buildRowTransformer,
	setJsonbNulPolicy,
	resetMigrationStats,
	type RawValue,
} from "../scripts/migrate-storage/transformers.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

async function* rows(values: readonly CompareRow[]): AsyncIterable<CompareRow> {
	for (const value of values) yield value;
}
const columns = [
	{ name: "a", pgType: "TEXT" },
	{ name: "b", pgType: "TEXT" },
];
function compare(
	source: readonly CompareRow[],
	target: readonly CompareRow[],
	cols: readonly CompareColumn[] = columns,
) {
	return compareTableContents(rows(source), rows(target), cols);
}
const answer = (
	sourceRows: number,
	targetRows: number,
	onlyInSource: number,
	onlyInTarget: number,
) => ({
	equal: onlyInSource === 0 && onlyInTarget === 0,
	sourceRows,
	targetRows,
	onlyInSource,
	onlyInTarget,
});

test("equal rows in another order, including duplicates and name-ordered target fields", async () => {
	assert.deepEqual(
		await compare(
			[
				["ab", "c"],
				["x", "y"],
				["ab", "c"],
			],
			[
				{ b: "c", a: "ab" },
				{ a: "ab", b: "c" },
				{ a: "x", b: "y" },
			],
		),
		answer(3, 3, 0, 0),
	);
	assert.deepEqual(await compare([], []), answer(0, 0, 0, 0));
});

test("changed, missing, and extra duplicate rows are counted without returning content", async () => {
	assert.deepEqual(
		await compare([["a", "b"]], [["a", "c"]]),
		answer(1, 1, 1, 1),
	);
	assert.deepEqual(
		await compare(
			[
				["a", "b"],
				["c", "d"],
			],
			[["a", "b"]],
		),
		answer(2, 1, 1, 0),
	);
	assert.deepEqual(
		await compare(
			[["a", "b"]],
			[
				["a", "b"],
				["a", "b"],
			],
		),
		answer(1, 2, 0, 1),
	);
	assert.deepEqual(
		await compare(
			[
				["a", "b"],
				["a", "b"],
			],
			[["a", "b"]],
		),
		answer(2, 1, 1, 0),
	);
	assert.deepEqual(
		await compare([["ab", "c"]], [["a", "bc"]]),
		answer(1, 1, 1, 1),
	);
	assert.deepEqual(await compare([[null, ""]], [["", ""]]), answer(1, 1, 1, 1));
	assert.deepEqual(
		await compare([["é", " "]], [["e\u0301", ""]]),
		answer(1, 1, 1, 1),
	);
});

test("BIGINT normalization preserves integers above 2^53, BOOLEAN and BYTEA preserve meaning", async () => {
	const cols = [
		{ name: "whole", pgType: "BIGINT" },
		{ name: "small", pgType: "INTEGER" },
		{ name: "flag", pgType: "BOOLEAN" },
		{ name: "bytes", pgType: "BYTEA" },
	];
	const one = [9007199254740993n, 42, 1, Buffer.from([0, 255, 128])];
	const two = ["-9223372036854775808", 0, false, new Uint8Array([0, 1])];
	const target = [
		{
			whole: "-9223372036854775808",
			small: 0,
			flag: 0,
			bytes: Buffer.from([0, 1]),
		},
		{
			whole: "9007199254740993",
			small: "42",
			flag: true,
			bytes: new Uint8Array([0, 255, 128]),
		},
	];
	assert.deepEqual(await compare([one, two], target, cols), answer(2, 2, 0, 0));
	assert.deepEqual(
		await compare([one], [{ ...target[1], whole: "9007199254740992" }], cols),
		answer(1, 1, 1, 1),
	);
	await assert.rejects(
		compare([[9007199254740992, 42, 1, Buffer.alloc(0)]], [], cols),
		/exact integer/,
	);
	await assert.rejects(
		compare([[1, 42, 2, Buffer.alloc(0)]], [], cols),
		/boolean/,
	);
	assert.deepEqual(
		await compare(
			[[null]],
			[[Buffer.alloc(0)]],
			[{ name: "b", pgType: "BYTEA" }],
		),
		answer(1, 1, 1, 1),
	);
});

test("JSONB canonicalizes object keys and decimal scale, preserving array order and scalar type", async () => {
	const col = [{ name: "j", pgType: "JSONB" }];
	const value = { b: [true, 1, { y: "x", x: null }], a: 1.25 };
	assert.deepEqual(
		await compare(
			[[value]],
			[{ j: { a: 1.25, b: [true, 1, { x: null, y: "x" }] } }],
			col,
		),
		answer(1, 1, 0, 0),
	);
	assert.deepEqual(
		await compare(
			[[value]],
			[
				[
					jsonbText(
						' { "a": 1.2500, "b": [ true, 1e0, { "x":null,"y":"x" } ] } ',
					),
				],
			],
			col,
		),
		answer(1, 1, 0, 0),
	);
	assert.deepEqual(
		await compare(
			[[value]],
			[
				[
					jsonbText(
						'{"a":1.2500000000000000001,"b":[true,1,{"x":null,"y":"x"}]}',
					),
				],
			],
			col,
		),
		answer(1, 1, 1, 1),
	);
	assert.deepEqual(
		await compare([[[1, 2]]], [[[2, 1]]], col),
		answer(1, 1, 1, 1),
	);
	assert.deepEqual(await compare([["1"]], [[1]], col), answer(1, 1, 1, 1));
	assert.deepEqual(
		await compare([[null]], [[jsonbText("null")]], col),
		answer(1, 1, 1, 1),
	);
	assert.deepEqual(
		await compare(
			[[jsonbText('{"n":9007199254740993}')]],
			[[jsonbText('{"n":9007199254740992}')]],
			col,
		),
		answer(1, 1, 1, 1),
	);
	await assert.rejects(
		compare([[{ n: 9007199254740992 }]], [], col),
		/JSONB number/,
	);
});

test("missing data or an unsupported column type is not mistaken for an equal table", async () => {
	await assert.rejects(compare([["a"]], [], columns), /row width/);
	await assert.rejects(compare([], [{ a: "a" }], columns), /row column/);
	await assert.rejects(compare([[undefined, "b"]], [], columns), /text/);
	await assert.rejects(
		compare([], [], [{ name: "a", pgType: "UNKNOWN" }]),
		/supported target column type/,
	);
});

test("async streams may reuse a row; only its digest and multiplicity are retained", async () => {
	async function* many(reverse: boolean) {
		const row = [""];
		for (let i = 0; i < 1000; i += 1) {
			row[0] = String(reverse ? 999 - i : i);
			yield row;
		}
	}
	assert.deepEqual(
		await compareTableContents(many(false), many(true), [
			{ name: "a", pgType: "TEXT" },
		]),
		answer(1000, 1000, 0, 0),
	);
});

// A real SQLite typed SELECT. No storage file or product schema is opened.
const fixtureColumns: ColumnMeta[] = [
	{
		name: "n",
		pgType: "BIGINT",
		sqliteType: "INTEGER",
		nullable: false,
		boolean: false,
		bytea: false,
		jsonb: false,
		timestamp: false,
	},
	{
		name: "flag",
		pgType: "BOOLEAN",
		sqliteType: "INTEGER",
		nullable: false,
		boolean: true,
		bytea: false,
		jsonb: false,
		timestamp: false,
	},
	{
		name: "bytes",
		pgType: "BYTEA",
		sqliteType: "BLOB",
		nullable: false,
		boolean: false,
		bytea: true,
		jsonb: false,
		timestamp: false,
	},
	{
		name: "j",
		pgType: "JSONB",
		sqliteType: "TEXT",
		nullable: false,
		boolean: false,
		bytea: false,
		jsonb: true,
		timestamp: false,
	},
	{
		name: "text",
		pgType: "TEXT",
		sqliteType: "TEXT",
		nullable: true,
		boolean: false,
		bytea: false,
		jsonb: false,
		timestamp: false,
	},
];
function sqliteFixture(): (ReturnType<typeof jsonbText> | RawValue)[] {
	const db = new DatabaseSync(":memory:");
	try {
		const stmt = db.prepare(
			"SELECT 9007199254740993 AS n, 1 AS flag, x'00ff80' AS bytes, '{\"b\":[1,true],\"a\":null}' AS j, '' AS text",
		);
		stmt.setReadBigInts(true);
		const row = stmt.get()!;
		assert.equal(row.n, 9007199254740993n);
		assert.ok(row.bytes instanceof Uint8Array);
		// The migration driver yields Buffer for a BLOB; node:sqlite yields a byte view.
		const source = {
			...row,
			flag: Number(row.flag),
			bytes: Buffer.from(row.bytes),
		} as Record<string, RawValue>;
		const table: TableMeta = {
			name: "fixture",
			columns: fixtureColumns,
			primaryKey: null,
			skipMigration: false,
		};
		// The transform hands JSONB on as text, which the command wraps for the comparison (`move-check.ts`).
		return buildRowTransformer(table)(source).map((value, index) =>
			table.columns[index]?.jsonb && typeof value === "string" ? jsonbText(value) : value,
		);
	} finally {
		db.close();
	}
}

test("real SQLite values pass the existing transform and the typed comparator", async () => {
	const source = sqliteFixture();
	assert.equal(source[0], 9007199254740993n);
	assert.deepEqual(
		await compare(
			[source],
			[
				{
					n: "9007199254740993",
					flag: true,
					bytes: Buffer.from([0, 255, 128]),
					j: { a: null, b: [1, true] },
					text: "",
				},
			],
			fixtureColumns,
		),
		answer(1, 1, 0, 0),
	);
});

test("real PostgreSQL driver returns comparable typed values from a read-only synthetic SELECT", {
	skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
	const client = new Client({ connectionString: configuredPostgresTestUrl });
	await client.connect();
	try {
		const { rows: result } =
			await client.query(`SELECT 9007199254740993::bigint AS n, true AS flag, decode('00ff80','hex') AS bytes,
      '{"a":null,"b":[1,true]}'::jsonb AS j, ''::text AS text`);
		assert.equal(result[0].n, "9007199254740993");
		assert.equal(result[0].flag, true);
		assert.ok(Buffer.isBuffer(result[0].bytes));
		assert.deepEqual(result[0].j, { a: null, b: [1, true] });
		assert.deepEqual(
			await compare([sqliteFixture()], result, fixtureColumns),
			answer(1, 1, 0, 0),
		);
		const lossless = await client.query(
			`SELECT '{"b":[1,true],"a":null}'::jsonb::text AS j, 'null'::jsonb::text AS json_null, NULL::jsonb::text AS sql_null`,
		);
		assert.equal(typeof lossless.rows[0].j, "string");
		assert.equal(lossless.rows[0].json_null, "null");
		assert.equal(lossless.rows[0].sql_null, null);
		assert.deepEqual(
			await compare(
				[[{ a: null, b: [1, true] }]],
				[[jsonbText(lossless.rows[0].j)]],
				[{ name: "j", pgType: "JSONB" }],
			),
			answer(1, 1, 0, 0),
		);
	} finally {
		await client.end();
	}
});

const transform = buildRowTransformer({
	name: "fixture",
	columns: fixtureColumns,
	primaryKey: null,
	skipMigration: false,
});

test("extracting a binary leaf keeps all the digits of adjacent JSON numbers", () => {
	const previous = setJsonbNulPolicy("migrate-to-blobs");
	try {
		const numbers = "[9007199254740993,0.12345678901234567890,1e400]";
		const [,,, result] = transform({ j: `{"bytes":"a\\u0000","nested":${numbers}}` });
		assert.equal(result, `{"bytes":null,"nested":${numbers}}`);
	} finally {
		setJsonbNulPolicy(previous);
		resetMigrationStats();
	}
});

test("empty text in a JSON column is refused, distinct from JSON null and SQL NULL", () => {
	assert.equal(transform({ j: null })[3], null);
	assert.equal(transform({ j: "null" })[3], "null");
	assert.equal(transform({ j: '""' })[3], '""');
	assert.throws(() => transform({ j: "" }), /invalid JSON/);
});

test("text in a binary column is refused even if it looks like base64", () => {
	assert.deepEqual(transform({ bytes: Buffer.alloc(0) })[2], Buffer.alloc(0));
	assert.throws(() => transform({ bytes: "YWJj" }), /bytes.*Buffer/);
});
