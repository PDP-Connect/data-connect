// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

export interface PostgresCatalogQueryable {
	query: (
		queryText: string,
		values?: unknown[],
	) => Promise<{ rows: unknown[] }>;
}

export const POSTGRES_TEST_TEMPLATE_INITIAL_SCHEMA_GENERATION = "0";
export const POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_TABLE =
	"pdpp_test_guard.pdpp_test_template_schema_generation";
export const POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_EVENT_TRIGGER =
	"pdpp_test_template_schema_generation";
export const POSTGRES_TEST_TEMPLATE_MIGRATION_LEDGER_TRIGGER =
	"pdpp_test_template_migration_ledger";
export const POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_FUNCTION =
	"bump_template_schema_generation_for_ddl";
export const POSTGRES_TEST_TEMPLATE_MIGRATION_LEDGER_FUNCTION =
	"bump_template_schema_generation_for_migration_ledger";

const BOOTSTRAP_CATALOG_QUERY = `
SELECT
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'name', c.relname,
      'kind', c.relkind,
      'persistence', c.relpersistence,
      'is_partition', c.relispartition,
      'partition_key', CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) ELSE NULL END,
      'partition_bound', CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) ELSE NULL END,
      'options', c.reloptions,
      'row_security', c.relrowsecurity,
      'force_row_security', c.relforcerowsecurity,
      'view_definition', CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid, true) ELSE NULL END
    ) ORDER BY c.relname)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      AND c.relname <> 'pdpp_test_template_clone_state'
  ), '[]'::jsonb) AS relations,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table_name', table_name,
      'column_name', column_name,
      'data_type', data_type,
      'udt_schema', udt_schema,
      'udt_name', udt_name,
      'is_nullable', is_nullable,
      'column_default', column_default,
      'collation_name', collation_name,
      'is_identity', is_identity,
      'identity_generation', identity_generation,
      'is_generated', is_generated,
      'generation_expression', generation_expression,
      'character_maximum_length', character_maximum_length,
      'numeric_precision', numeric_precision,
      'numeric_scale', numeric_scale
    ) ORDER BY table_name, ordinal_position)
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name <> 'pdpp_test_template_clone_state'
  ), '[]'::jsonb) AS columns,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table_name', tablename,
      'index_name', indexname,
      'definition', indexdef
    ) ORDER BY tablename, indexname)
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename <> 'pdpp_test_template_clone_state'
      AND NOT (indexname = ANY($1::text[]))
      AND NOT (indexname LIKE ANY($2::text[]))
      AND NOT EXISTS (
        SELECT 1
          FROM jsonb_to_recordset($3::jsonb) AS ignored(table_name text, name_pattern text)
         WHERE ignored.table_name = tablename AND indexname ~ ignored.name_pattern
      )
  ), '[]'::jsonb) AS indexes,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'sequence_name', c.relname,
      'data_type', format_type(s.seqtypid, NULL),
      'start_value', s.seqstart,
      'minimum_value', s.seqmin,
      'maximum_value', s.seqmax,
      'increment', s.seqincrement,
      'cache_size', s.seqcache,
      'cycle', s.seqcycle
    ) ORDER BY c.relname)
    FROM pg_sequence s
    JOIN pg_class c ON c.oid = s.seqrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname <> 'pdpp_test_template_clone_state'
  ), '[]'::jsonb) AS sequences,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'parent', parent.relname,
      'child', child.relname,
      'position', i.inhseqno
    ) ORDER BY parent.relname, child.relname, i.inhseqno)
    FROM pg_inherits i
    JOIN pg_class parent ON parent.oid = i.inhparent
    JOIN pg_class child ON child.oid = i.inhrelid
    JOIN pg_namespace n ON n.oid = child.relnamespace
    WHERE n.nspname = 'public'
      AND parent.relname <> 'pdpp_test_template_clone_state'
      AND child.relname <> 'pdpp_test_template_clone_state'
  ), '[]'::jsonb) AS inheritance,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table_name', c.relname,
      'name', con.conname,
      'type', con.contype,
      'definition', pg_get_constraintdef(con.oid, true),
      'validated', con.convalidated,
      'deferrable', con.condeferrable,
      'initially_deferred', con.condeferred
    ) ORDER BY c.relname, con.conname)
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname <> 'pdpp_test_template_clone_state'
  ), '[]'::jsonb) AS constraints,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table_name', c.relname,
      'name', t.tgname,
      'definition', pg_get_triggerdef(t.oid, true)
    ) ORDER BY c.relname, t.tgname)
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname <> 'pdpp_test_template_clone_state'
      AND t.tgname <> 'pdpp_test_template_migration_ledger'
      AND NOT t.tgisinternal
  ), '[]'::jsonb) AS triggers,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table_name', c.relname,
      'name', p.polname,
      'permissive', p.polpermissive,
      'roles', p.polroles,
      'using', pg_get_expr(p.polqual, p.polrelid),
      'with_check', pg_get_expr(p.polwithcheck, p.polrelid)
    ) ORDER BY c.relname, p.polname)
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname <> 'pdpp_test_template_clone_state'
  ), '[]'::jsonb) AS policies,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'name', p.proname,
      'kind', p.prokind,
      'identity_arguments', pg_get_function_identity_arguments(p.oid),
      'definition', pg_get_functiondef(p.oid)
    ) ORDER BY p.proname, pg_get_function_identity_arguments(p.oid))
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
  ), '[]'::jsonb) AS functions,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'name', t.typname,
      'kind', t.typtype,
      'not_null', t.typnotnull,
      'default', t.typdefault,
      'base_type', pg_catalog.format_type(t.typbasetype, t.typtypmod),
      'enum_labels', (
        SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder)
        FROM pg_enum e
        WHERE e.enumtypid = t.oid
      )
    ) ORDER BY t.typname)
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype IN ('d', 'e')
  ), '[]'::jsonb) AS types,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'name', e.extname,
      'version', e.extversion,
      'schema', n.nspname
    ) ORDER BY e.extname)
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
  ), '[]'::jsonb) AS extensions,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'migration_id', migration_id,
      'status', status,
      'cursor', cursor,
      'changed_rows', changed_rows
    ) ORDER BY migration_id)
    FROM public.storage_migration_ledger
  ), '[]'::jsonb) AS migrations
`;

