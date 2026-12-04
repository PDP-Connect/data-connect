// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

export interface PostgresCatalogQueryable {
	query: (
		queryText: string,
		values?: unknown[],
	) => Promise<{ rows: unknown[] }>;
}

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
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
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
  ), '[]'::jsonb) AS columns,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table_name', tablename,
      'index_name', indexname,
      'definition', indexdef
    ) ORDER BY tablename, indexname)
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND NOT (indexname = ANY($1::text[]))
      AND NOT (indexname LIKE ANY($2::text[]))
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
    WHERE n.nspname = 'public' AND NOT t.tgisinternal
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
  ), '[]'::jsonb) AS migrations,
  (
    SELECT jsonb_build_object(
      'schema_version', schema_version,
      'template_identity_digest', template_identity_digest
    )
    FROM public.pdpp_test_template_clone_state
    WHERE singleton = true
  ) AS template_clone_state
`;

export interface PostgresTemplateCloneState {
	schema_version: string;
	template_identity_digest: string;
}

export interface PostgresBootstrapSchemaState {
	schemaVersion: string;
	templateCloneState: PostgresTemplateCloneState | null;
}

/**
 * Fingerprint the bootstrap-managed schema and durable migration receipts in
 * one catalog query. Concurrent read indexes and HNSW indexes have separate
 * post-listen maintenance owners, so their presence does not change whether
 * schema bootstrap has already been applied.
 */
export async function readPostgresBootstrapSchemaState(
	queryable: PostgresCatalogQueryable,
	{
		ignoredIndexNames = [],
		ignoredIndexLikePatterns = [],
	}: {
		ignoredIndexNames?: readonly string[];
		ignoredIndexLikePatterns?: readonly string[];
	} = {},
): Promise<PostgresBootstrapSchemaState> {
	const { rows } = await queryable.query(BOOTSTRAP_CATALOG_QUERY, [
		ignoredIndexNames,
		ignoredIndexLikePatterns,
	]);
	if (rows.length !== 1) {
		throw new Error(
			`expected one PostgreSQL catalog fingerprint row, received ${rows.length}`,
		);
	}
	const row = rows[0] as Record<string, unknown>;
	const { template_clone_state, ...catalog } = row;
	const templateCloneState =
		template_clone_state && typeof template_clone_state === "object"
			? (template_clone_state as PostgresTemplateCloneState)
			: null;
	const schemaVersion = createHash("sha256")
		.update(JSON.stringify({ version: 3, catalog }))
		.digest("hex");
	return { schemaVersion, templateCloneState };
}

export async function computePostgresBootstrapSchemaFingerprint(
	queryable: PostgresCatalogQueryable,
	options: {
		ignoredIndexNames?: readonly string[];
		ignoredIndexLikePatterns?: readonly string[];
	} = {},
): Promise<string> {
	return (await readPostgresBootstrapSchemaState(queryable, options))
		.schemaVersion;
}
