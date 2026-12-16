// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Restarting a large Postgres instance must not stall sync writes while the
 * schema is brought up to date: the newest-runs spine index is built with
 * CREATE INDEX CONCURRENTLY outside any transaction (the superseded index
 * is dropped only once the new one is valid, and an INVALID leftover from
 * an interrupted build is rebuilt), and the four semantic-proof triggers
 * are created only when missing or changed, so a second bootstrap issues
 * no DROP/CREATE TRIGGER for unchanged triggers.
 *
 * These tests drive the bootstrap DDL helpers with a recording fake client
 * (the statement list), so they run without a live Postgres; the helpers
 * are the exact code bootstrapPostgresSchema runs after its DDL batch.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ensurePostgresSemanticProofTriggers,
  ensurePostgresSpineEventsRunNewestIndex,
} from "../server/postgres-storage.ts";

const NEWEST = "idx_pg_spine_events_instance_run_newest";
const RECENT = "idx_pg_spine_events_instance_run_recent";

const TRIGGER_DEFINITIONS: Record<string, string> = {
  semantic_proof_after_insert:
    "CREATE TRIGGER semantic_proof_after_insert AFTER INSERT ON public.semantic_search_blob REFERENCING NEW TABLE AS semantic_new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.pdpp_invalidate_semantic_proof()",
  semantic_proof_after_update:
    "CREATE TRIGGER semantic_proof_after_update AFTER UPDATE ON public.semantic_search_blob REFERENCING OLD TABLE AS semantic_old_rows NEW TABLE AS semantic_new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.pdpp_invalidate_semantic_proof()",
  semantic_proof_after_delete:
    "CREATE TRIGGER semantic_proof_after_delete AFTER DELETE ON public.semantic_search_blob REFERENCING OLD TABLE AS semantic_old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.pdpp_invalidate_semantic_proof()",
  semantic_proof_after_truncate:
    "CREATE TRIGGER semantic_proof_after_truncate AFTER TRUNCATE ON public.semantic_search_blob FOR EACH STATEMENT EXECUTE FUNCTION public.pdpp_invalidate_semantic_proof()",
};

/** A recording client whose catalog answers track the DDL it is issued. */
class FakeBootstrapClient {
  statements: string[] = [];
  indexes = new Map<string, boolean>();
  triggers = new Map<string, string>();

  async query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const statement = sql.trim().replace(/\s+/g, " ");
    this.statements.push(statement);
    if (statement.includes("pg_get_triggerdef")) {
      const names = (params?.[0] as string[]) ?? [];
      const rows = names
        .filter((name) => this.triggers.has(name))
        .map((name) => ({ tgname: name, definition: this.triggers.get(name) }));
      return { rows, rowCount: rows.length };
    }
    if (statement.includes("indisvalid")) {
      const names = (params?.[0] as string[]) ?? [];
      const rows = names
        .filter((name) => this.indexes.has(name))
        .map((name) => ({ relname: name, valid: this.indexes.get(name) }));
      return { rows, rowCount: rows.length };
    }
    const createIndex = statement.match(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS (\w+)/);
    if (createIndex?.[1]) {
      this.indexes.set(createIndex[1], true);
    }
    const dropIndex = statement.match(/^DROP INDEX CONCURRENTLY IF EXISTS (\w+)/);
    if (dropIndex?.[1]) {
      this.indexes.delete(dropIndex[1]);
    }
    const createTrigger = statement.match(/^CREATE TRIGGER (\w+)/);
    if (createTrigger?.[1] && TRIGGER_DEFINITIONS[createTrigger[1]]) {
      this.triggers.set(createTrigger[1], TRIGGER_DEFINITIONS[createTrigger[1]] as string);
    }
    const dropTrigger = statement.match(/^DROP TRIGGER IF EXISTS (\w+)/);
    if (dropTrigger?.[1]) {
      this.triggers.delete(dropTrigger[1]);
    }
    return { rows: [], rowCount: 0 };
  }

  asClient(): Parameters<typeof ensurePostgresSpineEventsRunNewestIndex>[0] {
    return this as unknown as Parameters<typeof ensurePostgresSpineEventsRunNewestIndex>[0];
  }
}

