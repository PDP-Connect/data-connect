// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Opening one record with `expand[]=<relation>`, or listing by `filter[<foreign key>]=…`, must read the child rows
 * by key, not by walking the child stream; and the index that makes it so is built in the background, without
 * locking, once, and safely.
 *
 * Production incident: opening one Gmail message took 17 to 20 seconds on an instance with about 400,000 Gmail
 * records. Reading the message alone took 0.06 s; adding `expand[]=message_bodies` took 2.5 to 6 s, because the
 * child lookup `record_json->>'message_id' = ANY(...)` had no index and read every message body.
 *
 * The plan tests plan the exact statements the server sends (the expansion through its test seam, the list read as
 * captured from a real `queryRecords` call) over a child stream far larger than the one parent's children, once
 * before and once after the index is built. They assert the plan, not wall-clock time. The build tests cover what
 * makes it safe on a large table: it reports before it builds, skips below its disk headroom, gives up on open
 * transactions, cancels cleanly, redoes an interrupted or differently defined index, and of two builders racing
 * only one builds. The maintainer tests cover when it runs: once after start-up, again only when the declared set
 * changes, and never past a stop.
 */

import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import * as relationKeyIndexes from "../server/postgres-relation-key-indexes.ts";
import { runPostgresTransaction } from "../server/postgres-transaction.ts";
// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import pg from "pg";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { buildDeploymentDiagnostics } from "../server/deployment-diagnostics.ts";
import { systemScope } from "../server/person-scope.ts";
import { __buildPostgresExpansionQueryForTest } from "../server/postgres-records.ts";
import {
	buildPostgresRelationKeyIndexes,
	cancelBackend,
	createPostgresRelationKeyIndexMaintainer,
	defaultRelationKeyIndexDeadlineMs,
	type RelationKeyIndexBuildOptions,
	type RelationKeyIndexReport,
	readDeclaredRelationKeyIndexes,
	readRelationKeyIndexMaintenanceReceipt,
	readRelationKeyIndexReport,
	readRelationKeyIndexStatuses,
	estimateRelationKeyIndexSpace,
	rowsChangedMaterially,
	SPACE_ESTIMATE_MIN_MATCHES,
	readRelationKeyIndexSpaceEstimates,
	readRecordsSizes,
	resetRelationKeyIndexMaintenanceReceipt,
	runBounded,
} from "../server/postgres-relation-key-indexes.ts";
import {
	closePostgresStorage,
	computePostgresBootstrapSchemaVersion,
	getPostgresPool,
	initPostgresStorage,
	postgresQuery,
} from "../server/postgres-storage.ts";
import {
	getRecord as _getRecord,
	ingestRecord,
	queryRecords,
} from "../server/records.ts";
import {
	declaredRelationKeyIndexes,
	RELATION_KEY_INDEX_NAME_PATTERN,
	relationKeyIndexName,
} from "../server/relation-key-index-declarations.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { inBatches } from "./helpers/in-batches.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const scope = systemScope("test: build the declared indexes");
const GIB = 1024 ** 3;

test("relation-key index status retries one fresh catalog statement after a concurrent drop", async () => {
	const declared = declaredRelationKeyIndexes([
		{ streams: [{ relationships: [{ foreign_key: "parent_id" }] }] },
	]);
	assert.equal(declared.length, 1);
	const dropRace = Object.assign(
		new Error("cache lookup failed for attribute 3 of relation 20036"),
		{ code: "XX000" },
	);
	const otherError = Object.assign(new Error("another internal error"), { code: "XX000" });
	for (const [errors, expected] of [
		[[dropRace], undefined],
		[[dropRace, dropRace], dropRace],
		[[otherError], otherError],
	] as const) {
		let reads = 0;
		const session = {
			async query(sql: string) {
				assert.match(sql, /pg_get_indexdef/);
				const error = errors[reads++];
				if (error) throw error;
				return { rows: [] };
			},
		} as unknown as Parameters<typeof readRelationKeyIndexStatuses>[0];
		const statuses = readRelationKeyIndexStatuses(session, declared);
		if (expected) {
			await assert.rejects(statuses, (error) => error === expected);
		} else {
			assert.deepEqual(await statuses, [{ index: declared[0], state: "missing" }]);
		}
		assert.equal(reads, errors[0] === dropRace ? 2 : 1);
	}
});

test("declaredRelationKeyIndexes lists each declared foreign key once, in a stable order, and only plain identifiers", () => {
	const declared = declaredRelationKeyIndexes([
		{
			streams: [
				{
					relationships: [
						{ foreign_key: "message_id" },
						{ foreign_key: "account_id" },
						{ foreign_key: "" },
						{ foreign_key: "o'brien" },
						{ foreign_key: "a-b" },
						{ foreign_key: "1st" },
						{ foreign_key: "x".repeat(64) },
						{ foreign_key: 7 },
						{},
					],
				},
				{ relationships: undefined },
			],
		},
		{ streams: [{ relationships: [{ foreign_key: "message_id" }] }] },
		{},
		null,
	]);
	assert.deepEqual(
		declared.map((index) => index.field),
		["account_id", "message_id"],
	);
});

test("relationKeyIndexName is a bounded identifier of one fixed shape, and differs per field", () => {
	const fields = [
		"message_id",
		"Message_ID",
		"message__id",
		"messageid",
		"a".repeat(63),
		`${"a".repeat(25)}x`,
		`${"a".repeat(25)}y`,
		"_",
		"ünï",
	];
	const names = fields.map(relationKeyIndexName);
	const shape = new RegExp(RELATION_KEY_INDEX_NAME_PATTERN);
	for (const name of names) {
		assert.match(name, shape);
		assert.ok(name.length <= 63, `${name} is ${name.length} characters`);
	}
	assert.equal(
		new Set(names).size,
		fields.length,
		"fields that share a slug still get different names",
	);
	assert.equal(
		relationKeyIndexName("message_id"),
		relationKeyIndexName("message_id"),
	);
	for (const other of [
		"idx_records_relkey_",
		"idxXrecordsXrelkeyXmessage_id_0123456789abcdef",
		"idx_records_relkey_message_id_0123456789abcdeg",
		"idx_records_relkey_message_id_0123456789abcdef_extra",
		"idx_records_relkey_HAS_UPPER_0123456789abcdef",
	]) {
		assert.doesNotMatch(other, shape);
	}
});

test("the space estimate follows the key widths and the row count, not the heap", () => {
	const MIB = 1024 ** 2;
	// A narrow key over a million rows: the index is tens of MiB, so the 1 GiB floor is what is required.
	const narrow = estimateRelationKeyIndexSpace({
		keyBytes: 60,
		maintenanceWorkMemBytes: 64 * MIB,
		matchedInSample: 1000,
		rows: 1_000_000,
		sampledRows: 1000,
	});
	assert.equal(narrow.matchedRows, 1_000_000);
	assert.ok(narrow.indexBytes > 80 * MIB && narrow.indexBytes < 100 * MIB, String(narrow.indexBytes));
	assert.equal(narrow.requiredFreeBytes, GIB);
	// The same row count with 1,500-byte keys (a field read out of a body): the index alone is well over a GiB.
	const wide = estimateRelationKeyIndexSpace({
		keyBytes: 1500,
		maintenanceWorkMemBytes: 64 * MIB,
		matchedInSample: 1000,
		rows: 1_000_000,
		sampledRows: 1000,
	});
	assert.ok(wide.indexBytes > 1.5 * GIB, String(wide.indexBytes));
	assert.equal(wide.spillBytes, wide.indexBytes, "the sort spills about the index's size again");
	assert.ok(wide.requiredFreeBytes > 3.5 * GIB, String(wide.requiredFreeBytes));
	// A sort that fits in maintenance_work_mem does not spill.
	const held = estimateRelationKeyIndexSpace({
		keyBytes: 60,
		maintenanceWorkMemBytes: 1024 * MIB,
		matchedInSample: 1000,
		rows: 1_000_000,
		sampledRows: 1000,
	});
	assert.equal(held.spillBytes, 0);
	// Only rows that carry the field are indexed (the index is partial).
	const partial = estimateRelationKeyIndexSpace({
		keyBytes: 60,
		maintenanceWorkMemBytes: 64 * MIB,
		matchedInSample: 100,
		rows: 1_000_000,
		sampledRows: 1000,
	});
	assert.equal(partial.matchedRows, 100_000);
	assert.equal(estimateRelationKeyIndexSpace({
		keyBytes: 60,
		maintenanceWorkMemBytes: 64 * MIB,
		matchedInSample: 0,
		rows: 1_000_000,
		sampledRows: 1000,
	}).indexBytes, 0);
});

test("with few matching rows in the sample the estimate takes the widest key and an upper bound, not a lucky average", () => {
	// 5 matches in a sample of 20,000, a 100-byte average but one 1,500-byte key, over 50 million rows.
	const few = estimateRelationKeyIndexSpace({
		keyBytes: 150,
		keyBytesMax: 1550,
		maintenanceWorkMemBytes: 64 * 1024 ** 2,
		matchedInSample: 5,
		rows: 50_000_000,
		sampledRows: 20_000,
	});
	assert.equal(few.keyBytes, 1550, "the largest width seen, not the average");
	assert.equal(few.matchedRows, 37_500, "5 + 3 * sqrt(5) + 3 rounded up, over 20,000, of 50 million");
	// Thirty or more matches: the average and the measured share stand.
	const enough = estimateRelationKeyIndexSpace({
		keyBytes: 150,
		keyBytesMax: 1550,
		maintenanceWorkMemBytes: 64 * 1024 ** 2,
		matchedInSample: SPACE_ESTIMATE_MIN_MATCHES,
		rows: 50_000_000,
		sampledRows: 20_000,
	});
	assert.equal(enough.keyBytes, 150);
	assert.equal(enough.matchedRows, 75_000);
});

/** A session that answers the estimate's statements from a script, so each branch of the estimate is exercised without a database. */
function scriptedEstimateSession(script: {
	/** What the one probe scan says for each field: found a row, none, or the scan times out. */
	probe: ("found" | "none")[] | "timeout";
	/** Matches in the sample for each field. */
	matchedInSample: number[];
	rows?: number;
}) {
	const statements: string[] = [];
	return {
		session: {
			async query(text: string) {
				statements.push(text);
				if (/pg_class/.test(text)) {
					return { rowCount: 1, rows: [{ tuples: script.rows ?? 1_000_000 }] };
				}
				if (/pg_settings/.test(text)) {
					return { rowCount: 1, rows: [{ bytes: String(64 * 1024 ** 2) }] };
				}
				if (/TABLESAMPLE/.test(text)) {
					const row: Record<string, number> = { sampled: 20_000, w_instance: 40, w_stream: 10 };
					script.matchedInSample.forEach((matched, position) => {
						row[`m${position}`] = matched;
						row[`w${position}`] = 100;
						row[`x${position}`] = 1500;
					});
					return { rowCount: 1, rows: [row] };
				}
				if (/bool_or/.test(text)) {
					if (script.probe === "timeout") {
						throw new Error("canceling statement due to statement timeout");
					}
					const row: Record<string, boolean> = {};
					script.probe.forEach((found, position) => {
						row[`f${position}`] = found === "found";
					});
					return { rowCount: 1, rows: [row] };
				}
				return { rowCount: 0, rows: [] };
			},
		},
		statements,
	};
}

const scriptedIndexes = (count: number) =>
	Array.from({ length: count }, (_, position) => ({
		field: `field_${position}`,
		name: `idx_records_relkey_field_${position}_0123456789abcdef`,
	}));

test("every field with no match in the sample is checked by one scan under one deadline", async () => {
	const indexes = scriptedIndexes(6);
	const { session, statements } = scriptedEstimateSession({
		matchedInSample: [0, 0, 0, 0, 0, 0],
		probe: ["found", "none", "none", "found", "none", "none"],
	});
	const space = await readRelationKeyIndexSpaceEstimates(
		session as never,
		indexes,
		500 * 1024 ** 2,
		scope,
	);
	const probes = statements.filter((statement) => /bool_or/.test(statement));
	assert.equal(probes.length, 1, "one scan for all six, not one scan each");
	assert.equal(
		statements.filter((statement) => /SET LOCAL statement_timeout/.test(statement)).length,
		2,
		"the sample's deadline and the one probe's deadline, not one per field",
	);
	for (const [position, index] of indexes.entries()) {
		assert.match(probes[0] ?? "", new RegExp(`bool_or\\(e${position} IS NOT NULL\\) AS f${position}`));
		const outcome = space.get(index.name);
		if (position === 0 || position === 3) {
			assert.equal(outcome?.kind, "unknown");
			assert.match(outcome?.kind === "unknown" ? outcome.reason : "", /a check found one/);
			assert.equal(outcome?.kind === "unknown" ? outcome.rowsEstimate : undefined, 1_000_000);
		} else {
			assert.equal(outcome?.kind, "estimated", "proved absent: empty, built on the floor");
		}
	}
	const text = statements.join("\n");
	assert.match(text, /BEGIN[\s\S]*SET LOCAL statement_timeout = '30s'[\s\S]*bool_or[\s\S]*ROLLBACK/);
});

test("a probe that times out is its own outcome, recorded with the row estimate, for every field it covered", async () => {
	const indexes = scriptedIndexes(3);
	const { session } = scriptedEstimateSession({
		matchedInSample: [0, 0, 0],
		probe: "timeout",
		rows: 2_000_000,
	});
	const space = await readRelationKeyIndexSpaceEstimates(session as never, indexes, 500 * 1024 ** 2, scope);
	for (const index of indexes) {
		const outcome = space.get(index.name);
		assert.equal(outcome?.kind, "unknown");
		assert.match(
			outcome?.kind === "unknown" ? outcome.reason : "",
			/could not finish \(canceling statement due to statement timeout\).*when the table's row estimate changes by a quarter/,
		);
		assert.equal(outcome?.kind === "unknown" ? outcome.rowsEstimate : undefined, 2_000_000);
	}
});

test("a restarted build only restores unexpired deferrals for the same declared set", () => {
	const now = 10_000;
	const stored = JSON.parse(JSON.stringify({
		signature: "declared-set",
		fields: [
			{ field: "message_id", rowsEstimate: 1000, nextAtMs: now + 50_000 },
			{ field: "expired", rowsEstimate: 1000, nextAtMs: now },
			{ field: "invalid", rowsEstimate: -1, nextAtMs: now + 50_000 },
		],
	})) as { signature: string; fields: unknown };
	const restored = relationKeyIndexes.relationKeyProbeMemoryForRestart(stored, "declared-set", now);
	assert.deepEqual([...restored.keys()], ["message_id"]);
	const rows = restored.get("message_id")?.rowsEstimate;
	assert.ok(rows);
	assert.equal(rowsChangedMaterially(rows, 1249), false);
	assert.equal(rowsChangedMaterially(rows, 1250), true);
	assert.equal(relationKeyIndexes.relationKeyProbeMemoryForRestart(stored, "changed-set", now).size, 0);
	assert.equal(relationKeyIndexes.relationKeyProbeMemoryForRestart(stored, "declared-set", now + 50_000).size, 0);
});