// Keep this check to one small query per boot. Saved trigger and handler
// OID/xmin values catch disable/re-enable or replacement. Commands that target
// event triggers do not fire them, and a replaced handler could stop counting.
const TEMPLATE_CLONE_STATE_QUERY = `
SELECT
  state.schema_version,
  state.template_identity_digest,
  generation.generation::text AS schema_generation,
  EXISTS (
    SELECT 1
    FROM pg_event_trigger
    WHERE evtname = '${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_EVENT_TRIGGER}'
      AND evtenabled = 'O'
  ) AS schema_ddl_tracker_active,
  generation.ddl_tracker_oid::text = (
    SELECT oid::text
    FROM pg_event_trigger
    WHERE evtname = '${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_EVENT_TRIGGER}'
  )
    AND generation.ddl_tracker_xmin = (
      SELECT xmin::text
      FROM pg_event_trigger
      WHERE evtname = '${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_EVENT_TRIGGER}'
    ) AS schema_ddl_tracker_unchanged,
  generation.ddl_function_oid::text = (
    SELECT oid::text
    FROM pg_proc
    WHERE pronamespace = to_regnamespace('pdpp_test_guard')
      AND proname = '${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_FUNCTION}'
      AND pronargs = 0
  )
    AND generation.ddl_function_xmin = (
      SELECT xmin::text
      FROM pg_proc
      WHERE pronamespace = to_regnamespace('pdpp_test_guard')
        AND proname = '${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_FUNCTION}'
        AND pronargs = 0
    ) AS schema_ddl_function_unchanged,
  EXISTS (
    SELECT 1
    FROM pg_trigger ledger_trigger
    WHERE ledger_trigger.tgrelid = to_regclass('public.storage_migration_ledger')
      AND ledger_trigger.tgname = '${POSTGRES_TEST_TEMPLATE_MIGRATION_LEDGER_TRIGGER}'
      AND ledger_trigger.tgenabled = 'A'
      AND NOT ledger_trigger.tgisinternal
  ) AS migration_ledger_tracker_active,
  generation.ledger_tracker_oid::text = (
    SELECT oid::text
    FROM pg_trigger
    WHERE tgrelid = to_regclass('public.storage_migration_ledger')
      AND tgname = '${POSTGRES_TEST_TEMPLATE_MIGRATION_LEDGER_TRIGGER}'
      AND NOT tgisinternal
  )
    AND generation.ledger_tracker_xmin = (
      SELECT xmin::text
      FROM pg_trigger
      WHERE tgrelid = to_regclass('public.storage_migration_ledger')
        AND tgname = '${POSTGRES_TEST_TEMPLATE_MIGRATION_LEDGER_TRIGGER}'
        AND NOT tgisinternal
  ) AS migration_ledger_tracker_unchanged,
  generation.ledger_function_oid::text = (
    SELECT oid::text
    FROM pg_proc
    WHERE pronamespace = to_regnamespace('pdpp_test_guard')
      AND proname = '${POSTGRES_TEST_TEMPLATE_MIGRATION_LEDGER_FUNCTION}'
      AND pronargs = 0
  )
    AND generation.ledger_function_xmin = (
      SELECT xmin::text
      FROM pg_proc
      WHERE pronamespace = to_regnamespace('pdpp_test_guard')
        AND proname = '${POSTGRES_TEST_TEMPLATE_MIGRATION_LEDGER_FUNCTION}'
        AND pronargs = 0
    ) AS migration_ledger_function_unchanged
FROM public.pdpp_test_template_clone_state state
LEFT JOIN ${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_TABLE} generation
  ON generation.singleton = true
WHERE state.singleton = true
`;

