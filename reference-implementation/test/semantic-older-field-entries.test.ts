// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A stream changes which field is searched by meaning. Records stored before
// the change may never come again, so they must stay findable by the entry they
// have, and searches must stay usable while the index is rebuilt. The whole
// path runs on each real index: ingest, rebuild, proof and search.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { registerConnector } from "../server/auth.ts";
import { buildConnectorSchemaItem } from "../server/connector-schema-builder.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { drainConnectorInstanceIndexWorkForTests, ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { runHybridSearch } from "../server/search-hybrid.ts";
import { __setLexicalBackfillPhaseHookForTest, lexicalIndexBackfillForManifest } from "../server/search.ts";
import { __setSearchWaitLimitForTest, runRebuildInTurn, searchStarted } from "../server/search-priority.ts";
import {
  __setSemanticRepairPhaseHookForTest,
  buildSemanticSearchPlanForGrant,
  configureSemanticBackend,
  makeStubBackend,
  resetVectorIndexForTests,
  runSemanticSearch,
  semanticIndexBackfillForManifest,
} from "../server/search-semantic.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const stream = "messages";
const emittedAt = "2026-07-16T00:00:00.000Z";
const oldText = "overdraft notice from the bank";
// Index work waits this long after a save. The wait is not under test here.
process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "1";

interface GrantLimits {
  resources?: string[];
  time_constraint?: { field: string; since: string };
}

interface Hit {
  matched_fields: string[];
  record_key: string;
  snippet?: { field: string; text: string };
}

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