test("a field whose proof could not be settled is not scanned again until the row estimate moves by a quarter", async () => {
	const indexes = scriptedIndexes(2);
	const run = async (unproven: Map<string, number> | undefined, rows: number) => {
		const { session, statements } = scriptedEstimateSession({
			matchedInSample: [0, 0],
			probe: ["none", "none"],
			rows,
		});
		const space = await readRelationKeyIndexSpaceEstimates(
			session as never,
			indexes,
			500 * 1024 ** 2,
			scope,
			unproven ? { unproven } : {},
		);
		return { probes: statements.filter((statement) => /bool_or/.test(statement)), space };
	};
	// An operator's run has no memory: it scans.
	const operator = await run(undefined, 1_000_000);
	assert.equal(operator.probes.length, 1);
	// The same table: field_0 is remembered and left alone; only field_1 is scanned for.
	const same = await run(new Map([["field_0", 1_000_000]]), 1_050_000);
	assert.equal(same.probes.length, 1);
	assert.match(same.probes[0] ?? "", /AS f0/);
	assert.doesNotMatch(same.probes[0] ?? "", /AS f1/, "one field, one expression");
	const kept = same.space.get(indexes[0]?.name ?? "");
	assert.equal(kept?.kind, "unknown");
	assert.equal(kept?.kind === "unknown" ? kept.rowsEstimate : undefined, 1_000_000, "the basis stays the first attempt's, so slow growth adds up");
	assert.match(kept?.kind === "unknown" ? kept.reason : "", /an earlier check could not settle it.*not checked again/);
	// Every field remembered and the table unchanged: no scan at all.
	const loaded = relationKeyIndexes.relationKeyProbeMemoryForRestart(
		JSON.parse(JSON.stringify({
			signature: "same-declared-set",
			fields: ["field_0", "field_1"].map((field) => ({ field, rowsEstimate: 1_000_000, nextAtMs: 20_000 })),
		})),
		"same-declared-set",
		10_000,
	);
	const restarted = new Map([...loaded].map(([field, entry]) => [field, entry.rowsEstimate]));
	const quiet = await run(restarted, 1_100_000);
	assert.equal(quiet.probes.length, 0);
	// The table moved by a quarter (up or down): scanned again.
	assert.equal((await run(new Map([["field_0", 1_000_000], ["field_1", 1_000_000]]), 1_250_000)).probes.length, 1);
	assert.equal((await run(new Map([["field_0", 1_000_000], ["field_1", 1_000_000]]), 700_000)).probes.length, 1);
	assert.equal(rowsChangedMaterially(1_000_000, 1_249_999), false);
	assert.equal(rowsChangedMaterially(1_000_000, 1_250_000), true);
});

function diagnosticsWith(report: RelationKeyIndexReport | null) {
	return buildDeploymentDiagnostics({
		backend: null,
		db: null,
		dbPath: "postgres",
		env: {},
		indexState: null,
		manifests: [],
		postgresRelationKeyIndexReport: report,
	});
}

const MISSING_ONE: RelationKeyIndexReport["missing"] = [
	{
		field: "message_id",
		index_name: relationKeyIndexName("message_id"),
		state: "missing",
	},
];

function maintenance(
	overrides: Partial<NonNullable<RelationKeyIndexReport["maintenance"]>>,
): NonNullable<RelationKeyIndexReport["maintenance"]> {
	return {
		built: [],
		failed: [],
		finished_at: "2026-12-04T00:00:00Z",
		retry: { attempt: 0, max_attempts: 8, next_attempt_at: null, state: "none" },
		skipped: [],
		state: "settled",
		trigger: "start",
		...overrides,
	};
}