export interface PostgresTemplateCloneState {
	schema_ddl_tracker_active: boolean;
	schema_ddl_tracker_unchanged: boolean;
	schema_ddl_function_unchanged: boolean;
	schema_generation: string | null;
	schema_version: string;
	template_identity_digest: string;
	migration_ledger_tracker_active: boolean;
	migration_ledger_tracker_unchanged: boolean;
	migration_ledger_function_unchanged: boolean;
}

export interface PostgresBootstrapFingerprintOptions {
	ignoredIndexNames?: readonly string[];
	/** SQL LIKE patterns: `_` and `%` are wildcards, so a prefix that contains `_` matches more than itself. */
	ignoredIndexLikePatterns?: readonly string[];
	/** Indexes on one named table whose names match a POSIX regular expression, anchored by the pattern itself. */
	ignoredTableIndexPatterns?: readonly { readonly namePattern: string; readonly table: string }[];
}

export interface PostgresBootstrapSchemaState {
	schemaVersion: string;
	templateCloneState: PostgresTemplateCloneState | null;
}

/**
 * Fingerprint the bootstrap-managed schema and durable migration receipts.
 * Test-runner clone metadata is excluded because cold databases do not have
 * it; when present, it is read separately and never affects schema equality.
 * Concurrent read indexes and HNSW indexes have separate post-listen
 * maintenance owners, so their presence does not change whether schema
 * bootstrap has already been applied.
 */
export async function readPostgresBootstrapSchemaState(
	queryable: PostgresCatalogQueryable,
	{
		ignoredIndexNames = [],
		ignoredIndexLikePatterns = [],
		ignoredTableIndexPatterns = [],
	}: PostgresBootstrapFingerprintOptions = {},
): Promise<PostgresBootstrapSchemaState> {
	const { rows } = await queryable.query(BOOTSTRAP_CATALOG_QUERY, [
		ignoredIndexNames,
		ignoredIndexLikePatterns,
		JSON.stringify(
			ignoredTableIndexPatterns.map(({ table, namePattern }) => ({
				name_pattern: namePattern,
				table_name: table,
			})),
		),
	]);
	if (rows.length !== 1) {
		throw new Error(
			`expected one PostgreSQL catalog fingerprint row, received ${rows.length}`,
		);
	}
	const catalog = rows[0] as Record<string, unknown>;
	const templateCloneState = await readPostgresTemplateCloneState(queryable);
	const schemaVersion = createHash("sha256")
		.update(JSON.stringify({ version: 5, catalog }))
		.digest("hex");
	return { schemaVersion, templateCloneState };
}

export async function readPostgresTemplateCloneState(
	queryable: PostgresCatalogQueryable,
): Promise<PostgresTemplateCloneState | null> {
	try {
		const { rows } = await queryable.query(TEMPLATE_CLONE_STATE_QUERY);
		const row = rows[0] as Record<string, unknown> | undefined;
		if (
			typeof row?.schema_version !== "string" ||
			typeof row.template_identity_digest !== "string"
		) {
			return null;
		}
		return {
			schema_ddl_tracker_active: row.schema_ddl_tracker_active === true,
			schema_ddl_tracker_unchanged: row.schema_ddl_tracker_unchanged === true,
			schema_ddl_function_unchanged: row.schema_ddl_function_unchanged === true,
			schema_generation:
				typeof row.schema_generation === "string"
					? row.schema_generation
					: null,
			schema_version: row.schema_version,
			template_identity_digest: row.template_identity_digest,
			migration_ledger_tracker_active:
				row.migration_ledger_tracker_active === true,
			migration_ledger_tracker_unchanged:
				row.migration_ledger_tracker_unchanged === true,
			migration_ledger_function_unchanged:
				row.migration_ledger_function_unchanged === true,
		};
	} catch (error) {
		const code = (error as { code?: unknown } | null)?.code;
		if (code === "42P01" || code === "42703" || code === "3F000") return null;
		throw error;
	}
}

export async function computePostgresBootstrapSchemaFingerprint(
	queryable: PostgresCatalogQueryable,
	options: PostgresBootstrapFingerprintOptions = {},
): Promise<string> {
	return (await readPostgresBootstrapSchemaState(queryable, options))
		.schemaVersion;
}
