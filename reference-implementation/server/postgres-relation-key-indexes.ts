// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import {
	getPostgresLockPool,
	RECORDS_RELATION_KEY_INDEX_PREFIX,
} from "./postgres-storage.ts";

/**
 * A record's relationship to its parent is stored in the child record's own JSON (`message_bodies.message_id`).
 * Reading a record with `expand[]=message_bodies`, or listing `filter[message_id]=…`, therefore asks `records` for
 * "rows of this stream whose `record_json->>'message_id'` is X". With no index on that expression the answer is a
 * walk over every row of the child stream, decompressing each row's TOASTed `record_json` to compare one field.
 * On an instance with about 140,000 Gmail messages that walk took 2.5 to 6 seconds and was the whole cost of
 * opening one message.
 *
 * One partial expression index per declared foreign-key field name turns the lookup into a keyed probe. The key
 * order `(connector_instance_id, stream, field)` matches the equality predicates every relationship read carries,
 * and the `IS NOT NULL` predicate keeps the index to the rows that carry the field at all.
 */

const RELATION_KEY_INDEX_LOCK_NAMESPACE = 482_571;
const RELATION_KEY_INDEX_NAME_SLUG_MAX = 24;

/** A connector manifest as read from the catalog: only `streams[].relationships[].foreign_key` is consulted. */
type ManifestWithRelationships = object;

type StorageLog = (message: string) => void;

function arrayOf(value: unknown): readonly unknown[] {
	return Array.isArray(value) ? value : [];
}

/** The distinct JSON field names that connector manifests declare as relationship foreign keys, in a stable order. */
export function relationKeyFieldsFromManifests(
	manifests: readonly ManifestWithRelationships[],
): string[] {
	const fields = new Set<string>();
	for (const manifest of manifests) {
		for (const stream of arrayOf((manifest as { streams?: unknown }).streams)) {
			for (const relationship of arrayOf(
				(stream as { relationships?: unknown } | null)?.relationships,
			)) {
				const field = (relationship as { foreign_key?: unknown } | null)
					?.foreign_key;
				if (typeof field === "string" && field.length > 0) {
					fields.add(field);
				}
			}
		}
	}
	return [...fields].sort();
}

/** `idx_pg_records_relkey_<slug>_<hash>`: a readable slug plus a hash, so two field names never share a name. */
export function relationKeyIndexName(field: string): string {
	const slug = field
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, RELATION_KEY_INDEX_NAME_SLUG_MAX);
	const hash = createHash("sha256").update(field).digest("hex").slice(0, 8);
	return `${RECORDS_RELATION_KEY_INDEX_PREFIX}${slug ? `${slug}_` : ""}${hash}`;
}

/** The expression the relationship reads in `postgres-records.ts` use (`jsonStringExpr`); the planner matches it textually. */
function relationKeyExpression(field: string): string {
	return `(record_json->>'${field.replace(/'/g, "''")}')`;
}

function relationKeyIndexLockKey(field: string): number {
	return createHash("sha256").update(`relkey:${field}`).digest().readInt32BE(0);
}

/**
 * Build the index for one field if it is missing. `CREATE INDEX CONCURRENTLY` takes no write lock on `records`, so
 * ingest and reads continue during the build. An interrupted concurrent build leaves an invalid index that
 * `IF NOT EXISTS` would keep forever, so an invalid one is dropped (concurrently) and rebuilt. A session advisory
 * lock keeps two server processes from building the same index at once.
 */
export async function ensurePostgresRelationKeyIndex(
	field: string,
	log: StorageLog = () => undefined,
): Promise<void> {
	const name = relationKeyIndexName(field);
	const expression = relationKeyExpression(field);
	const client = await getPostgresLockPool().connect();
	try {
		await client.query("SELECT pg_advisory_lock($1, $2)", [
			RELATION_KEY_INDEX_LOCK_NAMESPACE,
			relationKeyIndexLockKey(field),
		]);
		try {
			const existing = await client.query<{ valid: boolean }>(
				`SELECT ix.indisvalid AS valid
           FROM pg_class idx
           JOIN pg_namespace ns ON ns.oid = idx.relnamespace
           JOIN pg_index ix ON ix.indexrelid = idx.oid
          WHERE ns.nspname = current_schema()
            AND idx.relname = $1
          LIMIT 1`,
				[name],
			);
			if (existing.rows[0]?.valid === true) {
				return;
			}
			if ((existing.rowCount ?? 0) > 0) {
				log(
					`[PDPP] Records migration: dropping invalid relationship-key index ${name} before rebuild`,
				);
				await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
			}
			log(`[PDPP] Records migration: building relationship-key index ${name}`);
			const startedAt = Date.now();
			// A build over millions of rows outlasts the pool's default statement timeout; scope the lift to this session.
			await client.query("SET statement_timeout = 0");
			try {
				await client.query(
					`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name}
             ON records (connector_instance_id, stream, ${expression})
             WHERE ${expression} IS NOT NULL`,
				);
			} finally {
				await client.query("RESET statement_timeout").catch(() => undefined);
			}
			log(
				`[PDPP] Records migration: ${name} ready in ${Math.round((Date.now() - startedAt) / 1000)}s`,
			);
		} finally {
			await client
				.query("SELECT pg_advisory_unlock($1, $2)", [
					RELATION_KEY_INDEX_LOCK_NAMESPACE,
					relationKeyIndexLockKey(field),
				])
				.catch(() => undefined);
		}
	} finally {
		client.release();
	}
}

/**
 * Build the index for every foreign-key field the installed connectors declare. Fields already ensured by this
 * process are skipped, so the periodic call costs one manifest read. A failed build is retried on the next call.
 */
export function createRelationKeyIndexMaintainer({
	listManifests,
	log,
	ensureIndex = ensurePostgresRelationKeyIndex,
}: {
	listManifests: () => Promise<readonly ManifestWithRelationships[]>;
	log: StorageLog;
	ensureIndex?: (field: string, log: StorageLog) => Promise<void>;
}): { run: () => Promise<void> } {
	const ensured = new Set<string>();
	let inFlight: Promise<void> | null = null;
	async function runOnce(): Promise<void> {
		const fields = relationKeyFieldsFromManifests(await listManifests()).filter(
			(field) => !ensured.has(field),
		);
		for (const field of fields) {
			await ensureIndex(field, log);
			ensured.add(field);
		}
	}
	return {
		run() {
			inFlight ??= runOnce().finally(() => {
				inFlight = null;
			});
			return inFlight;
		},
	};
}