test("a resume that throws after the retries ran out is paced like one that skipped, and the receipt says when it looks again", async (t) => {
	// A fake clock and a fake build: no database is involved, only the maintainer's bookkeeping.
	const start = Date.parse("2026-12-04T00:00:00Z");
	t.mock.timers.enable({ apis: ["Date"], now: start });
	const MINUTE = 60_000;
	let calls = 0;
	let mode: "skip" | "throw" = "skip";
	const fakeBuild = async () => {
		calls += 1;
		if (mode === "throw") {
			throw new Error("connect ECONNREFUSED");
		}
		return {
			built: [],
			declared: [],
			exitCode: 2,
			failed: [],
			skipped: [{ field: null, reason: "low disk", retryable: true }],
		};
	};
	resetRelationKeyIndexMaintenanceReceipt();
	const maintainer = createPostgresRelationKeyIndexMaintainer({
		build: fakeBuild as unknown as typeof buildPostgresRelationKeyIndexes,
		scope,
		databaseUrl: "postgres://unused",
		listDeclared: async () => [],
		log: () => undefined,
		resumeAfterMs: 30 * MINUTE,
		retryDelaysMs: [],
	});
	const at = (minutes: number) =>
		new Date(start + minutes * MINUTE).toISOString();
	try {
		await maintainer.runAfterStart();
		assert.equal(calls, 1);
		const skipped = readRelationKeyIndexMaintenanceReceipt();
		assert.equal(skipped?.retry.state, "exhausted");
		assert.equal(skipped?.retry.next_attempt_at, at(30), "the receipt says when it looks again");

		// The periodic check runs every five minutes; nothing happens before the interval is up.
		mode = "throw";
		t.mock.timers.tick(5 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(calls, 1);

		// The resume at 31 minutes throws (the connection could not be made).
		t.mock.timers.tick(26 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(calls, 2);
		const failed = readRelationKeyIndexMaintenanceReceipt();
		assert.match(failed?.failed[0]?.error ?? "", /ECONNREFUSED/);
		assert.equal(failed?.retry.state, "exhausted", "still owed, not published as settled");
		assert.equal(failed?.retry.next_attempt_at, at(61));

		// The failure counts as an attempt: the next checks, every five minutes, leave it alone until 30 minutes pass.
		for (const minutes of [36, 41, 46, 51, 56]) {
			t.mock.timers.tick(5 * MINUTE);
			assert.equal(Date.now(), start + minutes * MINUTE);
			await maintainer.checkManifests();
			assert.equal(calls, 2, `no retry at minute ${minutes}`);
		}
		t.mock.timers.tick(5 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(calls, 3, "looked again once the interval was up");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

/**
 * A maintainer over a fake clock, a fake build and a declared set the test controls: no database, only the bookkeeping
 * of what is built, what was attempted and when it may be tried again.
 */
function fakeClockMaintainer(
	t: { mock: { timers: { enable(options: { apis: ["Date"]; now: number }): void } } },
	{ rowEstimateTimeoutMs = 40 }: { rowEstimateTimeoutMs?: number } = {},
) {
	const start = Date.parse("2026-12-04T00:00:00Z");
	t.mock.timers.enable({ apis: ["Date"], now: start });
	const state = {
		calls: 0,
		declared: ["a"] as string[],
		listFails: false,
		mode: "ok" as "ok" | "throw" | "catalog" | "skip" | "unproven" | "failAndSkip" | "failOnly" | "deadline" | "lock",
		rows: 1_000_000,
		unprovenSeen: [] as (ReadonlyMap<string, number> | undefined)[],
		deadlineFirstMs: 600_000,
		deadlinesSeen: [] as (number | undefined)[],
		/** The deadlines the last pass was given, by index name. */
		lastDeadlines: undefined as ReadonlyMap<string, number> | undefined,
		/** Appended to every index name: a changed suffix is a changed definition (a new intent). */
		suffix: "",
		/** The fields that "unproven" mode leaves unsettled. */
		unprovenFields: ["a"] as string[],
		rowsFail: false,
		/** The row-estimate reader never settles (until `releaseRows` is called). */
		rowsHang: false,
		rowReads: 0,
		/** Replaces the fake reader (a reader that goes through a real transaction on a fake pool). */
		readRowEstimate: null as null | (() => Promise<number | null>),
		releaseRows: () => undefined as void,
	};
	const indexes = (fields: string[]) =>
		fields.map((field) => ({ field, name: `${field}${state.suffix}` }));
	const fakeBuild = async (options?: { deadlinesMs?: ReadonlyMap<string, number>; unproven?: ReadonlyMap<string, number> }) => {
		state.calls += 1;
		state.unprovenSeen.push(options?.unproven);
		state.lastDeadlines = options?.deadlinesMs;
		state.deadlinesSeen.push(options?.deadlinesMs?.get(`a${state.suffix}`));
		if (state.mode === "deadline") {
			// The build ran past the deadline it was given (its own default on the first pass).
			return {
				built: [],
				declared: indexes(state.declared),
				exitCode: 2,
				failed: [],
				skipped: [
					{
						deadlineMs: options?.deadlinesMs?.get(`a${state.suffix}`) ?? state.deadlineFirstMs,
						field: "a",
						reason: "the build ran past its deadline",
						retryable: true,
					},
				],
			};
		}
		if (state.mode === "lock") {
			// Open transactions would not let the build start: nothing was learned about how long the build takes.
			return {
				built: [],
				declared: indexes(state.declared),
				exitCode: 2,
				failed: [],
				skipped: [{ field: "a", reason: "waited for open transactions", retryable: true }],
			};
		}
		if (state.mode === "throw") {
			throw new Error("connect ECONNREFUSED");
		}
		if (state.mode === "unproven") {
			// An index that could not be proved empty: not a skip that clears by waiting.
			return {
				built: [],
				declared: indexes(state.declared),
				exitCode: 2,
				failed: [],
				skipped: state.unprovenFields.map((field) => ({
					field,
					reason: "a check could not settle it",
					retryable: false,
					rowsEstimate: state.rows,
				})),
			};
		}
		if (state.mode === "failAndSkip") {
			// Index a fails to build; index b is skipped for low disk, which clears by itself.
			return {
				built: [],
				declared: indexes(state.declared),
				exitCode: 2,
				failed: [{ error: "index a could not be built", field: "a" }],
				skipped: [{ field: "b", reason: "not enough free space", retryable: true }],
			};
		}
		if (state.mode === "failOnly") {
			return {
				built: [],
				declared: indexes(state.declared),
				exitCode: 1,
				failed: [{ error: "index a could not be built", field: "a" }],
				skipped: [],
			};
		}
		if (state.mode === "skip") {
			return {
				built: [],
				declared: indexes(state.declared),
				exitCode: 2,
				failed: [],
				skipped: [{ field: "a", reason: "not enough free space", retryable: true }],
			};
		}
		if (state.mode === "catalog") {
			// What the build returns when its own catalog read fails: it never got as far as declaring anything.
			return { built: [], declared: [], exitCode: 1, failed: [], skipped: [] };
		}
		return {
			built: [...state.declared],
			declared: indexes(state.declared),
			exitCode: 0,
			failed: [],
			skipped: [],
		};
	};
	resetRelationKeyIndexMaintenanceReceipt();
	const maintainer = createPostgresRelationKeyIndexMaintainer({
		build: fakeBuild as unknown as typeof buildPostgresRelationKeyIndexes,
		scope,
		databaseUrl: "postgres://unused",
		listDeclared: async () => {
			if (state.listFails) {
				throw new Error("catalog read failed");
			}
			return indexes(state.declared);
		},
		log: () => undefined,
		readRowEstimate: async () => {
			if (state.readRowEstimate) {
				return state.readRowEstimate();
			}
			state.rowReads += 1;
			if (state.rowsFail) {
				throw new Error("row estimate unavailable");
			}
			if (state.rowsHang) {
				return new Promise<number>((resolve) => {
					state.releaseRows = () => resolve(state.rows);
				});
			}
			return state.rows;
		},
		rowEstimateTimeoutMs,
		resumeAfterMs: 30 * 60_000,
		retryDelaysMs: [],
	});
	return { maintainer, start, state };
}

test("A built, then B is declared and its first build throws: later polls wait the interval instead of retrying at once", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		await maintainer.runAfterStart();
		assert.equal(state.calls, 1);
		await maintainer.checkManifests();
		assert.equal(state.calls, 1, "nothing is owed");

		// The manifests change to B and the build throws before it returns anything.
		state.declared = ["a", "b"];
		state.mode = "throw";
		await maintainer.checkManifests();
		assert.equal(state.calls, 2, "a new declared set is tried at once");
		const failed = readRelationKeyIndexMaintenanceReceipt();
		assert.match(failed?.failed[0]?.error ?? "", /ECONNREFUSED/);
		assert.equal(failed?.retry.state, "exhausted");

		// The set did not change again, so the five-minute polls leave it alone until the interval is up.
		for (let minutes = 5; minutes < 30; minutes += 5) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
			assert.equal(state.calls, 2, `no retry at minute ${minutes}`);
		}
		t.mock.timers.tick(5 * MINUTE);
		state.mode = "ok";
		await maintainer.checkManifests();
		assert.equal(state.calls, 3, "tried again once 30 minutes had passed");
		await maintainer.checkManifests();
		assert.equal(state.calls, 3, "built: nothing is owed");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a build whose catalog read fails still counts as an attempt of the declared set: later polls wait the interval", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		await maintainer.runAfterStart();
		state.declared = ["a", "b"];
		state.mode = "catalog";
		await maintainer.checkManifests();
		assert.equal(state.calls, 2, "a new declared set is tried at once");
		for (let minutes = 5; minutes < 30; minutes += 5) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
			assert.equal(state.calls, 2, `no retry at minute ${minutes}`);
		}
		state.mode = "ok";
		t.mock.timers.tick(5 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, 3, "tried again once 30 minutes had passed");
		assert.deepEqual(readRelationKeyIndexMaintenanceReceipt()?.built, ["a", "b"]);
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("both catalog reads fail at the first pass: the set is unread, so the next polls wait the interval instead of treating the recovered set as new", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.listFails = true;
		state.mode = "catalog";
		await maintainer.runAfterStart();
		assert.equal(state.calls, 1);
		// The catalog recovers and shows the real set.
		state.listFails = false;
		for (let minutes = 5; minutes < 30; minutes += 5) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
			assert.equal(state.calls, 1, `no retry at minute ${minutes}`);
		}
		state.mode = "ok";
		t.mock.timers.tick(5 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, 2, "tried again once 30 minutes had passed");
		assert.deepEqual(readRelationKeyIndexMaintenanceReceipt()?.built, ["a"]);
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("an index skipped for low disk is retried although another index failed in the same pass", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.declared = ["a", "b"];
		state.mode = "failAndSkip";
		await maintainer.runAfterStart();
		assert.equal(state.calls, 1);
		assert.equal(
			readRelationKeyIndexMaintenanceReceipt()?.retry.state,
			"exhausted",
			"the periodic check will look again: the skip can clear once disk is freed",
		);
		for (let minutes = 5; minutes < 30; minutes += 5) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
			assert.equal(state.calls, 1, `not before the interval, at minute ${minutes}`);
		}
		t.mock.timers.tick(5 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, 2, "retried after the interval, with no manifest change");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a failure of one index with nothing else owed is not retried until the declared set changes", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "failOnly";
		await maintainer.runAfterStart();
		for (let minutes = 5; minutes <= 90; minutes += 5) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
		}
		assert.equal(state.calls, 1, "a failure alone does not clear by waiting");
		state.declared = ["a", "b"];
		await maintainer.checkManifests();
		assert.equal(state.calls, 2);
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("the background deadline is scaled to the whole relation, so a table of TOAST with a small heap is not held to the floor", () => {
	const GIB_ = 1024 ** 3;
	const floor = defaultRelationKeyIndexDeadlineMs({ heapBytes: GIB_, totalBytes: 2 * GIB_ });
	assert.equal(floor, 10 * 60_000, "a small table gets the floor");
	// A 1 GiB heap whose bodies sit in 199 GiB of TOAST: the build reads all of it. At 25 MiB/s, 200 GiB is 8,192 s.
	const toasted = defaultRelationKeyIndexDeadlineMs({ heapBytes: GIB_, totalBytes: 200 * GIB_ });
	assert.equal(toasted, Math.ceil((200 * GIB_) / (25 * 1024 ** 2)) * 1000);
	assert.ok(toasted > 2 * 60 * 60_000, "far past the floor");
	// The largest a background deadline can be is one day, whatever the table's size: the same cap as for a retry.
	const TIB = 1024 ** 4;
	assert.equal(
		defaultRelationKeyIndexDeadlineMs({ heapBytes: 4 * TIB, totalBytes: 10 * TIB }),
		24 * 60 * 60_000,
	);
});

test("a skip for a lock keeps the deadline learned for an index; a build, or a changed definition, clears it; another index is not affected", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	const next = async () => {
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
	};
	try {
		state.declared = ["a", "b"];
		state.mode = "deadline";
		await maintainer.runAfterStart();
		assert.equal(state.deadlinesSeen[0], undefined);
		// The build ran past 10 minutes: the next try gives index a twice that.
		state.mode = "lock";
		await next();
		assert.equal(state.deadlinesSeen[1], 1_200_000);
		state.mode = "deadline";
		await next();
		assert.equal(state.deadlinesSeen[2], 1_200_000, "a skip for a lock between two deadline skips did not clear it");
		assert.equal(state.lastDeadlines?.get("b"), undefined, "another index keeps its own scaled deadline");
		await next();
		assert.equal(state.deadlinesSeen[3], 2_400_000, "and the doubling goes on from it");
		// A changed definition is another index: it starts from the scaled deadline.
		state.suffix = "-v2";
		await maintainer.checkManifests();
		assert.equal(state.deadlinesSeen.at(-1), undefined);
		// A build that completes clears the learned deadline.
		state.suffix = "";
		state.mode = "deadline";
		await maintainer.checkManifests();
		await next();
		assert.equal(state.deadlinesSeen.at(-1), 1_200_000);
		state.mode = "ok";
		await next();
		state.mode = "deadline";
		state.declared = ["a", "b", "c"];
		await maintainer.checkManifests();
		assert.equal(state.deadlinesSeen.at(-1), undefined, "a built index starts from the scaled deadline if it is ever built again");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a deadline skip is retried with a longer deadline each time, never recorded as permanent", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "deadline";
		await maintainer.runAfterStart();
		assert.equal(state.calls, 1);
		assert.equal(state.deadlinesSeen[0], undefined, "the first pass uses the deadline scaled to the table");
		assert.equal(
			readRelationKeyIndexMaintenanceReceipt()?.retry.state,
			"exhausted",
			"the periodic check will look again: the same deadline is not a reason to give up",
		);
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, 2, "retried with no change to the declared set");
		assert.equal(state.deadlinesSeen[1], 1_200_000, "twice the deadline that was hit");
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, 3);
		assert.equal(state.deadlinesSeen[2], 2_400_000);
		// The growth stops at a day, and the index is still not given up.
		for (let attempt = 0; attempt < 8; attempt += 1) {
			t.mock.timers.tick(30 * MINUTE);
			await maintainer.checkManifests();
		}
		const seen = state.deadlinesSeen.filter((ms): ms is number => ms !== undefined);
		assert.equal(Math.max(...seen), 24 * 60 * 60_000, `capped at a day: ${seen.join(",")}`);
		const callsBefore = state.calls;
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, callsBefore + 1, "still retried at the cap");
		// A pass that builds clears the growth.
		state.mode = "ok";
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
		state.declared = ["a", "b"];
		state.mode = "deadline";
		await maintainer.checkManifests();
		assert.equal(state.deadlinesSeen.at(-1), undefined, "a new pass starts from the scaled deadline again");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("the space sample is sized from the row count so that its row limit rarely applies", () => {
	const percentOf = relationKeyIndexes.relationKeyIndexSamplePercent;
	const PAGE = 8192;
	// 100 rows a page: 512 pages would be 51,200 rows, past the 30,000 limit: sample fewer pages, at most half the limit.
	const narrow = percentOf({ heapBytes: 100_000 * PAGE, tuples: 10_000_000 });
	assert.ok((10_000_000 * narrow) / 100 <= 15_000 * 1.001, `expected rows ${(10_000_000 * narrow) / 100}`);
	assert.ok(narrow > 0);
	// 2 rows a page (wide rows): 512 pages is 1,024 rows, so the page count stands.
	const wide = percentOf({ heapBytes: 100_000 * PAGE, tuples: 200_000 });
	assert.ok(Math.abs(wide - (512 / 100_000) * 100) < 1e-9, `${wide}`);
	// A small table is read whole.
	assert.equal(percentOf({ heapBytes: 10 * PAGE, tuples: 1000 }), 100);
	// An explicit page count (a test seam) is honoured as given.
	assert.ok(Math.abs(percentOf({ heapBytes: 100_000 * PAGE, pages: 50, tuples: 10_000_000 }) - 0.05) < 1e-9);
});

test("an index that could not be proved empty is not retried by short waits: a moved row estimate, a changed set, an operator run, or the slow re-check tries it again", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "unproven";
		await maintainer.runAfterStart();
		assert.equal(state.calls, 1);
		assert.equal(readRelationKeyIndexMaintenanceReceipt()?.retry.state, "none", "not a retry that waiting clears");
		// Under the slow re-check's first hour, with the table unchanged: no pass at all, not even a quick one.
		for (let minutes = 5; minutes <= 50; minutes += 5) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
		}
		assert.equal(state.calls, 1, "an unchanged estimate is not retried by a short wait");
		// A drift under a quarter does not move it either.
		state.rows = 1_200_000;
		await maintainer.checkManifests();
		assert.equal(state.calls, 1);
		// A quarter or more does, once, and the pass is told what was already settled so it does not scan for it again.
		state.rows = 1_250_000;
		await maintainer.checkManifests();
		assert.equal(state.calls, 2, "the table moved by a quarter");
		assert.deepEqual([...(state.unprovenSeen[1] ?? [])], [["a", 1_000_000]], "the second pass was handed the first's unsettled field and its basis");
		// The new attempt is the basis now: the same table is left alone again.
		await maintainer.checkManifests();
		assert.equal(state.calls, 3 - 1, "unchanged again: no pass");
		// A changed declared set is built at once.
		state.declared = ["a", "b"];
		await maintainer.checkManifests();
		assert.equal(state.calls, 3, "a changed declared set tries again");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("an index that could not be proved empty is re-checked on a slow backoff even when the row count stays flat: an hour, doubling, a day at most", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	const HOUR = 60 * MINUTE;
	const passes: number[] = [];
	try {
		state.mode = "unproven";
		await maintainer.runAfterStart();
		passes.push(Date.now());
		let seen = state.calls;
		// Nine days of five-minute checks with the same row count.
		for (let step = 0; step < 9 * 24 * 12; step += 1) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
			if (state.calls !== seen) {
				seen = state.calls;
				passes.push(Date.now());
			}
		}
		const gaps = passes.slice(1).map((at, i) => at - (passes[i] ?? at));
		const wanted = [1, 2, 4, 8, 16, 24, 24, 24].map((hours) => hours * HOUR);
		assert.ok(gaps.length >= wanted.length, `re-checked ${gaps.length} times: ${gaps.map((g) => g / HOUR).join(",")} h`);
		for (const [i, want] of wanted.entries()) {
			assert.ok(
				gaps[i] !== undefined && gaps[i] >= want && gaps[i] < want + 5 * MINUTE + 1,
				`gap ${i} is ${(gaps[i] ?? 0) / HOUR} h, wanted ${want / HOUR} h: ${gaps.map((g) => g / HOUR).join(",")}`,
			);
		}
		// A due re-check scans again: it is not handed what the last pass left unsettled, which would answer without looking.
		assert.equal(state.unprovenSeen[1]?.size, 0);
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("each unproven index has its own re-check backoff: a newer one gets its first look an hour after it became unproven, and an older one keeps its gap", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	const HOUR = 60 * MINUTE;
	const calls: { at: number; handed: string[] }[] = [];
	let seen = 0;
	const watch = () => {
		while (seen < state.calls) {
			calls.push({ at: Date.now(), handed: [...(state.unprovenSeen[seen]?.keys() ?? [])] });
			seen += 1;
		}
	};
	try {
		state.mode = "unproven";
		state.declared = ["a"];
		state.unprovenFields = ["a"];
		await maintainer.runAfterStart();
		watch();
		// 40 hours: a's looks are at 1, 3, 7, 15 and 31 hours, and its wait has reached the day.
		for (let step = 0; step < 40 * 12; step += 1) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
			watch();
		}
		// b becomes unproven (a pass that something else starts finds it).
		state.declared = ["a", "b"];
		state.unprovenFields = ["a", "b"];
		const bAt = Date.now();
		await maintainer.checkManifests();
		watch();
		for (let step = 0; step < 60 * 12; step += 1) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
			watch();
		}
		const looks = (field: string, from: number) =>
			calls.filter((entry, i) => i >= 1 && entry.at > from && !entry.handed.includes(field));
		// b: its first look is an hour after it became unproven, not when a's day-long clock runs out.
		const firstB = looks("b", bAt)[0];
		assert.ok(firstB, "b was never looked at again");
		assert.ok(
			firstB.at - bAt >= HOUR && firstB.at - bAt <= HOUR + 5 * MINUTE,
			`b's first look came ${(firstB.at - bAt) / HOUR} h after it became unproven`,
		);
		assert.ok(firstB.handed.includes("a"), "a was not due, so it was not scanned again with b");
		// a: gaps of 1, 2, 4, 8, 16 hours, then the day it had reached, whatever b does.
		const aLooks = looks("a", 0).map((entry) => entry.at);
		const gaps = aLooks.map((at, i) => at - (i === 0 ? calls[0]?.at ?? 0 : (aLooks[i - 1] ?? 0)));
		const wanted = [1, 2, 4, 8, 16, 24, 24].map((hours) => hours * HOUR);
		for (const [i, want] of wanted.entries()) {
			assert.ok(
				gaps[i] !== undefined && gaps[i] >= want && gaps[i] <= want + 5 * MINUTE,
				`a's gap ${i} is ${(gaps[i] ?? 0) / HOUR} h, wanted ${want / HOUR} h: ${gaps.map((g) => g / HOUR).join(",")}`,
			);
		}
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a due re-check joins a pass that something else starts, and does not wait on the row-estimate read", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "unproven";
		state.unprovenFields = ["a"];
		await maintainer.runAfterStart();
		// Fifty-five minutes on, the table has moved by more than a quarter: the pass that starts for that is not yet due.
		t.mock.timers.tick(55 * MINUTE);
		state.rows = 2_000_000;
		await maintainer.checkManifests();
		assert.equal(state.calls, 2);
		assert.deepEqual([...(state.unprovenSeen[1] ?? [])], [["a", 1_000_000]], "not due yet: not scanned again");
		// Another fifteen minutes: a's hour is up, and the same pass that a moved table starts carries it.
		t.mock.timers.tick(15 * MINUTE);
		state.rows = 4_000_000;
		await maintainer.checkManifests();
		assert.equal(state.calls, 3);
		assert.equal(state.unprovenSeen[2]?.size, 0, "due: scanned again by the pass the row change started");
		// With the row-estimate read failing, a due look still happens.
		state.rowsFail = true;
		t.mock.timers.tick(2 * 60 * MINUTE + 5 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, 4, "a due time does not depend on a successful row-estimate read");
		assert.equal(state.unprovenSeen[3]?.size, 0);
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

/** Settles with `work`, or rejects when it has not settled within `limitMs`: a check that must not hang. */
async function settlesWithin<T>(label: string, work: Promise<T>, limitMs: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`${label}: still waiting after ${limitMs} ms`)), limitMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

test("a due re-check runs although the row-estimate reader never settles, in one pass", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "unproven";
		state.unprovenFields = ["a"];
		await maintainer.runAfterStart();
		t.mock.timers.tick(61 * MINUTE);
		state.rowsHang = true;
		await settlesWithin("the manifest check", maintainer.checkManifests(), 2000);
		assert.equal(state.calls, 2, "one pass, for the due look");
		assert.equal(state.unprovenSeen[1]?.size, 0, "and it scanned the due field again");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a row-estimate reader that never settles is given up on, so the manifest check returns", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "unproven";
		state.unprovenFields = ["a"];
		await maintainer.runAfterStart();
		t.mock.timers.tick(10 * MINUTE);
		state.rowsHang = true;
		await settlesWithin("the manifest check", maintainer.checkManifests(), 2000);
		assert.equal(state.calls, 1, "nothing was due and no row estimate was read: no pass");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a row-estimate reader that never settles is started once, however many checks run, and a stop leaves nothing waiting on it", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "unproven";
		state.unprovenFields = ["a"];
		await maintainer.runAfterStart();
		t.mock.timers.tick(5 * MINUTE);
		state.rowsHang = true;
		for (let check = 0; check < 12; check += 1) {
			await settlesWithin("the manifest check", maintainer.checkManifests(), 2000);
		}
		assert.equal(state.rowReads, 1, "every check started another read while the first was still out");
		assert.equal(state.calls, 1);
		// When it finally answers, the next check reads again.
		state.rowsHang = false;
		state.releaseRows();
		await new Promise<void>((resolve) => setImmediate(resolve));
		await settlesWithin("the manifest check", maintainer.checkManifests(), 2000);
		assert.equal(state.rowReads, 2);
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a stop does not leave a manifest check waiting on a reader that never settles", async (t) => {
	const longWaitMs = 60_000;
	const { maintainer, state } = fakeClockMaintainer(t, { rowEstimateTimeoutMs: longWaitMs });
	try {
		state.mode = "unproven";
		state.unprovenFields = ["a"];
		await maintainer.runAfterStart();
		state.rowsHang = true;
		const waiting = maintainer.checkManifests();
		await Promise.resolve();
		await maintainer.stop();
		await settlesWithin("the manifest check after a stop", waiting, 2000);
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

/** A pool whose connection records what is done to it; `hang` names a step that never settles, `fail` one that rejects. */
function fakeTransactionPool(options: { hang?: string; fail?: string } = {}) {
	const events: string[] = [];
	const pending: (() => void)[] = [];
	const classify = (text: string) =>
		/^BEGIN/u.test(text)
			? "begin"
			: /^SET LOCAL/u.test(text)
				? "set"
				: /^COMMIT/u.test(text)
					? "commit"
					: /^ROLLBACK/u.test(text)
						? "rollback"
						: "other";
	const client = {
		async query(text: string) {
			const step = classify(text);
			events.push(step);
			if (options.hang === step) {
				await new Promise<void>((resolve) => pending.push(resolve));
			}
			if (options.fail === step) {
				throw new Error(`${step} rejected`);
			}
			return { rowCount: 1, rows: [{ tuples: 42 }] };
		},
		release(destroy?: boolean | Error) {
			events.push(destroy ? "release:destroyed" : "release");
		},
	};
	const pool = {
		connect() {
			events.push("connect");
			if (options.hang !== "acquire") {
				return Promise.resolve(client);
			}
			return new Promise<typeof client>((resolve) => {
				pending.push(() => resolve(client));
			});
		},
	};
	return { events, pool, finishHungWork: () => pending.splice(0).forEach((resolve) => resolve()) };
}

/** Yields to the event loop until `condition` holds. */
async function waitUntil(condition: () => boolean): Promise<void> {
	while (!condition()) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

const TRANSACTION_BOUNDS = { phaseTimeoutMs: 40, statementTimeoutMs: 1000 };
const workThatFails = async () => {
	throw new Error("the work failed");
};

test("a transaction without bounds behaves as it always did: commit and release, or roll back and release", async () => {
	const ok = fakeTransactionPool();
	assert.equal(await runPostgresTransaction(ok.pool, async () => "value"), "value");
	assert.deepEqual(ok.events, ["connect", "begin", "commit", "release"]);
	const failing = fakeTransactionPool({ fail: "rollback" });
	await assert.rejects(runPostgresTransaction(failing.pool, workThatFails), /the work failed/u);
	assert.deepEqual(failing.events, ["connect", "begin", "rollback", "release"]);
});

test("a bounded transaction that works sets its statement timeout and commits", async () => {
	const { events, pool } = fakeTransactionPool();
	assert.equal(await runPostgresTransaction(pool, async () => "value", { bounds: TRANSACTION_BOUNDS }), "value");
	assert.deepEqual(events, ["connect", "begin", "set", "commit", "release"]);
});

test("a rejected ROLLBACK destroys the connection and keeps the original error", async () => {
	const { events, pool } = fakeTransactionPool({ fail: "rollback" });
	await assert.rejects(
		runPostgresTransaction(pool, workThatFails, { bounds: TRANSACTION_BOUNDS }),
		/the work failed/u,
	);
	assert.deepEqual(events.slice(-2), ["rollback", "release:destroyed"]);
	assert.ok(!events.includes("release"), "a connection in an unknown state went back to the pool");
});

test("a ROLLBACK that never settles ends within its bound, destroys the connection and keeps the original error", async () => {
	const { events, finishHungWork, pool } = fakeTransactionPool({ hang: "rollback" });
	await settlesWithin(
		"the bounded transaction",
		assert.rejects(runPostgresTransaction(pool, workThatFails, { bounds: TRANSACTION_BOUNDS }), /the work failed/u),
		2000,
	);
	finishHungWork();
	assert.ok(events.includes("release:destroyed"));
	assert.ok(!events.includes("release"));
});

for (const phase of ["acquire", "begin", "set", "commit"] as const) {
	test(`a ${phase} that never settles ends the transaction within its bound`, async () => {
		const { events, finishHungWork, pool } = fakeTransactionPool({ hang: phase });
		await settlesWithin(
			"the bounded transaction",
			assert.rejects(runPostgresTransaction(pool, async () => "value", { bounds: TRANSACTION_BOUNDS }), /did not finish within/u),
			2000,
		);
		finishHungWork();
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (phase === "acquire") {
			assert.ok(!events.includes("begin"), "a connection that arrived late was used");
			assert.deepEqual(events.slice(-1), ["release"], "a late connection is given straight back");
		} else {
			assert.ok(events.includes("release:destroyed"));
			assert.ok(!events.includes("release"));
		}
	});
}

test("work that never settles ends the transaction within its bound and destroys the connection", async () => {
	const { events, pool } = fakeTransactionPool();
	await settlesWithin(
		"the bounded transaction",
		assert.rejects(
			runPostgresTransaction(pool, () => new Promise<string>(() => undefined), { bounds: TRANSACTION_BOUNDS }),
			/did not finish within/u,
		),
		2000,
	);
	assert.ok(events.includes("release:destroyed"));
	assert.ok(!events.includes("release"));
});

test("the row-estimate read a ROLLBACK that never settles cannot hold the single-flight slot for ever", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const { events, pool } = fakeTransactionPool({ hang: "rollback" });
	state.readRowEstimate = () =>
		runPostgresTransaction(pool, workThatFails, { bounds: TRANSACTION_BOUNDS }).then(() => 1);
	try {
		state.mode = "unproven";
		state.unprovenFields = ["a"];
		await maintainer.runAfterStart();
		for (let check = 0; check < 3; check += 1) {
			await settlesWithin("the manifest check", maintainer.checkManifests(), 2000);
			// The check may give up before the bounded read ends: wait for the read to be over.
			await settlesWithin(
				"the bounded read",
				waitUntil(() => events.filter((event) => event === "release:destroyed").length === check + 1),
				2000,
			);
		}
		assert.equal(events.filter((event) => event === "connect").length, 3, "the slot was never freed");
		assert.equal(events.filter((event) => event === "release:destroyed").length, 3);
		assert.ok(!events.includes("release"));
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a pass that could not read the declared list keeps the unproven fields and their schedules", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "unproven";
		state.unprovenFields = ["a"];
		await maintainer.runAfterStart();
		t.mock.timers.tick(20 * MINUTE);
		// A changed set starts a pass whose catalog read fails: it returns no declaration at all.
		state.declared = ["a", "b"];
		state.mode = "catalog";
		await maintainer.checkManifests();
		assert.equal(state.calls, 2);
		// Thirty minutes on, the failed pass is tried again; the unsettled field and its basis are still known.
		state.mode = "unproven";
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, 3);
		assert.deepEqual([...(state.unprovenSeen[2] ?? [])], [["a", 1_000_000]], "a failed read forgot the unsettled field");
		// Its hour (from the first look) is up at 65 minutes: still due, still seen.
		t.mock.timers.tick(15 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, 4);
		assert.equal(state.unprovenSeen[3]?.size, 0);
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("learned deadlines are dropped whenever the declared list was read, even when it is empty", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "deadline";
		await maintainer.runAfterStart();
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.deadlinesSeen[1], 1_200_000, "learned");
		// The declared list is read and is empty: nothing is declared, so nothing is learned.
		state.declared = [];
		state.mode = "ok";
		await maintainer.checkManifests();
		// The index is declared again later: it starts from the scaled deadline, not an old one.
		state.declared = ["a"];
		state.mode = "deadline";
		await maintainer.checkManifests();
		assert.equal(state.deadlinesSeen.at(-1), undefined, "a later re-add inherited an old deadline");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a pass that could not read the declared list keeps the learned deadlines", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "deadline";
		await maintainer.runAfterStart();
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.deadlinesSeen[1], 1_200_000);
		// (the second deadline skip doubles it again: 2,400,000 is what the next pass is given.)
		// A pass whose catalog read failed returns no declaration at all, and says so as a failure of the pass itself.
		state.mode = "catalog";
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
		state.mode = "deadline";
		t.mock.timers.tick(30 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.deadlinesSeen.at(-1), 2_400_000, "a failed read cleared what was learned");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("a retryable skip has used its quick retries, then a resume throws: the next look is a full interval after the throw", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "skip";
		await maintainer.runAfterStart();
		assert.equal(readRelationKeyIndexMaintenanceReceipt()?.retry.state, "exhausted");
		t.mock.timers.tick(30 * MINUTE);
		state.mode = "throw";
		await maintainer.checkManifests();
		assert.equal(state.calls, 2, "resumed once the interval was up, and the resume threw");
		const threw = readRelationKeyIndexMaintenanceReceipt();
		assert.match(threw?.failed[0]?.error ?? "", /ECONNREFUSED/);
		assert.equal(threw?.retry.state, "exhausted");
		assert.equal(
			threw?.retry.next_attempt_at,
			new Date(Date.now() + 30 * MINUTE).toISOString(),
			"the receipt says when it looks again",
		);
		for (let minutes = 5; minutes < 30; minutes += 5) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
			assert.equal(state.calls, 2, `no retry at minute ${minutes} after the throw`);
		}
		t.mock.timers.tick(5 * MINUTE);
		state.mode = "ok";
		await maintainer.checkManifests();
		assert.equal(state.calls, 3, "looked again a full interval after the throw");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("the first build at start-up throws: it is retried after the interval, not never and not at once", async (t) => {
	const { maintainer, state } = fakeClockMaintainer(t);
	const MINUTE = 60_000;
	try {
		state.mode = "throw";
		await maintainer.runAfterStart();
		assert.equal(state.calls, 1);
		assert.equal(readRelationKeyIndexMaintenanceReceipt()?.retry.state, "exhausted");
		for (let minutes = 5; minutes < 30; minutes += 5) {
			t.mock.timers.tick(5 * MINUTE);
			await maintainer.checkManifests();
			assert.equal(state.calls, 1, `no retry at minute ${minutes}`);
		}
		// Recovery: the database is back when the interval is up.
		state.mode = "ok";
		t.mock.timers.tick(5 * MINUTE);
		await maintainer.checkManifests();
		assert.equal(state.calls, 2, "retried after the interval");
		const receipt = readRelationKeyIndexMaintenanceReceipt();
		assert.deepEqual(receipt?.built, ["a"]);
		assert.equal(receipt?.retry.state, "none");
		await maintainer.checkManifests();
		assert.equal(state.calls, 2, "built: nothing is owed");
	} finally {
		await maintainer.stop();
		resetRelationKeyIndexMaintenanceReceipt();
	}
});

test("the diagnostics warn about missing indexes once the background pass is over, and say why it stopped", () => {
	const codes = (report: RelationKeyIndexReport | null) =>
		diagnosticsWith(report).warnings.filter(
			(entry) => entry.code === "relation_key_indexes_missing",
		);
	const base = {
		declared_count: 3,
		missing: MISSING_ONE,
		records_table_bytes: 96 * GIB,
	};
	assert.equal(
		codes({ ...base, maintenance: maintenance({ state: "building" }) }).length,
		0,
		"no warning while the build is running",
	);
	const [skipped] = codes({
		...base,
		maintenance: maintenance({
			skipped: [
				{
					field: "message_id",
					reason: "1.0 GiB free, below the headroom",
					retryable: true,
				},
			],
		}),
	});
	assert.ok(skipped);
	assert.match(skipped.message, /message_id/);
	assert.match(skipped.message, /below the headroom/);
	assert.match(skipped.message, /npm run build:relation-key-indexes/);
	const [retrying] = codes({
		...base,
		maintenance: maintenance({
			retry: {
				attempt: 1,
				max_attempts: 8,
				next_attempt_at: "2026-12-04T00:05:00Z",
				state: "scheduled",
			},
			skipped: [
				{ field: "message_id", reason: "low disk", retryable: true },
			],
		}),
	});
	assert.match(retrying?.message ?? "", /tries again by itself/);
	const [gaveUp] = codes({
		...base,
		maintenance: maintenance({
			retry: {
				attempt: 8,
				max_attempts: 8,
				next_attempt_at: null,
				state: "exhausted",
			},
			skipped: [
				{ field: "message_id", reason: "low disk", retryable: true },
			],
		}),
	});
	assert.match(gaveUp?.message ?? "", /keeps checking/);
	assert.equal(codes({ ...base, maintenance: null }).length, 1);
	assert.equal(
		codes({ ...base, maintenance: maintenance({}), missing: [] }).length,
		0,
	);
	assert.equal(codes(null).length, 0);
	assert.equal(diagnosticsWith(null).postgres_relation_key_indexes, null);
});

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

interface PlanNode {
	"Index Name"?: string;
	"Node Type": string;
	"Plan Rows"?: number;
	Plans?: PlanNode[];
	"Relation Name"?: string;
}

function planNodes(node: PlanNode): PlanNode[] {
	return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

async function recordsScansOf(
	sql: string,
	params: unknown[],
): Promise<PlanNode[]> {
	const explained = await postgresQuery(`EXPLAIN (FORMAT JSON) ${sql}`, params);
	const [{ Plan }] = Object.values(explained.rows[0] ?? {})[0] as [
		{ Plan: PlanNode },
	];
	return planNodes(Plan).filter((node) => node["Relation Name"] === "records");
}

async function indexExists(name: string): Promise<boolean> {
	const found = await postgresQuery(
		"SELECT to_regclass($1) IS NOT NULL AS present",
		[name],
	);
	return found.rows[0]?.present === true;
}

async function withPoolSession<T>(
	work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
	const client = await getPostgresPool().connect();
	try {
		return await work(client);
	} finally {
		client.release();
	}
}

function relationshipManifest(
	connectorId: string,
	foreignKey: string,
	parentStream = "messages",
	childStream = "message_bodies",
) {
	return withFixtureSourceDeclaration(
		{
			capabilities: { human_interaction: [] },
			connector_id: connectorId,
			display_name: "Relationship key index test",
			manifest_uri: `https://registry.pdpp.dev/connectors/${connectorId}`,
			protocol_version: "0.1.0",
			streams: [
				{
					consent_time_field: "received_at",
					cursor_field: "received_at",
					name: parentStream,
					primary_key: ["id"],
					query: { expand: [{ name: childStream }] },
					relationships: [
						{
							cardinality: "has_one",
							foreign_key: foreignKey,
							name: childStream,
							stream: childStream,
						},
					],
					schema: {
						properties: {
							id: { type: "string" },
							[foreignKey]: { type: "string" },
							received_at: { format: "date-time", type: "string" },
						},
						required: ["id"],
						type: "object",
					},
					selection: { fields: true, resources: false },
					semantics: "append_only",
				},
				{
					consent_time_field: "received_at",
					cursor_field: "received_at",
					name: childStream,
					primary_key: ["id"],
					relationships: [
						{
							cardinality: "has_one",
							foreign_key: foreignKey,
							name: "parent",
							stream: parentStream,
						},
					],
					schema: {
						properties: {
							body_text: { type: "string" },
							id: { type: "string" },
							[foreignKey]: { type: "string" },
							received_at: { format: "date-time", type: "string" },
						},
						required: ["id", foreignKey],
						type: "object",
					},
					selection: { fields: true, resources: false },
					semantics: "append_only",
				},
			],
			version: "1.0.0",
		},
		{ sourceId: `https://registry.pdpp.dev/connectors/${connectorId}` },
	);
}

if (POSTGRES_URL) {
	test("relationship reads use the declared index, which the background builder makes without locking", async (t) => {
		const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
		const connectorId = `pg_relkey_${suffix}`;
		const secondConnectorId = `pg_relkey2_${suffix}`;
		const parentStream = "messages";
		const childStream = "message_bodies";
		const manifest = relationshipManifest(connectorId, "message_id");
		const childGrant = {
			fields: ["id", "message_id", "body_text", "received_at"],
			name: childStream,
		};
		const grant = {
			streams: [
				{ fields: ["id", "received_at"], name: parentStream },
				childGrant,
			],
		};

		initDb(":memory:");
		await initPostgresStorage({
			backend: "postgres",
			databaseUrl: POSTGRES_URL,
		});
		resetRelationKeyIndexMaintenanceReceipt();
		t.after(async () => {
			try {
				await postgresQuery(
					`DELETE FROM record_changes WHERE connector_id = ANY($1::text[]);
           DELETE FROM records WHERE connector_id = ANY($1::text[]);
           DELETE FROM version_counter WHERE connector_id = ANY($1::text[]);
           DELETE FROM connector_instances WHERE connector_id = ANY($1::text[]);
           DELETE FROM connectors WHERE connector_id = ANY($1::text[]);`,
					[[connectorId, secondConnectorId]],
				);
			} catch {
				/* intentional: cleanup is best-effort */
			}
			await closePostgresStorage();
			closeDb();
		});
		await registerConnector(manifest);

		await ingestRecord(connectorId, {
			data: { id: "m_target", received_at: "2026-02-01T00:00:00Z" },
			key: "m_target",
			stream: parentStream,
		});
		await ingestRecord(connectorId, {
			data: {
				body_text: "the body",
				id: "b_target",
				message_id: "m_target",
				received_at: "2026-02-01T00:00:00Z",
			},
			key: "b_target",
			stream: childStream,
		});
		const instance = await postgresQuery(
			`SELECT DISTINCT connector_instance_id FROM records WHERE connector_id = $1`,
			[connectorId],
		);
		const connectorInstanceId = String(instance.rows[0]?.connector_instance_id);
		// Many other messages' bodies, so a walk over the child stream is far larger than the one parent's child.
		const fillerRows = 30_000;
		await inBatches(fillerRows, (first, last) =>
			postgresQuery(
				`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
         SELECT $1, $2, $3, 'b_' || n, jsonb_build_object('id', 'b_' || n, 'message_id', 'm_' || n, 'body_text', repeat('x', 200)), '2026-01-01T00:00:00Z', 'b_' || n
           FROM generate_series($4::int, $5::int) AS n`,
				[connectorId, connectorInstanceId, childStream, first, last],
			),
		);
		await postgresQuery("ANALYZE records");

		const indexName = relationKeyIndexName("message_id");
		const output: string[] = [];
		const BIG_DISK = async () => 100 * GIB;
		const build = (overrides: Partial<RelationKeyIndexBuildOptions> = {}) =>
			buildPostgresRelationKeyIndexes({
				apply: true,
				dataDir: "/the/database/volume",
				scope,
				databaseUrl: POSTGRES_URL,
				fields: ["message_id"],
				freeBytes: BIG_DISK,
				lockTimeoutMs: 0,
				log: (line) => output.push(line),
				...overrides,
			});

		// An open write transaction on records keeps a concurrent build waiting in its first phase, so a build can be
		// observed, raced, timed out or cancelled while it is running.
		const holdWriter = async () => {
			const writer = new pg.Client({ connectionString: POSTGRES_URL });
			await writer.connect();
			await writer.query("BEGIN");
			await writer.query(
				`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
         VALUES ($1, $2, $3, 'b_held', '{"id":"b_held","message_id":"m_held"}'::jsonb, '2026-01-01T00:00:00Z', 'b_held')`,
				[connectorId, connectorInstanceId, childStream],
			);
			let released = false;
			return {
				release: async () => {
					if (released) {
						return;
					}
					released = true;
					await writer.query("ROLLBACK").catch(() => undefined);
					await writer.end();
				},
			};
		};
		// The activity view covers the whole server, and other test files build the same indexes in their own databases.
		const buildsRunning = async () =>
			(
				await postgresQuery(
					`SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'pdpp_relation_key_index_build'
              AND datname = current_database()
              AND query LIKE 'CREATE INDEX CONCURRENTLY%'`,
				)
			).rows.length;
		const untilBuilding = async () => {
			const deadline = Date.now() + 15_000;
			while ((await buildsRunning()) === 0) {
				assert.ok(Date.now() < deadline, "the build started");
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		};

		const planExpansion = async () => {
			const { params, sql } = await __buildPostgresExpansionQueryForTest({
				connectorInstanceId,
				grant,
				manifest: manifest as never,
				parentKeys: ["m_target"],
				relation: "message_bodies",
				stream: parentStream,
			});
			return await recordsScansOf(sql, params);
		};
		// The list read is planned as the server sends it: the statements of a real `queryRecords` call are captured at
		// the pool, and those that read the page are planned: the rows with a cursor value, then the rows without.
		const planListFilter = async () => {
			const pool = getPostgresPool();
			const connect = pool.connect.bind(pool) as (
				callback?: unknown,
			) => Promise<pg.PoolClient>;
			const captured: { text: string; values: unknown[] }[] = [];
			const wrapped: { client: pg.PoolClient; query: unknown }[] = [];
			// `pool.query` checks a client out through the callback form of `connect`; only the promise form, which
			// `withPostgresSnapshotRead` uses for the page read, is observed.
			(pool as { connect: unknown }).connect = async (callback?: unknown) => {
				if (typeof callback === "function") {
					return connect(callback);
				}
				const client = await connect();
				const original = client.query;
				wrapped.push({ client, query: original });
				(client as { query: unknown }).query = (...args: unknown[]) => {
					const [text, values] = args;
					if (
						typeof text === "string" &&
						text.includes("FROM records") &&
						text.includes("ORDER BY")
					) {
						captured.push({
							text,
							values: Array.isArray(values) ? values : [],
						});
					}
					return (original as (...a: unknown[]) => unknown).apply(
						client,
						args,
					);
				};
				return client;
			};
			try {
				const page = (await queryRecords(
					connectorId,
					childStream,
					grant,
					{ filter: { message_id: "m_target" }, limit: 10 },
					manifest,
				)) as { data: { id: string }[] };
				assert.deepEqual(
					page.data.map((row) => row.id),
					["b_target"],
				);
			} finally {
				(pool as { connect: unknown }).connect = connect;
				for (const { client, query } of wrapped) {
					(client as { query: unknown }).query = query;
				}
			}
			assert.deepEqual(
				captured.map((entry) => /IS NOT NULL/u.test(entry.text)),
				[true, false],
				"one statement reads the rows with a cursor value, the next those without",
			);
			const scans: Awaited<ReturnType<typeof recordsScansOf>> = [];
			for (const read of captured) {
				scans.push(...(await recordsScansOf(read.text, read.values)));
			}
			return scans;
		};

		await t.test("without the index both reads plan a walk of the child stream", async () => {
			for (const scans of [await planExpansion(), await planListFilter()]) {
				assert.ok(scans.length > 0, "the plan reads records");
				assert.ok(
					scans.every((node) => node["Index Name"] !== indexName),
					"no relationship-key index exists yet",
				);
				assert.ok(
					scans.some(
						(node) =>
							(node["Plan Rows"] ?? 0) > 1 || node["Node Type"] === "Seq Scan",
					),
					`the plan reads many rows to find one: ${JSON.stringify(scans)}`,
				);
			}
		});

		await t.test("a report builds nothing and names what is missing", async () => {
			output.length = 0;
			const result = await build({ apply: false });
			assert.equal(result.exitCode, 0);
			assert.deepEqual(result.built, []);
			assert.equal(await indexExists(indexName), false);
			const text = output.join("\n");
			assert.match(text, new RegExp(`missing\\s+message_id\\s+${indexName}`));
			assert.match(text, /disk: .*at least 1\.0 GiB/);
			assert.match(text, /report only: nothing was built/);
			const report = await withPoolSession((session) =>
				readRelationKeyIndexReport(session),
			);
			assert.deepEqual(
				report.missing.map((entry) => [entry.field, entry.state]),
				[["message_id", "missing"]],
			);
			assert.ok(
				diagnosticsWith(report).warnings.some(
					(entry) => entry.code === "relation_key_indexes_missing",
				),
			);
		});

		await t.test("a field that no manifest declares is refused", async () => {
			output.length = 0;
			const result = await build({ fields: ["nope"] });
			assert.equal(result.exitCode, 2);
			assert.match(
				output.join("\n"),
				/not a declared relationship foreign key: nope/,
			);
		});

		await t.test("the build skips below its disk headroom, and when free space cannot be measured", async () => {
			output.length = 0;
			const low = await build({ freeBytes: async () => 1024 });
			assert.equal(low.exitCode, 2);
			assert.match(
				low.skipped[0]?.reason ?? "",
				/0\.0 GiB free on \/the\/database\/volume, below the 1\.0 GiB this build is estimated to need/,
			);
			const unknown = await build({ freeBytes: async () => null });
			assert.equal(unknown.exitCode, 2);
			assert.match(unknown.skipped[0]?.reason ?? "", /cannot be measured/);
			assert.equal(await indexExists(indexName), false, "nothing was built");
		});

		const estimateOf = async (sample?: { pages?: number }) =>
			withPoolSession(async (session) => {
				const declared = (await readDeclaredRelationKeyIndexes(session)).filter(
					(index) => index.field === "message_id",
				);
				const sizes = await readRecordsSizes(session);
				return readRelationKeyIndexSpaceEstimates(session, declared, sizes.heapBytes, scope, sample);
			});

		await t.test("a narrow-key store builds with only the 1 GiB floor free", async () => {
			const needed = (await estimateOf()).get(indexName);
			assert.equal(needed?.kind, "estimated");
			assert.equal(
				needed?.kind === "estimated" ? needed.requiredFreeBytes : 0,
				GIB,
				"a small narrow index asks only for the floor",
			);
			output.length = 0;
			const built = await build({ freeBytes: async () => GIB });
			assert.equal(built.exitCode, 0, output.join("\n"));
			assert.deepEqual(built.built, ["message_id"]);
			await postgresQuery(`DROP INDEX ${indexName}`);
		});

		const flagInvalid = async () => {
			assert.equal((await build()).exitCode, 0, output.join("\n"));
			const flagged = await postgresQuery(
				"UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)",
				[indexName],
			);
			assert.equal(flagged.rowCount, 1);
		};
		const within = async <T,>(label: string, work: Promise<T>, ms = 10_000): Promise<T> => {
			let timer: NodeJS.Timeout | undefined;
			try {
				return await Promise.race([
					work,
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error(`${label}: still waiting after ${ms} ms`)), ms);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		};

		await t.test("the disk check credits the invalid index that is dropped before its replacement is built", { timeout: 60_000 }, async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			await flagInvalid();
			const bytes = Number(
				(await postgresQuery("SELECT pg_relation_size(to_regclass($1))::text AS n", [indexName])).rows[0]?.n,
			);
			assert.ok(bytes > 100_000, `the old index is not tiny: ${bytes}`);
			// One byte short of the floor on its own; the old index's bytes more than cover it.
			output.length = 0;
			const result = await build({ freeBytes: async () => GIB - Math.floor(bytes / 2) });
			assert.equal(result.exitCode, 0, output.join("\n"));
			assert.deepEqual(result.built, ["message_id"]);
			// Credit is only what the drop gives back: a volume short by more than that is still skipped.
			await flagInvalid();
			output.length = 0;
			const short = await build({ freeBytes: async () => GIB - bytes * 3 });
			assert.equal(short.exitCode, 2, output.join("\n"));
			assert.match(short.skipped[0]?.reason ?? "", /more once .* is dropped, below the 1\.0 GiB/);
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
		});

		await t.test("a repair drop waiting on an old transaction is cancelled by an abort and by the deadline", { timeout: 60_000 }, async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			await flagInvalid();
			const writer = await holdWriter();
			try {
				// No lock timeout, as the operator command has none: only the abort or the deadline can end the wait.
				const own = new AbortController();
				output.length = 0;
				const aborting = build({ lockTimeoutMs: 0, signal: own.signal });
				// Abort once the drop is really waiting on the old transaction, not after a guessed delay.
				const pollUntil = Date.now() + 15_000;
				for (;;) {
					const dropping = await postgresQuery(
						`SELECT 1 FROM pg_stat_activity
              WHERE application_name = 'pdpp_relation_key_index_build' AND datname = current_database() AND query LIKE 'DROP INDEX CONCURRENTLY%'`,
					);
					if (dropping.rows.length > 0) {
						break;
					}
					assert.ok(Date.now() < pollUntil, "the drop started");
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				own.abort();
				const aborted = await within("a drop that is aborted", aborting);
				assert.equal(aborted.exitCode, 130, output.join("\n"));
				assert.equal(aborted.failed.length, 0);

				output.length = 0;
				const timed = await within(
					"a drop past its deadline",
					build({ deadlineMs: 600, lockTimeoutMs: 0 }),
				);
				assert.equal(timed.exitCode, 2, output.join("\n"));
				assert.equal(timed.skipped[0]?.retryable, true, "an old transaction ends, so a later pass may drop it");
				assert.match(timed.skipped[0]?.reason ?? "", /dropping .* ran past the deadline/);
				assert.equal(timed.failed.length, 0);
			} finally {
				await writer.release();
			}
			// Nothing was left holding the locks: the next run drops the invalid index and builds.
			const repaired = await build();
			assert.equal(repaired.exitCode, 0, output.join("\n"));
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
		});

		await t.test("a cancel whose outcome is unknown retires the pass's connection and ends the pass", { timeout: 60_000 }, async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			await flagInvalid();
			const writer = await holdWriter();
			try {
				const own = new AbortController();
				output.length = 0;
				const running = build({
					cancel: async (url, backendPid) => {
						await cancelBackend(url, backendPid);
						return "unknown";
					},
					lockTimeoutMs: 0,
					signal: own.signal,
				});
				const pollUntil = Date.now() + 15_000;
				for (;;) {
					const dropping = await postgresQuery(
						`SELECT 1 FROM pg_stat_activity
              WHERE application_name = 'pdpp_relation_key_index_build' AND datname = current_database() AND query LIKE 'DROP INDEX CONCURRENTLY%'`,
					);
					if (dropping.rows.length > 0) {
						break;
					}
					assert.ok(Date.now() < pollUntil, "the drop started");
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				own.abort();
				const result = await within("a drop whose cancel is unconfirmed", running);
				assert.equal(result.exitCode, 130, output.join("\n"));
				assert.match(output.join("\n"), /is repaired on the next run/, "the pass ended on the retired connection");
				assert.deepEqual(result.built, []);
			} finally {
				await writer.release();
			}
			// The next pass, on a new connection, repairs the index.
			const repaired = await build();
			assert.equal(repaired.exitCode, 0, output.join("\n"));
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
		});

		await t.test("a TOAST-heavy store with a small heap and wide keys is deferred by the estimate, though twice its heap is free", async () => {
			// Rows whose message_id is 1,500 bytes of text: the heap holds little more than pointers, the index holds the text.
			await postgresQuery(
				`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
         SELECT $1, $2, $3, 'w_' || n, jsonb_build_object('id', 'w_' || n, 'message_id', repeat(md5(n::text), 47), 'body_text', repeat('x', 200)), '2026-01-01T00:00:00Z', 'w_' || n
           FROM generate_series(1, 3000) AS n`,
				[connectorId, connectorInstanceId, childStream],
			);
			try {
				await postgresQuery("ANALYZE records");
				// The table is far larger than this fixture: its row count, which is what ANALYZE records, says 50 million.
				await postgresQuery(
					"UPDATE pg_class SET reltuples = 50000000 WHERE oid = to_regclass('records')",
				);
				const heap = Number(
					(await postgresQuery("SELECT pg_relation_size('records')::text AS n")).rows[0]?.n,
				);
				assert.ok(heap < 200 * 1024 ** 2, "the heap is small");
				// The fixture's row estimate is fake (50 million over 3,000 rows), so its heap is read whole.
				const wholeTable = { pages: 1_000_000 };
				const needed = (await estimateOf(wholeTable)).get(indexName);
				assert.equal(needed?.kind, "estimated");
				assert.ok(
					(needed?.kind === "estimated" ? needed.requiredFreeBytes : 0) > 20 * GIB,
					`the estimate needs far more than the heap's share: ${JSON.stringify(needed)}`,
				);
				// Twice the heap, and more than the 1 GiB floor, is free: the old rule built here.
				const free = Math.max(2 * heap, 10 * GIB);
				output.length = 0;
				const deferred = await build({ freeBytes: async () => free, sample: wholeTable });
				assert.equal(deferred.exitCode, 2, output.join("\n"));
				assert.equal(deferred.skipped[0]?.retryable, true);
				assert.match(deferred.skipped[0]?.reason ?? "", /below the .* GiB this build is estimated to need/);
				assert.match(deferred.skipped[0]?.reason ?? "", /rows of \d+ bytes of key/);
				assert.equal(await indexExists(indexName), false, "nothing was built");
			} finally {
				await postgresQuery("DELETE FROM records WHERE record_key LIKE 'w\\_%'");
				await postgresQuery("ANALYZE records");
			}
		});

		await t.test("a compact source of wide keys that the sample's pages miss is unknown, not zero, and defers with only the floor free", async () => {
			// A copy of `records` of its own, found first on the search path, so the shared fixture is untouched.
			await postgresQuery("DROP SCHEMA IF EXISTS pdpp_cluster CASCADE");
			await postgresQuery("CREATE SCHEMA pdpp_cluster");
			const clusterUrl = `${POSTGRES_URL}${POSTGRES_URL.includes("?") ? "&" : "?"}options=-c%20search_path%3Dpdpp_cluster%2Cpublic`;
			const clusterClient = new pg.Client({ connectionString: clusterUrl });
			await clusterClient.connect();
			try {
				await postgresQuery("CREATE TABLE pdpp_cluster.records (LIKE public.records INCLUDING DEFAULTS)");
				// Thousands of narrow rows with no foreign key, then 20 rows with 1,500-byte keys at the end: a handful of pages.
				await postgresQuery(
					`INSERT INTO pdpp_cluster.records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
           SELECT $1, $2, $3, 'n_' || n, jsonb_build_object('id', 'n_' || n, 'body_text', repeat('x', 200)), '2026-01-01T00:00:00Z', 'n_' || n
             FROM generate_series(1, 40000) AS n`,
					[connectorId, connectorInstanceId, childStream],
				);
				await postgresQuery(
					`INSERT INTO pdpp_cluster.records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
           SELECT $1, $2, $3, 'w_' || n, jsonb_build_object('id', 'w_' || n, 'message_id', repeat(md5(n::text), 47), 'body_text', repeat('x', 200)), '2026-01-01T00:00:00Z', 'w_' || n
             FROM generate_series(1, 20) AS n`,
					[connectorId, connectorInstanceId, childStream],
				);
				await postgresQuery("ANALYZE pdpp_cluster.records");
				const heap = Number(
					(await postgresQuery("SELECT pg_relation_size('pdpp_cluster.records')::text AS n")).rows[0]?.n,
				);
				const declared = (await withPoolSession((session) => readDeclaredRelationKeyIndexes(session))).filter(
					(index) => index.field === "message_id",
				);
				// A seed whose sample of pages misses every wide row, found by counting the matches of each candidate sample
				// directly, so the test does not depend on luck and does not depend on the logic under test.
				const SAMPLE_PAGES_FOR_TEST = 256;
				const percent = Math.min(100, (SAMPLE_PAGES_FOR_TEST / Math.ceil(heap / 8192)) * 100);
				let seed = 0;
				for (let candidate = 1; candidate <= 400 && seed === 0; candidate += 1) {
					const counted = await postgresQuery(
						`SELECT count(*)::int AS n FROM pdpp_cluster.records TABLESAMPLE SYSTEM (${percent}) REPEATABLE (${candidate})
              WHERE (record_json->>'message_id') IS NOT NULL`,
					);
					if (Number(counted.rows[0]?.n) === 0) {
						seed = candidate;
					}
				}
				assert.ok(seed > 0, "some sample of the table misses the wide rows' pages");
				const sampleOptions = { pages: SAMPLE_PAGES_FOR_TEST, seed };
				const space = (
					await readRelationKeyIndexSpaceEstimates(clusterClient as never, declared, heap, scope, sampleOptions)
				).get(indexName);
				assert.equal(space?.kind, "unknown", "the sample found nothing, and a check found a row: no estimate");
				// Only the floor is free: with zero read as zero-sized, the old logic built here.
				output.length = 0;
				const deferred = await build({
					databaseUrl: clusterUrl,
					freeBytes: async () => GIB,
					sample: sampleOptions,
				});
				assert.equal(deferred.exitCode, 2, output.join("\n"));
				assert.equal(deferred.skipped[0]?.retryable, false, "waiting does not change what is in the table");
				assert.equal(
					typeof deferred.skipped[0]?.rowsEstimate,
					"number",
					"recorded with the row estimate, so a changed table is what retries it",
				);
				assert.match(deferred.skipped[0]?.reason ?? "", /found no row that carries message_id, and a check found one/);
				const built = await postgresQuery(
					"SELECT 1 FROM pg_indexes WHERE schemaname = 'pdpp_cluster' AND indexname = $1",
					[indexName],
				);
				assert.equal(built.rows.length, 0, "nothing was built");

				// With no wide rows at all, the check proves there is none and the empty index is built on the floor.
				await postgresQuery("DELETE FROM pdpp_cluster.records WHERE record_key LIKE 'w\\_%'");
				await postgresQuery("ANALYZE pdpp_cluster.records");
				output.length = 0;
				const empty = await build({
					databaseUrl: clusterUrl,
					freeBytes: async () => GIB,
					sample: sampleOptions,
				});
				assert.equal(empty.exitCode, 0, output.join("\n"));
				assert.deepEqual(empty.built, ["message_id"]);
			} finally {
				await clusterClient.end();
				await postgresQuery("DROP SCHEMA IF EXISTS pdpp_cluster CASCADE");
			}
		});

		await t.test("a sample larger than its row limit is a random draw, not the first rows it met", async () => {
			await postgresQuery("DROP SCHEMA IF EXISTS pdpp_cluster CASCADE");
			await postgresQuery("CREATE SCHEMA pdpp_cluster");
			const clusterUrl = `${POSTGRES_URL}${POSTGRES_URL.includes("?") ? "&" : "?"}options=-c%20search_path%3Dpdpp_cluster%2Cpublic`;
			const clusterClient = new pg.Client({ connectionString: clusterUrl });
			await clusterClient.connect();
			try {
				await postgresQuery("CREATE TABLE pdpp_cluster.records (LIKE public.records INCLUDING DEFAULTS)");
				// Written in this order into a fresh table, so the first pages hold only the short keys: 3,000 keys of 5 bytes,
				// then 3,000 of 256 bytes. The true average key is about 130 bytes.
				await postgresQuery(
					`INSERT INTO pdpp_cluster.records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
           SELECT $1, $2, $3, 's_' || n, jsonb_build_object('id', 's_' || n, 'message_id', 'a' || (n % 1000)), '2026-01-01T00:00:00Z', 's_' || n
             FROM generate_series(1, 3000) AS n`,
					[connectorId, connectorInstanceId, childStream],
				);
				await postgresQuery(
					`INSERT INTO pdpp_cluster.records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
           SELECT $1, $2, $3, 'l_' || n, jsonb_build_object('id', 'l_' || n, 'message_id', repeat(md5(n::text), 8)), '2026-01-01T00:00:00Z', 'l_' || n
             FROM generate_series(1, 3000) AS n`,
					[connectorId, connectorInstanceId, childStream],
				);
				await postgresQuery("ANALYZE pdpp_cluster.records");
				const heap = Number(
					(await postgresQuery("SELECT pg_relation_size('pdpp_cluster.records')::text AS n")).rows[0]?.n,
				);
				const declared = (await withPoolSession((session) => readDeclaredRelationKeyIndexes(session))).filter(
					(index) => index.field === "message_id",
				);
				// Every page is sampled, and the row limit (300 of 6,000) applies.
				const space = (
					await readRelationKeyIndexSpaceEstimates(clusterClient as never, declared, heap, scope, {
						maxRows: 300,
						pages: 1_000_000,
						seed: 7,
					})
				).get(indexName);
				assert.equal(space?.kind, "estimated");
				const keyBytes = space?.kind === "estimated" ? space.keyBytes : 0;
				// The fixed part of the key (instance and stream) is about 50 bytes; the first 300 rows alone would give about 56.
				assert.ok(keyBytes > 120, `the sample saw only the first rows: ${keyBytes} bytes of key`);
			} finally {
				await clusterClient.end();
				await postgresQuery("DROP SCHEMA IF EXISTS pdpp_cluster CASCADE");
			}
		});

		await t.test("a sample of too few rows from a much larger table is unknown, not an estimate", async () => {
			await postgresQuery("DROP SCHEMA IF EXISTS pdpp_cluster CASCADE");
			await postgresQuery("CREATE SCHEMA pdpp_cluster");
			const clusterClient = new pg.Client({
				connectionString: `${POSTGRES_URL}${POSTGRES_URL.includes("?") ? "&" : "?"}options=-c%20search_path%3Dpdpp_cluster%2Cpublic`,
			});
			await clusterClient.connect();
			try {
				await postgresQuery("CREATE TABLE pdpp_cluster.records (LIKE public.records INCLUDING DEFAULTS)");
				// 600 rows of about 1 KB: some 75 pages. The row estimate says millions, so the sample is the 32-page floor: a few
				// hundred rows, drawn from a handful of whole pages, which says little about the rest of a table that size.
				await postgresQuery(
					`INSERT INTO pdpp_cluster.records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
           SELECT $1, $2, $3, 'w_' || n, jsonb_build_object('id', 'w_' || n, 'message_id', repeat(md5(n::text), 8), 'body_text', repeat('x', 700)), '2026-01-01T00:00:00Z', 'w_' || n
             FROM generate_series(1, 600) AS n`,
					[connectorId, connectorInstanceId, childStream],
				);
				await postgresQuery("ANALYZE pdpp_cluster.records");
				await postgresQuery("UPDATE pg_class SET reltuples = 5000000 WHERE oid = to_regclass('pdpp_cluster.records')");
				const heap = Number(
					(await postgresQuery("SELECT pg_relation_size('pdpp_cluster.records')::text AS n")).rows[0]?.n,
				);
				assert.ok(heap > 40 * 8192, "more than the 32-page floor, so the sample is not the whole table");
				const declared = (await withPoolSession((session) => readDeclaredRelationKeyIndexes(session))).filter(
					(index) => index.field === "message_id",
				);
				const space = (
					await readRelationKeyIndexSpaceEstimates(clusterClient as never, declared, heap, scope)
				).get(indexName);
				assert.equal(space?.kind, "unknown", "a few pages of a large table are not enough to size an index");
				assert.match(space?.kind === "unknown" ? space.reason : "", /too few/);
				assert.equal(
					space?.kind === "unknown" ? space.rowsEstimate : "none",
					undefined,
					"a later sample may be larger: it is retried, not recorded as settled",
				);
			} finally {
				await clusterClient.end();
				await postgresQuery("DROP SCHEMA IF EXISTS pdpp_cluster CASCADE");
			}
		});

		await t.test("a store with no usable statistics defers, says why, and is retried; report-only says there is no estimate", async () => {
			await postgresQuery(
				"UPDATE pg_class SET reltuples = -1 WHERE oid = to_regclass('records')",
			);
			try {
				output.length = 0;
				const unknown = await build();
				assert.equal(unknown.exitCode, 2, output.join("\n"));
				assert.equal(unknown.skipped[0]?.retryable, true);
				assert.match(unknown.skipped[0]?.reason ?? "", /never been analyzed/);
				assert.equal(await indexExists(indexName), false, "nothing was built");
				output.length = 0;
				await build({ apply: false });
				assert.match(output.join("\n"), /disk: message_id: no estimate: records has never been analyzed/);
			} finally {
				await postgresQuery("ANALYZE records");
			}
			output.length = 0;
			const analyzed = await build();
			assert.equal(analyzed.exitCode, 0, output.join("\n"));
			await postgresQuery(`DROP INDEX ${indexName}`);
		});

		await t.test("a build that cannot get past open transactions gives up; a partial index it cannot drop in time is repaired by the next run", async () => {
			const writer = await holdWriter();
			try {
				output.length = 0;
				const result = await build({
					cleanupLockTimeoutMs: 300,
					lockTimeoutMs: 400,
				});
				assert.equal(result.exitCode, 2);
				assert.match(
					result.skipped[0]?.reason ?? "",
					/waited 0 s for open transactions/,
				);
				// The open transaction that stopped the build also stops the drop, so it says what it left.
				assert.match(
					output.join("\n"),
					/could not drop the partial index .* the next run drops it/,
				);
			} finally {
				await writer.release();
			}
			const [left] = await withPoolSession((session) =>
				readDeclaredRelationKeyIndexes(session).then((declared) =>
					readRelationKeyIndexStatuses(session, declared),
				),
			);
			assert.equal(left?.state, "invalid");
			const repaired = await build();
			assert.equal(repaired.exitCode, 0, output.join("\n"));
			assert.deepEqual(repaired.built, ["message_id"]);
			await postgresQuery(`DROP INDEX ${indexName}`);
		});

		await t.test("of two builders racing, one builds and the other skips", async () => {
			const writer = await holdWriter();
			let first: ReturnType<typeof build>;
			try {
				first = build();
				await untilBuilding();
				output.length = 0;
				const second = await build();
				assert.equal(second.exitCode, 2);
				assert.deepEqual(second.built, []);
				assert.match(
					second.skipped[0]?.reason ?? "",
					/another process is building/,
				);
				assert.equal(await buildsRunning(), 1, "exactly one build is running");
			} finally {
				await writer.release();
			}
			const done = await first;
			assert.equal(done.exitCode, 0);
			assert.deepEqual(done.built, ["message_id"]);
			await postgresQuery(`DROP INDEX ${indexName}`);
		});

		await t.test("cancelling a build in progress drops the partial index", async () => {
			const writer = await holdWriter();
			try {
				const controller = new AbortController();
				output.length = 0;
				const running = build({
					cleanupLockTimeoutMs: 10_000,
					signal: controller.signal,
				});
				await untilBuilding();
				controller.abort();
				// The drop waits for the same open transaction as the build; once it ends the partial index goes.
				setTimeout(() => void writer.release(), 25);
				const result = await running;
				assert.equal(result.exitCode, 130);
				assert.match(output.join("\n"), /cancelled: /);
			} finally {
				await writer.release();
			}
			assert.equal(
				await indexExists(indexName),
				false,
				"no partial index is left",
			);
		});

		await t.test("the build makes the declared index, and the plans use it", async () => {
			output.length = 0;
			const result = await build();
			assert.equal(result.exitCode, 0, output.join("\n"));
			assert.deepEqual(result.built, ["message_id"]);
			await postgresQuery("ANALYZE records");
			for (const [route, scans] of [
				["expand[]=message_bodies", await planExpansion()],
				["filter[message_id]=…", await planListFilter()],
			] as const) {
				assert.ok(
					scans.some((node) => node["Index Name"] === indexName),
					`${route} uses ${indexName}: ${JSON.stringify(scans)}`,
				);
				assert.ok(
					scans.every((node) => node["Node Type"] !== "Seq Scan"),
					`${route} does not scan records: ${JSON.stringify(scans)}`,
				);
			}
			const sizes = await postgresQuery(
				"SELECT pg_relation_size($1)::bigint AS index_bytes, pg_relation_size('records')::bigint AS heap_bytes",
				[indexName],
			);
			const { heap_bytes: heap, index_bytes: indexBytes } = sizes.rows[0] as {
				heap_bytes: string;
				index_bytes: string;
			};
			assert.ok(
				Number(indexBytes) < Number(heap),
				`the index (${indexBytes} B) is smaller than the heap (${heap} B), which is what the headroom assumes`,
			);
			const report = await withPoolSession((session) =>
				readRelationKeyIndexReport(session),
			);
			assert.deepEqual(report.missing, []);
		});

		await t.test("a built index changes nothing the bootstrap fingerprint sees; a look-alike does", async () => {
			const version = () =>
				computePostgresBootstrapSchemaVersion(getPostgresPool());
			const withIndex = await version();
			await postgresQuery(`DROP INDEX ${indexName}`);
			assert.equal(
				await version(),
				withIndex,
				"the declared index is not part of the bootstrap schema",
			);
			await build();
			assert.equal(await version(), withIndex);
			// `_` is a wildcard in LIKE: this name matched the old prefix pattern and must now count as drift.
			await postgresQuery(
				"CREATE INDEX idxXrecordsXrelkeyXdecoy ON records (record_key)",
			);
			assert.notEqual(
				await version(),
				withIndex,
				"a look-alike name on records is drift",
			);
			await postgresQuery("DROP INDEX idxXrecordsXrelkeyXdecoy");
			assert.equal(await version(), withIndex);
			await postgresQuery(
				"CREATE INDEX idx_records_relkey_decoy_0123456789abcdef ON run_history (id)",
			);
			assert.notEqual(
				await version(),
				withIndex,
				"the same name on another table is drift",
			);
			await postgresQuery(
				"DROP INDEX idx_records_relkey_decoy_0123456789abcdef",
			);
			await postgresQuery(
				"CREATE INDEX idx_records_relkey_decoy_0123456789abcdef ON records (record_key)",
			);
			assert.equal(
				await version(),
				withIndex,
				"a declared-shape name on records is ignored",
			);
			await postgresQuery(
				"DROP INDEX idx_records_relkey_decoy_0123456789abcdef",
			);
		});

		await t.test("a run over built indexes has nothing to do", async () => {
			output.length = 0;
			const result = await build();
			assert.equal(result.exitCode, 0);
			assert.deepEqual(result.built, []);
		});

		await t.test("a dropped index is reported again without a restart", async () => {
			await postgresQuery(`DROP INDEX ${indexName}`);
			const report = await withPoolSession((session) =>
				readRelationKeyIndexReport(session),
			);
			assert.deepEqual(
				report.missing.map((entry) => entry.state),
				["missing"],
			);
			await build();
		});

		await t.test("an interrupted build is dropped and redone", async () => {
			await postgresQuery(
				"UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)",
				[indexName],
			);
			const [status] = await withPoolSession((session) =>
				readDeclaredRelationKeyIndexes(session).then((declared) =>
					readRelationKeyIndexStatuses(session, declared),
				),
			);
			assert.equal(status?.state, "invalid");
			output.length = 0;
			const result = await build();
			assert.equal(result.exitCode, 0, output.join("\n"));
			assert.match(
				output.join("\n"),
				/dropping .*: an earlier build was interrupted/,
			);
			const state = await postgresQuery(
				"SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)",
				[indexName],
			);
			assert.equal(state.rows[0]?.indisvalid, true);
		});

		await t.test("an index of the declared name with another definition is judged by definition, dropped and rebuilt", async () => {
			await postgresQuery(`DROP INDEX ${indexName}`);
			await postgresQuery(`CREATE INDEX ${indexName} ON records (record_key)`);
			const [status] = await withPoolSession((session) =>
				readDeclaredRelationKeyIndexes(session).then((declared) =>
					readRelationKeyIndexStatuses(session, declared),
				),
			);
			assert.equal(status?.state, "different");
			output.length = 0;
			const result = await build();
			assert.equal(result.exitCode, 0, output.join("\n"));
			assert.match(output.join("\n"), /dropping .*: it is defined differently/);
			const rebuilt = await postgresQuery(
				"SELECT pg_get_indexdef(to_regclass($1)) AS definition",
				[indexName],
			);
			assert.match(String(rebuilt.rows[0]?.definition), /record_json/);
		});

		await t.test("an index of the declared name on a backup table is renamed, not dropped", async () => {
			await postgresQuery(`DROP INDEX ${indexName}`);
			await postgresQuery("CREATE TABLE records_relkey_backup (LIKE records)");
			await postgresQuery(`CREATE INDEX ${indexName} ON records_relkey_backup (record_key)`);
			try {
				output.length = 0;
				const result = await build();
				assert.equal(result.exitCode, 0, output.join("\n"));
				assert.doesNotMatch(output.join("\n"), /dropping/);
				const indexes = await postgresQuery<{ name: string; table: string }>(
					`SELECT indexrelid::regclass::text AS name, indrelid::regclass::text AS table FROM pg_index
					  WHERE indrelid = 'records_relkey_backup'::regclass OR indexrelid = to_regclass($1) ORDER BY 2`,
					[indexName],
				);
				assert.deepEqual(indexes.rows, [
					{ name: indexName, table: "records" },
					{ name: `old_${indexName}`.slice(0, 63), table: "records_relkey_backup" },
				]);
			} finally {
				await postgresQuery("DROP TABLE records_relkey_backup");
			}
		});

		await t.test("a unique index with the declared name and columns is not the declared index", async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			assert.equal((await build()).exitCode, 0, output.join("\n"));
			const stateOf = async () => {
				const all = await withPoolSession((session) =>
					readDeclaredRelationKeyIndexes(session).then((declared) =>
						readRelationKeyIndexStatuses(session, declared),
					),
				);
				return all.find((status) => status.index.field === "message_id")?.state;
			};
			assert.equal(await stateOf(), "ok");
			// The same definition text, but unique: the catalog flag is the only difference.
			const flagged = await postgresQuery(
				"UPDATE pg_index SET indisunique = true WHERE indexrelid = to_regclass($1)",
				[indexName],
			);
			assert.equal(flagged.rowCount, 1);
			assert.equal(await stateOf(), "different");
			await postgresQuery(`DROP INDEX ${indexName}`);
			await build();
		});

		await t.test("the maintainer builds once after start, and again only when the declared set changes", async () => {
			await postgresQuery(`DROP INDEX ${indexName}`);
			let passes = 0;
			const logged: string[] = [];
			const maintainer = createPostgresRelationKeyIndexMaintainer({
				build: (options) => {
					passes += 1;
					return buildPostgresRelationKeyIndexes(options);
				},
				scope,
				databaseUrl: POSTGRES_URL,
				listDeclared: () =>
					withPoolSession((session) => readDeclaredRelationKeyIndexes(session)),
				lockTimeoutMs: 5000,
				log: (line) => logged.push(line),
				overrides: { dataDir: "/the/database/volume", freeBytes: BIG_DISK },
			});
			await maintainer.checkManifests();
			assert.equal(passes, 0, "nothing runs before the first pass");
			await maintainer.runAfterStart();
			assert.equal(passes, 1);
			assert.equal(
				await indexExists(indexName),
				true,
				`built: ${logged.join(" | ")}`,
			);
			await maintainer.checkManifests();
			await maintainer.checkManifests();
			assert.equal(passes, 1, "an unchanged declared set runs nothing");

			await registerConnector(
				relationshipManifest(
					secondConnectorId,
					"account_id",
					"accounts",
					"account_rows",
				),
			);
			await maintainer.checkManifests();
			assert.equal(passes, 2, "a changed declared set runs one more pass");
			assert.equal(await indexExists(relationKeyIndexName("account_id")), true);
			await maintainer.checkManifests();
			assert.equal(passes, 2);
			const report = await withPoolSession((session) =>
				readRelationKeyIndexReport(session),
			);
			assert.equal(report.maintenance?.state, "settled");
			assert.equal(report.maintenance?.trigger, "manifests_changed");
			assert.deepEqual(report.maintenance?.built, ["account_id"]);
			await maintainer.stop();
			await postgresQuery(`DROP INDEX ${relationKeyIndexName("account_id")}`);
		});

		await t.test("a stopped maintainer cancels the build it is running and starts no other", async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			const writer = await holdWriter();
			const maintainer = createPostgresRelationKeyIndexMaintainer({
				scope,
				databaseUrl: POSTGRES_URL,
				listDeclared: () =>
					withPoolSession((session) => readDeclaredRelationKeyIndexes(session)),
				lockTimeoutMs: 0,
				log: () => undefined,
				overrides: {
					cleanupLockTimeoutMs: 300,
					dataDir: "/the/database/volume",
					freeBytes: BIG_DISK,
				},
			});
			try {
				const running = maintainer.runAfterStart();
				await untilBuilding();
				await maintainer.stop();
				await running;
				assert.equal(await buildsRunning(), 0, "the build was cancelled");
				await maintainer.runAfterStart();
				assert.equal(
					await buildsRunning(),
					0,
					"a stopped maintainer starts nothing",
				);
			} finally {
				await writer.release();
			}
			await build();
		});

		const untilTrue = async (what: string, check: () => Promise<boolean>) => {
			const deadline = Date.now() + 10_000;
			while (!(await check())) {
				assert.ok(Date.now() < deadline, what);
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		};
		const retryingMaintainer = (
			freeBytes: () => Promise<number | null>,
			retryDelaysMs: number[],
			counter: { passes: number },
			resumeAfterMs?: number,
		) =>
			createPostgresRelationKeyIndexMaintainer({
				build: (options) => {
					counter.passes += 1;
					return buildPostgresRelationKeyIndexes(options);
				},
				scope,
				databaseUrl: POSTGRES_URL,
				listDeclared: () =>
					withPoolSession((session) => readDeclaredRelationKeyIndexes(session)),
				lockTimeoutMs: 2000,
				log: () => undefined,
				overrides: {
					cleanupLockTimeoutMs: 300,
					dataDir: "/the/database/volume",
					freeBytes,
				},
				retryDelaysMs,
				...(resumeAfterMs === undefined ? {} : { resumeAfterMs }),
			});

		await t.test("a skip for low disk space is retried, and the index is built once space is free", async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			let free = 1024;
			const counter = { passes: 0 };
			const maintainer = retryingMaintainer(
				async () => free,
				[100, 100, 100],
				counter,
			);
			try {
				await maintainer.runAfterStart();
				assert.equal(await indexExists(indexName), false, "skipped for space");
				assert.equal(counter.passes, 1);
				free = 100 * GIB;
				await untilTrue("the retry built the index", () =>
					indexExists(indexName),
				);
				assert.ok(counter.passes >= 2);
			} finally {
				await maintainer.stop();
			}
		});

		await t.test("a skip because another process holds the builder lock is retried after it lets go", async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			const other = new pg.Client({ connectionString: POSTGRES_URL });
			await other.connect();
			await other.query("SELECT pg_advisory_lock(482571, 155)");
			const counter = { passes: 0 };
			const maintainer = retryingMaintainer(BIG_DISK, [100, 100, 100, 100], counter);
			try {
				await maintainer.runAfterStart();
				assert.equal(await indexExists(indexName), false, "another builder holds the lock");
				await other.query("SELECT pg_advisory_unlock(482571, 155)");
				await untilTrue("the retry built the index", () =>
					indexExists(indexName),
				);
			} finally {
				await other.end();
				await maintainer.stop();
			}
		});

		await t.test("retries are bounded, and a skip that cannot clear on its own is not retried", async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			const bounded = { passes: 0 };
			const stillLow = retryingMaintainer(async () => 1024, [20, 20], bounded);
			const unmeasurable = { passes: 0 };
			const blind = retryingMaintainer(async () => null, [20, 20], unmeasurable);
			try {
				// The receipt is shared, so the maintainer with nothing to retry runs to its end first and cannot overwrite it.
				await blind.runAfterStart();
				await stillLow.runAfterStart();
				// The receipt reads exhausted only once the last retry has ended, so it is polled, not the pass count.
				await untilTrue("the bounded maintainer used its retries", async () => {
					const seen = await withPoolSession((session) =>
						readRelationKeyIndexReport(session),
					);
					return seen.maintenance?.retry?.state === "exhausted";
				});
				assert.equal(bounded.passes, 3, "the first pass and two retries, then it stops");
				assert.equal(unmeasurable.passes, 1, "free space that cannot be measured is not retried");
				const report = await withPoolSession((session) =>
					readRelationKeyIndexReport(session),
				);
				assert.equal(report.maintenance?.retry?.state, "exhausted");
			} finally {
				await stillLow.stop();
				await blind.stop();
			}
		});

		await t.test("when the quick retries have run out and capacity returns with no manifest change, the periodic check builds the index", async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			let free: number | null = 1024;
			const counter = { passes: 0 };
			// No quick retries at all, so the first skip is final for them; the declared set never changes here.
			const maintainer = retryingMaintainer(async () => free, [], counter, 0);
			try {
				await maintainer.runAfterStart();
				assert.equal(counter.passes, 1);
				assert.equal(await indexExists(indexName), false, "skipped for space");
				await maintainer.checkManifests();
				assert.equal(await indexExists(indexName), false, "still no room: skipped again");
				free = 100 * GIB;
				await maintainer.checkManifests();
				assert.equal(await indexExists(indexName), true, "built once room came back, with no restart and no manifest change");
				const passes = counter.passes;
				await maintainer.checkManifests();
				assert.equal(counter.passes, passes, "nothing is owed, so the check does nothing");
			} finally {
				await maintainer.stop();
			}
		});

		await t.test("the periodic check waits out its interval, and does not retry a skip that cannot clear by itself", async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			let free: number | null = 1024;
			const early = { passes: 0 };
			const tooSoon = retryingMaintainer(async () => free, [], early, 3_600_000);
			const blind = { passes: 0 };
			const unmeasurable = retryingMaintainer(async () => null, [], blind, 0);
			try {
				await tooSoon.runAfterStart();
				free = 100 * GIB;
				await tooSoon.checkManifests();
				assert.equal(early.passes, 1, "not yet: the last attempt was moments ago");
				assert.equal(await indexExists(indexName), false);
				await unmeasurable.runAfterStart();
				await unmeasurable.checkManifests();
				assert.equal(blind.passes, 1, "free space that cannot be measured is not checked again by the sweep");
			} finally {
				await tooSoon.stop();
				await unmeasurable.stop();
			}
		});

		await t.test("a build that runs past its deadline is cancelled and says so", { timeout: 30_000 }, async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			const writer = await holdWriter();
			let running: ReturnType<typeof build> | undefined;
			try {
				output.length = 0;
				running = build({
					cleanupLockTimeoutMs: 300,
					deadlineMs: 600,
					lockTimeoutMs: 0,
				} as Partial<RelationKeyIndexBuildOptions>);
				const settled = await running;
				assert.equal(settled.exitCode, 2);
				assert.match(settled.skipped[0]?.reason ?? "", /deadline/);
				assert.equal(settled.skipped[0]?.retryable, true, "a slow volume can recover: a later pass, with a longer deadline, tries again");
				assert.equal(settled.skipped[0]?.deadlineMs, 600, "the skip says which deadline was hit");
				assert.equal(await buildsRunning(), 0);
			} finally {
				await writer.release();
				await running?.catch(() => undefined);
			}
			const repaired = await build();
			assert.equal(repaired.exitCode, 0, output.join("\n"));
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			await build();
		});

		await t.test("a drop that open transactions block is a retryable skip, retried until it works; any other drop error is a failure", async () => {
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			assert.equal((await build()).exitCode, 0, output.join("\n"));
			const stateOf = async () => {
				const all = await withPoolSession((session) =>
					readDeclaredRelationKeyIndexes(session).then((declared) =>
						readRelationKeyIndexStatuses(session, declared),
					),
				);
				return all.find((status) => status.index.field === "message_id")?.state;
			};
			// An interrupted build left it invalid, and an open write transaction blocks the drop that repairs it.
			const flagged = await postgresQuery(
				"UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)",
				[indexName],
			);
			assert.equal(flagged.rowCount, 1);
			assert.equal(await stateOf(), "invalid", "set invalid by the test");
			const writer = await holdWriter();
			try {
				output.length = 0;
				const blocked = await build({ lockTimeoutMs: 300 });
				assert.equal(blocked.exitCode, 2, output.join("\n"));
				assert.equal(blocked.failed.length, 0, "a blocked drop is a skip, not a failure");
				assert.equal(blocked.skipped[0]?.retryable, true);
				assert.match(blocked.skipped[0]?.reason ?? "", /before dropping/);
				assert.equal(await stateOf(), "invalid", "nothing was changed");

				// The server's own pass schedules the retry; the receipt does not read as settled. This maintainer's first
				// retry is an hour away and its timer is cleared by stop(), so it cannot fire before the assertion, however
				// slow the machine: nothing in this block waits on the clock.
				const scheduling = { passes: 0 };
				const scheduled = retryingMaintainer(BIG_DISK, [3_600_000], scheduling);
				try {
					await scheduled.runAfterStart();
					assert.equal(scheduling.passes, 1);
					const report = await withPoolSession((session) =>
						readRelationKeyIndexReport(session),
					);
					assert.equal(report.maintenance?.retry?.state, "scheduled");
					assert.equal(scheduling.passes, 1, "the hour-long retry has not fired");
				} finally {
					await scheduled.stop();
				}

				// A second maintainer, with a short retry, shows that the retry repairs the index once the transaction ends.
				// It asserts only the outcome, polled with a deadline, never the receipt in between.
				const repairing = { passes: 0 };
				const maintainer = retryingMaintainer(BIG_DISK, [100, 100, 100, 100], repairing);
				try {
					await maintainer.runAfterStart();
					assert.equal(await stateOf(), "invalid", "still blocked by the open transaction");
					await writer.release();
					await untilTrue("the retry dropped the invalid index and rebuilt it", async () => (await stateOf()) === "ok");
					assert.ok(repairing.passes >= 2);
				} finally {
					await maintainer.stop();
				}
			} finally {
				await writer.release();
			}

			// A drop that fails for another reason is a failure of that index, with the reason.
			await postgresQuery(`DROP INDEX IF EXISTS ${indexName}`);
			await postgresQuery(
				`ALTER TABLE records ADD CONSTRAINT ${indexName} UNIQUE (connector_instance_id, stream, record_key)`,
			);
			try {
				assert.equal(await stateOf(), "different", "constraint index");
				output.length = 0;
				const refused = await build();
				assert.equal(refused.exitCode, 1, output.join("\n"));
				assert.equal(refused.failed[0]?.field, "message_id");
				assert.match(refused.failed[0]?.error ?? "", /dropping .*constraint/i);
				assert.equal(refused.skipped.length, 0, "not a skip, so nothing retries it");
			} finally {
				await postgresQuery(
					`ALTER TABLE records DROP CONSTRAINT ${indexName}`,
				);
			}
			await build();
		});

		await t.test("the record read returns the same child as before the index existed", async () => {
			const record = (await _getRecord(
				connectorId,
				parentStream,
				"m_target",
				grant,
				manifest,
				{
					expand: "message_bodies",
				},
			)) as {
				expanded?: {
					message_bodies?: {
						id: string;
						data?: Record<string, unknown>;
					} | null;
				};
			};
			assert.equal(record.expanded?.message_bodies?.id, "b_target");
			assert.equal(
				record.expanded?.message_bodies?.data?.body_text,
				"the body",
			);
		});
	});
}

if (POSTGRES_URL) {
	// The bounded statements (`CREATE`/`DROP INDEX CONCURRENTLY`) are cancelled from a second connection. These tests use a
	// plain `pg_sleep` for the statement: what is under test is the cancel, not the index.
	const within = async <T,>(label: string, work: Promise<T>, ms = 15_000): Promise<T> => {
		let timer: NodeJS.Timeout | undefined;
		try {
			return await Promise.race([
				work,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error(`${label}: still waiting after ${ms} ms`)), ms);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
	const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	const withSession = async (
		run: (session: { client: pg.Client; observer: pg.Client; pid: number }) => Promise<void>,
	) => {
		const client = new pg.Client({ connectionString: POSTGRES_URL });
		const observer = new pg.Client({ connectionString: POSTGRES_URL });
		await client.connect();
		await observer.connect();
		try {
			const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
			await run({ client, observer, pid });
		} finally {
			await client.end().catch(() => undefined);
			await observer.end().catch(() => undefined);
		}
	};
	const isRunning = async (observer: pg.Client, pid: number, marker: string) =>
		((
			await observer.query(
				"SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND query LIKE $2",
				[pid, `%${marker}%`],
			)
		).rowCount ?? 0) > 0;
	const waitUntil = async (label: string, until: () => Promise<boolean>) => {
		const stop = Date.now() + 10_000;
		while (!(await until())) {
			assert.ok(Date.now() < stop, `${label}: never happened`);
			await pause(10);
		}
	};

	test("a cancel that reaches the server after its statement ended does not cancel the next statement", async () => {
		await withSession(async ({ client, observer, pid }) => {
			let rpcs = 0;
			const lateCancel = async (_url: string, backendPid: number) => {
				rpcs += 1;
				// The request is slow to arrive: it lands only once the first statement is over, and a moment later.
				await waitUntil("the first statement ends", async () => !(await isRunning(observer, backendPid, "pg_sleep(0.3)")));
				await pause(40);
				await observer.query("SELECT pg_cancel_backend($1)", [backendPid]);
				return "delivered" as const;
			};
			const stop = new AbortController();
			const first = runBounded({
				cancel: lateCancel,
				client,
				databaseUrl: POSTGRES_URL as string,
				deadlineMs: null,
				pid,
				signal: stop.signal,
				sql: "SELECT pg_sleep(0.3)",
			});
			await waitUntil("the first statement starts", () => isRunning(observer, pid, "pg_sleep(0.3)"));
			stop.abort();
			const firstResult = await within("the first statement", first);
			assert.equal(firstResult.ok, true, "the cancel was too late: the first statement finished");
			// What the caller runs next on this connection: the build, or the cleanup drop after it.
			const next = await within(
				"the next statement",
				client.query("SELECT pg_sleep(1.5)").then(
					() => null,
					(error: unknown) => error,
				),
			);
			assert.equal(next, null, `the next statement was cancelled by the earlier statement's cancel: ${String(next)}`);
			assert.equal(rpcs, 1);
		});
	});

	test("one cancel request is in flight at a time for a statement, however many ticks pass", async () => {
		await withSession(async ({ client, observer, pid }) => {
			let rpcs = 0;
			let release: () => void = () => undefined;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const slowCancel = async () => {
				rpcs += 1;
				await gate;
				return "delivered" as const;
			};
			const stop = new AbortController();
			const run = runBounded({
				cancel: slowCancel,
				cancelRetryMs: 20,
				client,
				databaseUrl: POSTGRES_URL as string,
				deadlineMs: null,
				pid,
				signal: stop.signal,
				sql: "SELECT pg_sleep(0.4)",
			});
			await waitUntil("the statement starts", () => isRunning(observer, pid, "pg_sleep(0.4)"));
			stop.abort();
			await waitUntil("the statement ends", async () => !(await isRunning(observer, pid, "pg_sleep(0.4)")));
			assert.equal(rpcs, 1, "retry ticks started more cancel requests while one was still in flight");
			release();
			await within("the statement's result", run);
		});
	});

	test("with cancel requests that never succeed, a statement still ends at its deadline", async () => {
		await withSession(async ({ client, pid }) => {
			const startedAt = Date.now();
			const result = await within(
				"the statement",
				runBounded({
					cancel: async () => "not_sent" as const,
					cancelRetryMs: 50,
					client,
					databaseUrl: POSTGRES_URL as string,
					deadlineMs: 500,
					pid,
					signal: undefined,
					sql: "SELECT pg_sleep(4)",
				}),
			);
			assert.ok(result, "the statement ran its full 4 s instead of ending at the deadline");
			assert.equal(result.retired, false, "no cancel request was sent, so nothing about the connection is in doubt");
			assert.equal(result.deadlineHit, true);
			assert.equal((result.error as { code?: string }).code, "57014");
			assert.ok(Date.now() - startedAt < 3000, `ended after ${Date.now() - startedAt} ms`);
			const shown = await client.query("SHOW statement_timeout");
			assert.equal(shown.rows[0].statement_timeout, "0", "the connection's statement timeout is reset after the statement");
		});
	});

	test("a cancel request to a server that never answers gives up", async () => {
		const sockets: net.Socket[] = [];
		const silent = net.createServer((socket) => {
			sockets.push(socket);
		});
		await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
		try {
			const { port } = silent.address() as net.AddressInfo;
			const outcome = await within(
				"the cancel request",
				cancelBackend(`postgres://nobody@127.0.0.1:${port}/none`, 1, 300),
				5000,
			);
			assert.equal(outcome, "not_sent", "it never got as far as asking");
		} finally {
			for (const socket of sockets) {
				socket.destroy();
			}
			await new Promise<void>((resolve) => silent.close(() => resolve()));
		}
	});

	const spyOnQueries = (client: pg.Client) => {
		const sent: string[] = [];
		const real = client.query.bind(client) as (...args: unknown[]) => unknown;
		(client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
			const first = args[0];
			sent.push(typeof first === "string" ? first : String((first as { text?: string })?.text));
			return real(...args);
		};
		return sent;
	};
	const unconfirmed = (observer: pg.Client) => async (_url: string, backendPid: number) => {
		// The server accepts the cancel; the reply is lost.
		await observer.query("SELECT pg_cancel_backend($1)", [backendPid]);
		return "unknown" as const;
	};

	test("a cancel whose outcome is unknown retires the connection: nothing more runs on it", async () => {
		await withSession(async ({ client, observer, pid }) => {
			const sent = spyOnQueries(client);
			const stop = new AbortController();
			const run = runBounded({
				cancel: unconfirmed(observer),
				client,
				databaseUrl: POSTGRES_URL as string,
				deadlineMs: 60_000,
				pid,
				signal: stop.signal,
				sql: "SELECT pg_sleep(2)",
			});
			await waitUntil("the statement starts", () => isRunning(observer, pid, "pg_sleep(2)"));
			stop.abort();
			const result = await within("the statement", run);
			assert.ok(result, "the accepted cancel ended the statement");
			assert.equal(result.retired, true);
			assert.equal(sent.at(-1), "SELECT pg_sleep(2)", `a statement ran on the retired connection: ${sent.join(" | ")}`);
		});
	});

	test("a cancel whose outcome is unknown retires the connection even when its statement finished", async () => {
		await withSession(async ({ client, observer, pid }) => {
			const sent = spyOnQueries(client);
			const stop = new AbortController();
			const run = runBounded({
				cancel: async () => "unknown" as const,
				client,
				databaseUrl: POSTGRES_URL as string,
				deadlineMs: 60_000,
				pid,
				signal: stop.signal,
				sql: "SELECT pg_sleep(0.3)",
			});
			await waitUntil("the statement starts", () => isRunning(observer, pid, "pg_sleep(0.3)"));
			stop.abort();
			const result = await within("the statement", run);
			assert.ok(result, "a retired connection is reported even after a statement that worked");
			assert.equal(result.retired, true);
			assert.equal(result.error, null);
			assert.equal(sent.at(-1), "SELECT pg_sleep(0.3)", `a statement ran on the retired connection: ${sent.join(" | ")}`);
		});
	});

	test("a statement timeout that cannot be reset retires the connection", async () => {
		await withSession(async ({ client, pid }) => {
			const realQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
			(client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) =>
				args[0] === "SET statement_timeout = 0"
					? Promise.reject(new Error("connection lost"))
					: realQuery(...args);
			const result = await within(
				"the statement",
				runBounded({
					client,
					databaseUrl: POSTGRES_URL as string,
					deadlineMs: 60_000,
					pid,
					signal: undefined,
					sql: "SELECT 1",
				}),
			);
			assert.ok(result, "a retired connection is reported even after a statement that worked");
			assert.equal(result.retired, true, "the session may still carry the short timeout");
		});
	});

	test("a statement whose time is already used up is not submitted", async () => {
		await withSession(async ({ client, pid }) => {
			const sent = spyOnQueries(client);
			const result = await within(
				"the statement",
				runBounded({
					client,
					databaseUrl: POSTGRES_URL as string,
					deadlineMs: 0,
					pid,
					signal: undefined,
					sql: "SELECT pg_sleep(0.1)",
				}),
			);
			assert.ok(result);
			assert.equal(result.deadlineHit, true);
			assert.equal(result.retired, false);
			assert.deepEqual(sent, [], "something was sent to the server although the deadline had passed");
		});
	});

	test("a cancel request is delivered, not sent, or unknown, and says which", async () => {
		await withSession(async ({ client, observer, pid }) => {
			assert.equal(await cancelBackend(POSTGRES_URL as string, pid), "delivered");
			// A server that accepts the cancel and loses the reply: a proxy that stops passing the server's answers
			// once the client has sent its query.
			const target = new URL(POSTGRES_URL as string);
			const sockets: net.Socket[] = [];
			const proxy = net.createServer((socket) => {
				const upstream = net.connect(Number(target.port || 5432), target.hostname);
				sockets.push(socket, upstream);
				let blackhole = false;
				socket.on("data", (chunk) => {
					if (chunk[0] === 0x50) {
						blackhole = true;
					}
					upstream.write(chunk);
				});
				upstream.on("data", (chunk) => {
					if (!blackhole) {
						socket.write(chunk);
					}
				});
				socket.on("error", () => undefined);
				upstream.on("error", () => undefined);
			});
			await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
			try {
				const through = new URL(POSTGRES_URL as string);
				through.hostname = "127.0.0.1";
				through.port = String((proxy.address() as net.AddressInfo).port);
				const sleeping = client.query("SELECT pg_sleep(5)").then(
					() => null,
					(error: unknown) => error as { code?: string },
				);
				await waitUntil("the statement starts", () => isRunning(observer, pid, "pg_sleep(5)"));
				const outcome = await within("the cancel request", cancelBackend(through.toString(), pid, 400));
				assert.equal(outcome, "unknown", "the query was sent and no answer came back");
				const ended = await within("the cancelled statement", sleeping);
				assert.equal(ended?.code, "57014", "the server did accept the cancel");
			} finally {
				for (const socket of sockets) {
					socket.destroy();
				}
				await new Promise<void>((resolve) => proxy.close(() => resolve()));
			}
		});
	});

	test("a cancel request to a connection that goes silent after the query returns unknown within its timeout", async () => {
		// A black-holed path: the query reaches the server, no answer comes back, and the far side never closes, not even
		// when the client says it is done. Closing the sender must not wait for it.
		const target = new URL(POSTGRES_URL as string);
		const sockets: net.Socket[] = [];
		const proxy = net.createServer({ allowHalfOpen: true }, (socket) => {
			const upstream = net.connect(Number(target.port || 5432), target.hostname);
			sockets.push(socket, upstream);
			let blackhole = false;
			socket.on("data", (chunk) => {
				if (chunk[0] === 0x50) {
					blackhole = true;
				}
				if (!blackhole || chunk[0] === 0x50) {
					upstream.write(chunk);
				}
			});
			upstream.on("data", (chunk) => {
				if (!blackhole) {
					socket.write(chunk);
				}
			});
			socket.on("error", () => undefined);
			upstream.on("error", () => undefined);
		});
		await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
		try {
			const through = new URL(POSTGRES_URL as string);
			through.hostname = "127.0.0.1";
			through.port = String((proxy.address() as net.AddressInfo).port);
			const startedAt = Date.now();
			const outcome = await within("the cancel request", cancelBackend(through.toString(), 1, 400), 4000);
			assert.equal(outcome, "unknown");
			assert.ok(Date.now() - startedAt < 3000, `took ${Date.now() - startedAt} ms for a 400 ms bound`);
		} finally {
			for (const socket of sockets) {
				socket.destroy();
			}
			await new Promise<void>((resolve) => proxy.close(() => resolve()));
		}
	});
}