for (const kind of ["blob-flat", "sqlite-vec", "postgres"] as const) {
  test(`entries of an older field (${kind})`, {
    skip: kind === "postgres" && !configuredPostgresTestUrl ? "PDPP_TEST_POSTGRES_URL unset" : false,
  }, async (t) => {
    let sequence = 0;
    const runId = randomUUID().slice(0, 8);

    async function setup() {
      initDb(":memory:");
      resetVectorIndexForTests(kind === "blob-flat" ? "blob-flat" : undefined);
      if (kind === "sqlite-vec") assert.equal(getDb().vectorIndexKind, "sqlite-vec");
      if (kind === "postgres") {
        await initPostgresStorage({ backend: "postgres", databaseUrl: configuredPostgresTestUrl as string });
      }
      const connector = `older-field-${kind}-${runId}-${++sequence}`;
      const instance = `cin_${connector.replaceAll("-", "_")}`;
      const secondInstance = `${instance}_second`;
      const manifestFor = (semanticFields: string[]) =>
        withFixtureSourceDeclaration(
          {
            capabilities: { human_interaction: [] },
            connector_id: connector,
            display_name: connector,
            manifest_uri: `https://sources.example/${connector}`,
            protocol_version: "0.1.0",
            streams: [
              {
                name: stream,
                primary_key: ["id"],
                query: {
                  search: {
                    lexical_fields: ["content"],
                    ...(semanticFields.length > 0 ? { semantic_fields: semanticFields } : {}),
                  },
                },
                schema: {
                  properties: {
                    content: { type: ["string", "null"] },
                    id: { type: "string" },
                    prose: { type: ["string", "null"] },
                    // Never declared for search by meaning.
                    title: { type: ["string", "null"] },
                  },
                  required: ["id"],
                  type: "object",
                },
                selection: { fields: true, resources: true },
                semantics: "mutable_state",
              },
            ],
            version: "1.0.0",
          },
          { sourceId: `https://sources.example/${connector}` }
        );
      let manifest = manifestFor(["content"]);
      const embedded: string[] = [];
      const embeddedQueries: string[] = [];
      const stub = makeStubBackend({ dimensions: 32 });
      const backend = {
        ...stub,
        embedDocument: async (text: string) => {
          embedded.push(text);
          return stub.embedDocument(text);
        },
        embedQuery: async (text: string) => {
          embeddedQueries.push(text);
          return stub.embedQuery(text);
        },
      };
      configureSemanticBackend(backend);
      const pinned = () => ({ ...manifest, connector_instance_id: instance });
      const grantFor = (fields: string[] | undefined, instances: string[], limits: GrantLimits = {}) => ({
        streams: [{ ...(fields ? { fields } : {}), instance_ids: instances, name: stream, ...limits }],
        subject: { id: OWNER_AUTH_DEFAULT_SUBJECT_ID },
      });
      /** The arguments of a search as the owner, or as an app with this grant. */
      const searchArgs = (query: Record<string, unknown>, grant: ReturnType<typeof grantFor> | null) => {
        const storageBinding = { connector_id: connector, connector_instance_id: instance };
        const bound = { ...manifest, storage_binding: storageBinding };
        return {
          buildOwnerReadGrantForManifest: () => ({ streams: [{ name: stream }] }),
          getOwnerSubjectId: () => OWNER_AUTH_DEFAULT_SUBJECT_ID,
          opts: {},
          req: { query: { streams: stream, ...query } },
          resolveGrantManifest: async () => ({ manifest: bound, storageBinding }),
          resolveOwnerManifestFromScope: async (scope: { storage_binding: typeof storageBinding }) => ({
            manifest: bound,
            storageBinding: scope.storage_binding,
          }),
          resolveOwnerScopeForConnector: () => ({ storage_binding: storageBinding }),
          resolveOwnerVisibleConnectorIds: () => [connector],
          tokenInfo: grant
            ? { client_id: "app", grant, grant_id: "grant", pdpp_token_kind: "client" }
            : { pdpp_token_kind: "owner", subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID },
        } as unknown as Parameters<typeof runSemanticSearch>[0] & Parameters<typeof runHybridSearch>[0];
      };
      const table = kind === "sqlite-vec" ? "semantic_search_rowid" : "semantic_search_blob";

      const f = {
        /** The fields that the schema answer calls searchable by meaning, for the owner or an app. */
        async advertised(grantedFields?: string[], instances = [instance]): Promise<string[]> {
          const item = await buildConnectorSchemaItem({
            ...(grantedFields ? { grant: grantFor(grantedFields, instances) } : {}),
            manifest,
            person: personScopeFromCheckedSubject(OWNER_AUTH_DEFAULT_SUBJECT_ID, "bearer"),
            source: null,
            storageBinding: { connector_id: connector },
          });
          const capabilities = item.streams as unknown as {
            field_capabilities: Record<string, { semantic_search: { usable: boolean } }>;
          }[];
          return Object.entries(capabilities[0]?.field_capabilities ?? {})
            .filter(([, capability]) => capability.semantic_search.usable)
            .map(([field]) => field)
            .sort();
        },
        backend,
        embedded,
        embeddedQueries,
        /** Words and meaning together, as an app. */
        async hybrid(q: string, grantedFields: string[] | undefined) {
          const { envelope } = await runHybridSearch(searchArgs({ q }, grantFor(grantedFields, [instance])));
          return envelope.data as unknown as Hit[];
        },
        instance,
        async declare(semanticFields: string[]) {
          manifest = manifestFor(semanticFields);
          await registerConnector(manifest, { backfillRetrievalIndexes: false });
        },
        /** Entries as "record/field", in a fixed order. */
        async entries(): Promise<string[]> {
          const where = `SELECT scope_key, record_key FROM ${table} WHERE connector_instance_id = `;
          const rows = (
            kind === "postgres"
              ? (await postgresQuery(`${where}$1`, [instance])).rows
              : getDb().prepare(`${where}?`).all(instance)
          ) as { record_key: string; scope_key: string }[];
          return rows.map((row) => `${row.record_key}/${(JSON.parse(row.scope_key) as string[])[1]}`).sort();
        },
        /** Stores a record; the index is maintained only when `index` is set. */
        async ingest(key: string, data: Record<string, unknown>, index = false, target = instance) {
          const outcome = await ingestRecord(
            { connector_id: connector, connector_instance_id: target },
            { data: { id: key, ...data }, emitted_at: emittedAt, key, stream },
            { deferIndexes: !index }
          );
          assert.equal(outcome.accepted, true);
          if (index) await drainConnectorInstanceIndexWorkForTests();
        },
        lexicalRebuild: () => lexicalIndexBackfillForManifest({ manifest: pinned(), orphanStreamCleanup: false } as never),
        /** The fields that a search plan covers when no entry is known. */
        planned: () =>
          buildSemanticSearchPlanForGrant({
            connectorId: connector,
            connectorInstanceId: instance,
            grant: grantFor(undefined, [instance]),
            manifest: manifest as never,
            streamsFilter: null,
          }).flatMap((entry) => entry.searchableFields),
        rebuild: (signal?: AbortSignal) =>
          semanticIndexBackfillForManifest({
            manifest: pinned(),
            orphanStreamCleanup: false,
            ...(signal ? { signal } : {}),
          }),
        /** Search as the owner, or as an app that was granted `grantedFields`. */
        async search(q: string, grantedFields?: string[], instances = [instance]) {
          const grant = grantedFields ? grantFor(grantedFields, instances) : null;
          const { envelope } = await runSemanticSearch(searchArgs({ q }, grant));
          return envelope.data as unknown as Hit[];
        },
        /** Search as an app whose grant has no field list, or has limits on the records. */
        async searchWithin(
          q: string,
          grantedFields: string[] | undefined,
          limits: GrantLimits = {},
          query: Record<string, unknown> = {}
        ) {
          const grant = grantFor(grantedFields, [instance], limits);
          const { envelope } = await runSemanticSearch(searchArgs({ q, ...query }, grant));
          return envelope.data as unknown as Hit[];
        },
        secondInstance,
      };
      await f.declare(["content"]);
      for (const id of [instance, secondInstance]) {
        await createRequestConnectorInstanceStore().upsert({
          connectorId: connector,
          connectorInstanceId: id,
          createdAt: emittedAt,
          displayName: connector,
          ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
          sourceBinding: { account: id },
          sourceBindingKey: id,
          sourceKind: "account",
          status: "active",
          updatedAt: emittedAt,
        });
      }
      await f.ingest("old", { content: oldText });
      await f.rebuild();
      assert.deepEqual(await f.entries(), ["old/content"]);
      return f;
    }

    async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
      try {
        await run(await setup());
      } finally {
        __setSearchWaitLimitForTest(null);
        __setSemanticRepairPhaseHookForTest(null);
        __setLexicalBackfillPhaseHookForTest(null);
        configureSemanticBackend(null);
        resetVectorIndexForTests();
        if (kind === "postgres") {
          // The next bootstrap refuses a database that already holds records.
          await postgresQuery("DELETE FROM records");
          await closePostgresStorage();
        }
        closeDb();
      }
    }

    await t.test("an old entry outlives the field change and is found by who may read its field", () =>
      fixture(async (f) => {
        await f.declare(["prose"]);
        await f.ingest("new", { content: "tool output", prose: "holiday plans" });
        await f.rebuild();
        assert.deepEqual(await f.entries(), ["new/prose", "old/content"]);
        await f.rebuild();
        assert.deepEqual(await f.entries(), ["new/prose", "old/content"], "a second round changes nothing");
        assert.deepEqual(f.embedded, [oldText, "holiday plans"], "no text is embedded twice");

        for (const hits of [await f.search(oldText), await f.search(oldText, ["id", "content"])]) {
          const hit = hits.find((candidate) => candidate.record_key === "old");
          assert.deepEqual(hit?.matched_fields, ["content"], "the hit names the field that matched");
          assert.ok(!hit?.snippet || (hit.snippet.field === "content" && oldText.includes(hit.snippet.text)));
        }
        assert.deepEqual(
          (await f.search(oldText, ["id", "prose"])).map((hit) => hit.record_key),
          ["new"],
          "an app without the older field gets no hit through it"
        );
      })
    );

    await t.test("each field that a hit names is in the schema answer of the same caller, before and after a field change", () =>
      fixture(async (f) => {
        const callers = [undefined, ["id", "content", "prose", "title"]];
        async function check(expected: string[]) {
          for (const caller of callers) {
            const advertised = await f.advertised(caller);
            const hits = await f.search(oldText, caller);
            assert.deepEqual(hits.find((hit) => hit.record_key === "old")?.matched_fields, ["content"]);
            for (const field of hits.flatMap((hit) => [...hit.matched_fields, ...(hit.snippet ? [hit.snippet.field] : [])])) {
              assert.ok(advertised.includes(field), `${field} is advertised`);
            }
            assert.deepEqual(advertised, expected);
          }
        }
        await check(["content"]);
        await f.declare(["prose"]);
        await f.ingest("new", { prose: "holiday plans" });
        await f.rebuild();
        await check(["content", "prose"]);
      })
    );

    await t.test("a field that was never declared is not searched, not found and not advertised", () =>
      fixture(async (f) => {
        await f.declare(["prose"]);
        assert.deepEqual(f.planned(), ["prose"], "without an entry only the declared field is searched");
        await f.ingest("titled", { prose: null, title: "a title nobody declared" }, true);
        await f.rebuild();
        for (const caller of [undefined, ["id", "content", "prose", "title"]]) {
          const hits = await f.search("a title nobody declared", caller);
          assert.deepEqual(hits.map((hit) => hit.record_key), ["old"]);
          assert.deepEqual(await f.advertised(caller), ["content", "prose"]);
        }
      })
    );

    await t.test("an app learns of an older field only through a field and a connection of its grant", () =>
      fixture(async (f) => {
        await f.declare(["prose"]);
        await f.ingest("elsewhere", { content: oldText, prose: "holiday plans" }, true, f.secondInstance);
        const all = ["id", "content", "prose"];
        assert.deepEqual(await f.advertised(["id", "prose"]), ["prose"]);
        assert.deepEqual(await f.search(oldText, ["id", "prose"]), []);

        assert.deepEqual(await f.advertised(all, [f.secondInstance]), ["prose"]);
        const hits = await f.search(oldText, all, [f.secondInstance]);
        assert.deepEqual(hits.map((hit) => [hit.record_key, hit.matched_fields]), [["elsewhere", ["prose"]]]);

        assert.deepEqual(await f.advertised(all, [f.instance, f.secondInstance]), ["content", "prose"]);
      })
    );

    await t.test("a grant of fields without entries plans nothing, so its limits cause no read of the stream", () =>
      fixture(async (f) => {
        await f.declare(["prose"]);
        const limited: [GrantLimits, Record<string, unknown>][] = [
          [{ resources: ["old"] }, {}],
          [{ time_constraint: { field: "id", since: "2020-01-01T00:00:00Z" } }, {}],
          [{}, { filter: { id: "old" } }],
        ];
        for (const [limits, query] of limited) {
          assert.deepEqual(await f.searchWithin("limited to no field", ["id"], limits, query), []);
        }
        // An empty plan returns before the query is embedded and before any candidate is read.
        assert.deepEqual(f.embeddedQueries, []);
        const hits = await f.searchWithin("limited to one record", ["id", "content"], { resources: ["old"] });
        assert.deepEqual(hits.map((hit) => [hit.record_key, hit.matched_fields]), [["old", ["content"]]]);
        assert.deepEqual(f.embeddedQueries, ["limited to one record"]);
      })
    );

    await t.test("a grant without a field list, or with an empty one, searches the declared and the older field only", () =>
      fixture(async (f) => {
        await f.declare(["prose"]);
        await f.ingest("new", { prose: "holiday plans", title: oldText }, true);
        for (const fields of [undefined, []]) {
          const hits = await f.searchWithin(oldText, fields);
          assert.deepEqual(
            hits.map((hit) => [hit.record_key, hit.matched_fields]),
            [["old", ["content"]], ["new", ["prose"]]]
          );
        }
      })
    );

    await t.test("a search by words and meaning finds an older field within the grant", () =>
      fixture(async (f) => {
        await f.declare(["prose"]);
        // No word of the query is in the record, so only the search by meaning can find it.
        const query = "zebra";
        for (const fields of [undefined, [], ["id", "content", "prose"]]) {
          const hits = await f.hybrid(query, fields);
          assert.deepEqual(hits.map((hit) => [hit.record_key, hit.matched_fields]), [["old", ["content"]]]);
        }
        assert.deepEqual(await f.hybrid(query, ["id", "prose"]), []);
      })
    );

    await t.test("an older field leaves the answer with its last entry", () =>
      fixture(async (f) => {
        await f.declare(["prose"]);
        assert.deepEqual(await f.advertised(), ["content", "prose"]);
        await f.ingest("old", { content: oldText, prose: null }, true);
        assert.deepEqual(await f.entries(), []);
        assert.deepEqual(await f.advertised(), ["prose"]);
        await f.declare([]);
        assert.deepEqual(await f.advertised(), []);
      })
    );

    await t.test("a changed old text is repaired, by the write path and by a rebuild", () =>
      fixture(async (f) => {
        await f.declare(["prose"]);
        await f.rebuild();
        await f.ingest("old", { content: "changed at once" }, true);
        assert.deepEqual(await f.entries(), ["old/content"]);
        await f.ingest("old", { content: "changed later" });
        await f.rebuild();
        assert.deepEqual(await f.entries(), ["old/content"]);
        assert.deepEqual(f.embedded, [oldText, "changed at once", "changed later"]);
        // Without the new field and without an entry there is nothing to keep.
        await f.ingest("late", { content: "never indexed" }, true);
        await f.rebuild();
        assert.deepEqual(await f.entries(), ["old/content"]);
      })
    );

    for (const prose of ["the message itself", null]) {
      for (const index of [true, false]) {
        const path = index ? "the write path" : "a rebuild";
        await t.test(`${path} removes the old entry when the record comes again with ${prose ? "text" : "null"}`, () =>
          fixture(async (f) => {
            await f.declare(["prose"]);
            await f.rebuild();
            await f.ingest("old", { content: oldText, prose }, index);
            if (!index) await f.rebuild();
            assert.deepEqual(await f.entries(), prose ? ["old/prose"] : []);
          })
        );
      }
    }

    await t.test("a stream that stops declaring search loses its entries", () =>
      fixture(async (f) => {
        await f.declare([]);
        await f.rebuild();
        assert.deepEqual(await f.entries(), []);
      })
    );

    await t.test("a rebuild waits for a running search, and goes on after the bound", () =>
      fixture(async (f) => {
        const asked = gate();
        const answer = gate();
        configureSemanticBackend({
          ...f.backend,
          embedQuery: async (text: string) => {
            asked.open();
            await answer.opened;
            return f.backend.embedQuery(text);
          },
        });
        await f.ingest("second", { content: "another message" });
        const phases: string[] = [];
        const pageDone = gate();
        __setSemanticRepairPhaseHookForTest((phase) => {
          phases.push(phase);
          if (phase === "after-page-publish") pageDone.open();
        });
        const search = f.search(oldText);
        await asked.opened;
        const rebuild = f.rebuild();
        await pageDone.opened;
        const phasesAtPage = phases.length;
        await delay(30);
        assert.equal(phases.length, phasesAtPage, "no index work while the search runs");
        answer.open();
        await search;
        await rebuild;
        assert.deepEqual(await f.entries(), ["old/content", "second/content"]);

        __setSearchWaitLimitForTest(5);
        await f.ingest("third", { content: "a third message" });
        const searchEnded = searchStarted();
        try {
          await f.rebuild();
        } finally {
          searchEnded();
        }
        assert.deepEqual(await f.entries(), ["old/content", "second/content", "third/content"]);
      })
    );

    await t.test("a word index rebuild waits for a running search", () =>
      fixture(async (f) => {
        const pageDone = gate();
        const phases: string[] = [];
        __setLexicalBackfillPhaseHookForTest((phase: string) => {
          phases.push(phase);
          if (phase === "after-page-upsert") pageDone.open();
        });
        const searchEnded = searchStarted();
        const rebuild = f.lexicalRebuild();
        await pageDone.opened;
        const phasesAtPage = phases.length;
        await delay(30);
        assert.equal(phases.length, phasesAtPage, "no index work while the search runs");
        searchEnded();
        await rebuild;
        assert.ok(phases.length > phasesAtPage);
      })
    );
  });
}

test("rebuilds of different streams run one at a time; an aborted one in the queue holds up nothing, and a replacement does not wait for the one it replaces", async () => {
  const order: string[] = [];
  const release = gate();
  const abort = new AbortController();
  const first = runRebuildInTurn("a", null, async () => {
    order.push("first starts");
    await release.opened;
    order.push("first ends");
  });
  const aborted = runRebuildInTurn("b", abort.signal, async () => {
    order.push("aborted runs");
  });
  const third = runRebuildInTurn("c", null, async () => {
    order.push("third runs");
  });
  abort.abort(new Error("shutdown"));
  await assert.rejects(aborted, /shutdown/);
  assert.deepEqual(order, ["first starts"], "the third still waits for the first");
  await runRebuildInTurn("a", null, async () => {
    order.push("replacement runs");
  });
  release.open();
  await Promise.all([first, third]);
  assert.deepEqual(order, ["first starts", "replacement runs", "first ends", "third runs"]);
});
