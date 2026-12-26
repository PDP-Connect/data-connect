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
import { systemScope } from "../server/person-scope.ts";

const TEST_SCOPE = systemScope("bootstrap online DDL test");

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
const NEWEST_DEFINITION =
  "CREATE INDEX idx_pg_spine_events_instance_run_newest ON public.spine_events USING btree (connector_instance_id, occurred_at DESC, event_seq DESC) INCLUDE (run_id, source_kind, source_id) WHERE ((run_id IS NOT NULL) AND (connector_instance_id IS NOT NULL))";

const RECENT_DEFINITION =
  "CREATE INDEX idx_pg_spine_events_instance_run_recent ON public.spine_events USING btree (connector_instance_id, occurred_at DESC, event_seq DESC) WHERE ((run_id IS NOT NULL) AND (connector_instance_id IS NOT NULL))";

class FakeBootstrapClient {
  statements: string[] = [];
  indexes = new Map<string, boolean>();
  indexDefinitions = new Map<string, string>();
  indexOnSpineEvents = new Map<string, boolean>();
  indexUnique = new Map<string, boolean>();
  triggers = new Map<string, string>();
  triggerEnabled = new Map<string, string>();
  triggerFunctionInCurrentSchema = new Map<string, boolean>();
  failNextIndexCreate = false;
  undroppable = new Set<string>();

  async query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const statement = sql.trim().replace(/\s+/g, " ");
    this.statements.push(statement);
    if (statement.includes("pg_get_triggerdef")) {
      const names = (params?.[0] as string[]) ?? [];
      const rows = names
        .filter((name) => this.triggers.has(name))
        .map((name) => ({
          tgname: name,
          definition: this.triggers.get(name),
          function_in_current_schema: this.triggerFunctionInCurrentSchema.get(name) ?? true,
          tgenabled: this.triggerEnabled.get(name) ?? "O",
        }));
      return { rows, rowCount: rows.length };
    }
    if (statement.includes("indisvalid")) {
      const names = (params?.[0] as string[]) ?? [];
      const rows = names
        .filter((name) => this.indexes.has(name))
        .map((name) => ({
          relname: name,
          valid: this.indexes.get(name),
          definition: this.indexDefinitions.get(name) ?? (name === NEWEST ? NEWEST_DEFINITION : RECENT_DEFINITION),
          on_spine_events: this.indexOnSpineEvents.get(name) ?? true,
          is_unique: this.indexUnique.get(name) ?? false,
        }));
      return { rows, rowCount: rows.length };
    }
    const createIndex = statement.match(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS (\w+)/);
    if (createIndex?.[1]) {
      this.indexes.set(createIndex[1], !this.failNextIndexCreate);
      this.failNextIndexCreate = false;
      this.indexDefinitions.delete(createIndex[1]);
      this.indexOnSpineEvents.delete(createIndex[1]);
    }
    const dropIndex = statement.match(/^DROP INDEX CONCURRENTLY IF EXISTS (\w+)/);
    if (dropIndex?.[1] && this.undroppable.has(dropIndex[1])) {
      throw new Error(`cannot drop index ${dropIndex[1]} because constraint requires it`);
    }
    if (dropIndex?.[1]) {
      this.indexes.delete(dropIndex[1]);
      this.indexDefinitions.delete(dropIndex[1]);
      this.indexOnSpineEvents.delete(dropIndex[1]);
    }
    const createTrigger = statement.match(/^CREATE TRIGGER (\w+)/);
    if (createTrigger?.[1] && TRIGGER_DEFINITIONS[createTrigger[1]]) {
      this.triggers.set(createTrigger[1], TRIGGER_DEFINITIONS[createTrigger[1]] as string);
      this.triggerEnabled.set(createTrigger[1], "O");
      this.triggerFunctionInCurrentSchema.set(createTrigger[1], true);
    }
    const dropTrigger = statement.match(/^DROP TRIGGER IF EXISTS (\w+)/);
    if (dropTrigger?.[1]) {
      this.triggers.delete(dropTrigger[1]);
      this.triggerEnabled.delete(dropTrigger[1]);
      this.triggerFunctionInCurrentSchema.delete(dropTrigger[1]);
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
  await ensurePostgresSemanticProofTriggers(TEST_SCOPE, client.asClient());
  const firstDdl = client.statements.filter((s) => /^(CREATE|DROP) TRIGGER/.test(s));
  assert.equal(firstDdl.length, 4);
  assert.ok(firstDdl.every((s) => s.startsWith("CREATE TRIGGER semantic_proof_after_")));

  client.statements = [];
  await ensurePostgresSemanticProofTriggers(TEST_SCOPE, client.asClient());
  // Only DROP/CREATE TRIGGER statements count as trigger DDL; the catalog
  // SELECT that reads pg_get_triggerdef / function_in_current_schema is not.
  const secondDdl = client.statements.filter((s) => /^(?:DROP|CREATE) TRIGGER\b/.test(s));
  assert.deepEqual(secondDdl, [], `second bootstrap issued trigger DDL: ${client.statements.join(" | ")}`);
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
  await ensurePostgresSemanticProofTriggers(TEST_SCOPE, client.asClient());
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

test("a disabled trigger is treated as changed and re-created enabled, in one transaction", async () => {
  const client = new FakeBootstrapClient();
  for (const [name, definition] of Object.entries(TRIGGER_DEFINITIONS)) {
    client.triggers.set(name, definition);
  }
  client.triggerEnabled.set("semantic_proof_after_update", "D");
  await ensurePostgresSemanticProofTriggers(TEST_SCOPE, client.asClient());
  const ddl = client.statements.filter((s) => /^(CREATE|DROP) TRIGGER/.test(s));
  assert.equal(ddl.length, 2);
  assert.match(ddl[0] ?? "", /^DROP TRIGGER IF EXISTS semantic_proof_after_update /);
  assert.match(ddl[1] ?? "", /^CREATE TRIGGER semantic_proof_after_update /);
  assert.equal(client.triggerEnabled.get("semantic_proof_after_update"), "O");
  const beginAt = client.statements.indexOf("BEGIN");
  const commitAt = client.statements.indexOf("COMMIT");
  assert.ok(beginAt >= 0 && beginAt < client.statements.indexOf(ddl[0] as string));
  assert.ok(commitAt > client.statements.indexOf(ddl[1] as string));
  assert.ok(
    client.statements.some((s) => s.startsWith("UPDATE semantic_search_meta SET verified_through_version = NULL")),
    "verified proof is cleared when a trigger is repaired"
  );
});

test("quoted mixed-case schema qualifiers are recognised as unchanged", async () => {
  const client = new FakeBootstrapClient();
  for (const [name, definition] of Object.entries(TRIGGER_DEFINITIONS)) {
    client.triggers.set(name, definition.replaceAll("public.", '"My-Schema".'));
  }
  await ensurePostgresSemanticProofTriggers(TEST_SCOPE, client.asClient());
  assert.ok(!client.statements.some((s) => /^(CREATE|DROP) TRIGGER|^(BEGIN|COMMIT)$/.test(s)));
});

const indexDdl = (client: FakeBootstrapClient): string[] =>
  client.statements.filter((s) => /^(CREATE|DROP) INDEX/.test(s));

test("a valid same-named index with the wrong definition is left alone and the predecessor kept", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(NEWEST, true);
  client.indexDefinitions.set(
    NEWEST,
    "CREATE INDEX idx_pg_spine_events_instance_run_newest ON public.spine_events USING btree (occurred_at)"
  );
  client.indexes.set(RECENT, true);
  const logs: string[] = [];
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient(), (line) => logs.push(line));
  assert.deepEqual(indexDdl(client), []);
  assert.ok(client.indexes.has(RECENT));
  assert.ok(logs.some((line) => line.includes("not the expected index")));
});