test("newest-runs index builds concurrently outside a transaction, old index dropped only after it is valid", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(RECENT, true);
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient());

  const ddl = client.statements.filter((s) => /^(CREATE|DROP) INDEX/.test(s));
  assert.equal(ddl.length, 2);
  assert.match(ddl[0] ?? "", new RegExp(`^CREATE INDEX CONCURRENTLY IF NOT EXISTS ${NEWEST} ON spine_events\\(`));
  assert.match(ddl[1] ?? "", new RegExp(`^DROP INDEX CONCURRENTLY IF EXISTS ${RECENT}$`));
  // No transaction wraps the concurrent build, and each DDL statement is
  // issued on its own (CONCURRENTLY cannot run in a multi-statement batch).
  assert.ok(!client.statements.some((s) => /^(BEGIN|START TRANSACTION)/.test(s)));
  assert.ok(ddl.every((s) => !s.includes(";")));
  // Validity was re-checked between building the new index and dropping
  // the old one.
  const createAt = client.statements.findIndex((s) => s.startsWith("CREATE INDEX"));
  const dropOldAt = client.statements.findIndex((s) => s.includes(`DROP INDEX CONCURRENTLY IF EXISTS ${RECENT}`));
  assert.ok(
    client.statements.slice(createAt + 1, dropOldAt).some((s) => s.includes("indisvalid")),
    "new index validity is verified before the old index is dropped"
  );
  assert.equal(client.indexes.get(NEWEST), true);
  assert.ok(!client.indexes.has(RECENT));
});

test("an INVALID leftover from an interrupted build is dropped concurrently and rebuilt", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(NEWEST, false);
  client.indexes.set(RECENT, true);
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient());

  const ddl = client.statements.filter((s) => /^(CREATE|DROP) INDEX/.test(s));
  assert.deepEqual(
    ddl.map((s) => s.match(/^(?:DROP INDEX CONCURRENTLY IF EXISTS \w+|CREATE INDEX CONCURRENTLY IF NOT EXISTS \w+)/)?.[0]),
    [
      `DROP INDEX CONCURRENTLY IF EXISTS ${NEWEST}`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${NEWEST}`,
      `DROP INDEX CONCURRENTLY IF EXISTS ${RECENT}`,
    ]
  );
  assert.equal(client.indexes.get(NEWEST), true);
});

test("an already-valid newest index with no predecessor issues no index DDL", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(NEWEST, true);
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient());
  assert.ok(!client.statements.some((s) => /^(CREATE|DROP) INDEX/.test(s)));
});

test("semantic-proof triggers are created once; a second bootstrap issues no DROP/CREATE TRIGGER", async () => {
  const client = new FakeBootstrapClient();
  await ensurePostgresSemanticProofTriggers(client.asClient());
  const firstDdl = client.statements.filter((s) => /^(CREATE|DROP) TRIGGER/.test(s));
  assert.equal(firstDdl.length, 4);
  assert.ok(firstDdl.every((s) => s.startsWith("CREATE TRIGGER semantic_proof_after_")));

  client.statements = [];
  await ensurePostgresSemanticProofTriggers(client.asClient());
  assert.ok(
    !client.statements.some((s) => /^(CREATE|DROP) TRIGGER/.test(s)),
    `second bootstrap issued trigger DDL: ${client.statements.join(" | ")}`
  );
});

test("only a trigger whose definition differs is dropped and re-created", async () => {
  const client = new FakeBootstrapClient();
  for (const [name, definition] of Object.entries(TRIGGER_DEFINITIONS)) {
    client.triggers.set(name, definition);
  }
  client.triggers.set(
    "semantic_proof_after_delete",
    "CREATE TRIGGER semantic_proof_after_delete AFTER DELETE ON public.semantic_search_blob FOR EACH ROW EXECUTE FUNCTION public.pdpp_invalidate_semantic_proof()"
  );
  await ensurePostgresSemanticProofTriggers(client.asClient());
  const ddl = client.statements.filter((s) => /^(CREATE|DROP) TRIGGER/.test(s));
  assert.equal(ddl.length, 2);
  assert.match(ddl[0] ?? "", /^DROP TRIGGER IF EXISTS semantic_proof_after_delete ON semantic_search_blob$/);
  assert.match(ddl[1] ?? "", /^CREATE TRIGGER semantic_proof_after_delete /);
});

test("the bootstrap DDL batch no longer drops/re-creates the triggers or builds the index plainly", () => {
  const source = readFileSync(new URL("../server/postgres-storage.ts", import.meta.url), "utf8");
  assert.ok(!source.includes("DROP TRIGGER IF EXISTS semantic_proof_after_"));
  assert.ok(!source.includes(`DROP INDEX IF EXISTS ${RECENT}`));
  assert.ok(!source.includes(`CREATE INDEX IF NOT EXISTS ${NEWEST}`));
  assert.ok(source.includes(`CREATE INDEX CONCURRENTLY IF NOT EXISTS \${SPINE_RUN_NEWEST_INDEX}`));
});