test("a same-named index with an extra predicate, or UNIQUE, is not trusted", async () => {
  for (const variant of ["predicate", "unique"] as const) {
    const client = new FakeBootstrapClient();
    client.indexes.set(NEWEST, true);
    if (variant === "predicate") {
      client.indexDefinitions.set(NEWEST, NEWEST_DEFINITION.replace("))", ") AND (event_seq > 0))"));
    } else {
      client.indexUnique.set(NEWEST, true);
    }
    client.indexes.set(RECENT, true);
    await ensurePostgresSpineEventsRunNewestIndex(client.asClient());
    assert.deepEqual(indexDdl(client), [], variant);
    assert.ok(client.indexes.has(RECENT), variant);
  }
});

test("the intended index in a quoted, hyphenated schema is recognised", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(NEWEST, true);
  client.indexDefinitions.set(NEWEST, NEWEST_DEFINITION.replace("public.", '"My-Schema".'));
  client.indexes.set(RECENT, true);
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient());
  assert.deepEqual(indexDdl(client), [`DROP INDEX CONCURRENTLY IF EXISTS ${RECENT}`]);
});

test("a same-named index on another table is not trusted and nothing is dropped", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(NEWEST, true);
  client.indexOnSpineEvents.set(NEWEST, false);
  client.indexes.set(RECENT, true);
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient());
  assert.deepEqual(indexDdl(client), []);
  assert.ok(client.indexes.has(RECENT));
});

test("a predecessor name on another table is never dropped", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(RECENT, true);
  client.indexOnSpineEvents.set(RECENT, false);
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient());
  assert.equal(client.indexes.get(NEWEST), true);
  assert.ok(client.indexes.has(RECENT));
  assert.ok(!indexDdl(client).some((s) => s.includes(RECENT)));
});

test("an index still invalid after one CREATE CONCURRENTLY keeps the predecessor until the next boot", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(RECENT, true);
  client.failNextIndexCreate = true;
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient());
  const creates = client.statements.filter((s) => s.startsWith(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${NEWEST}`));
  assert.equal(creates.length, 1);
  assert.equal(client.indexes.get(NEWEST), false);
  assert.ok(client.indexes.has(RECENT));
  // Next boot: the invalid leftover is dropped and rebuilt, then the predecessor goes.
  client.statements = [];
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient());
  assert.equal(client.indexes.get(NEWEST), true);
  assert.ok(!client.indexes.has(RECENT));
});

test("a trigger set to fire always is left as the operator set it", async () => {
  const client = new FakeBootstrapClient();
  for (const [name, definition] of Object.entries(TRIGGER_DEFINITIONS)) {
    client.triggers.set(name, definition);
  }
  client.triggerEnabled.set("semantic_proof_after_insert", "A");
  await ensurePostgresSemanticProofTriggers(TEST_SCOPE, client.asClient());
  assert.ok(!client.statements.some((s) => /^(CREATE|DROP) TRIGGER|^(BEGIN|COMMIT)$/.test(s)));
});

test("a replica-only trigger, which never fires in an ordinary session, is re-created", async () => {
  const client = new FakeBootstrapClient();
  for (const [name, definition] of Object.entries(TRIGGER_DEFINITIONS)) {
    client.triggers.set(name, definition);
  }
  client.triggerEnabled.set("semantic_proof_after_delete", "R");
  await ensurePostgresSemanticProofTriggers(TEST_SCOPE, client.asClient());
  const ddl = client.statements.filter((s) => /^(CREATE|DROP) TRIGGER/.test(s));
  assert.equal(ddl.length, 2);
  assert.match(ddl[1] ?? "", /^CREATE TRIGGER semantic_proof_after_delete /);
  assert.equal(client.triggerEnabled.get("semantic_proof_after_delete"), "O");
});

test("a trigger bound to a same-name function in another schema is re-created", async () => {
  const client = new FakeBootstrapClient();
  for (const [name, definition] of Object.entries(TRIGGER_DEFINITIONS)) {
    client.triggers.set(name, definition);
  }
  client.triggerFunctionInCurrentSchema.set("semantic_proof_after_update", false);
  await ensurePostgresSemanticProofTriggers(TEST_SCOPE, client.asClient());
  const ddl = client.statements.filter((s) => /^(?:DROP|CREATE) TRIGGER\b/.test(s));
  assert.equal(ddl.length, 2);
  assert.match(ddl[0] ?? "", /^DROP TRIGGER IF EXISTS semantic_proof_after_update /);
  assert.match(ddl[1] ?? "", /^CREATE TRIGGER semantic_proof_after_update /);
  assert.equal(client.triggerFunctionInCurrentSchema.get("semantic_proof_after_update"), true);
});

test("a predecessor-named index that is not the one this server built is left in place", async () => {
  for (const variant of ["definition", "unique"] as const) {
    const client = new FakeBootstrapClient();
    client.indexes.set(RECENT, true);
    if (variant === "definition") {
      client.indexDefinitions.set(RECENT, `CREATE INDEX ${RECENT} ON public.spine_events USING btree (run_id)`);
    } else {
      client.indexUnique.set(RECENT, true);
    }
    await ensurePostgresSpineEventsRunNewestIndex(client.asClient());
    assert.equal(client.indexes.get(NEWEST), true, variant);
    assert.ok(client.indexes.has(RECENT), variant);
  }
});

test("a predecessor that something else depends on is left in place with a log, not a failed boot", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(RECENT, true);
  client.undroppable.add(RECENT);
  const logs: string[] = [];
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient(), (line) => logs.push(line));
  assert.equal(client.indexes.get(NEWEST), true);
  assert.ok(client.indexes.has(RECENT));
  assert.ok(logs.some((line) => line.includes(`could not drop ${RECENT}`)));
});

test("an invalid index under either name is dropped only when it has the shape this server builds", async () => {
  const client = new FakeBootstrapClient();
  client.indexes.set(NEWEST, false);
  client.indexUnique.set(NEWEST, true);
  client.indexes.set(RECENT, false);
  client.indexDefinitions.set(RECENT, `CREATE UNIQUE INDEX ${RECENT} ON public.spine_events USING btree (run_id)`);
  await ensurePostgresSpineEventsRunNewestIndex(client.asClient());
  assert.deepEqual(indexDdl(client), []);
  assert.ok(client.indexes.has(NEWEST));
  assert.ok(client.indexes.has(RECENT));
});
