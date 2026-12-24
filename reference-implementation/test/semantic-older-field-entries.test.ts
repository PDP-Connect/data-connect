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
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { drainConnectorInstanceIndexWorkForTests, ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { __setLexicalBackfillPhaseHookForTest, lexicalIndexBackfillForManifest } from "../server/search.ts";
import { __setSearchWaitLimitForTest, PageOrder, searchStarted } from "../server/search-priority.ts";
import {
  __setSemanticRepairPhaseHookForTest,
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
      return addSource();
    }

    /** A source with one indexed record. The model of the source added last serves all of them. */
    async function addSource() {
      const connector = `older-field-${kind}-${runId}-${++sequence}`;
      const instance = `cin_${connector.replaceAll("-", "_")}`;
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
      const stub = makeStubBackend({ dimensions: 32 });
      const backend = {
        ...stub,
        embedDocument: async (text: string) => {
          embedded.push(text);
          return stub.embedDocument(text);
        },
      };
      configureSemanticBackend(backend);
      const pinned = () => ({ ...manifest, connector_instance_id: instance });
      const table = kind === "sqlite-vec" ? "semantic_search_rowid" : "semantic_search_blob";

      const f = {
        backend,
        embedded,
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
        async ingest(key: string, data: Record<string, unknown>, index = false) {
          const outcome = await ingestRecord(
            { connector_id: connector, connector_instance_id: instance },
            { data: { id: key, ...data }, emitted_at: emittedAt, key, stream },
            { deferIndexes: !index }
          );
          assert.equal(outcome.accepted, true);
          if (index) await drainConnectorInstanceIndexWorkForTests();
        },
        lexicalRebuild: () => lexicalIndexBackfillForManifest({ manifest: pinned(), orphanStreamCleanup: false } as never),
        rebuild: (signal?: AbortSignal) =>
          semanticIndexBackfillForManifest({
            manifest: pinned(),
            orphanStreamCleanup: false,
            ...(signal ? { signal } : {}),
          }),
        /** Search as the owner, or as an app that was granted `grantedFields`. */
        async search(q: string, grantedFields?: string[]) {
          const storageBinding = { connector_id: connector, connector_instance_id: instance };
          const bound = { ...manifest, storage_binding: storageBinding };
          const grant = {
            streams: [{ fields: grantedFields, instance_ids: [instance], name: stream }],
            subject: { id: OWNER_AUTH_DEFAULT_SUBJECT_ID },
          };
          const { envelope } = await runSemanticSearch({
            buildOwnerReadGrantForManifest: () => ({ streams: [{ name: stream }] }),
            getOwnerSubjectId: () => OWNER_AUTH_DEFAULT_SUBJECT_ID,
            opts: {},
            req: { query: { q, streams: stream } },
            resolveGrantManifest: async () => ({ manifest: bound, storageBinding }),
            resolveOwnerManifestFromScope: async () => ({ manifest: bound, storageBinding }),
            resolveOwnerScopeForConnector: () => ({ storage_binding: storageBinding }),
            resolveOwnerVisibleConnectorIds: () => [connector],
            tokenInfo: grantedFields
              ? { client_id: "app", grant, grant_id: "grant", pdpp_token_kind: "client" }
              : { pdpp_token_kind: "owner", subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID },
          } as unknown as Parameters<typeof runSemanticSearch>[0]);
          return envelope.data as {
            matched_fields: string[];
            record_key: string;
            snippet?: { field: string; text: string };
          }[];
        },
      };
      await f.declare(["content"]);
      await createRequestConnectorInstanceStore().upsert({
        connectorId: connector,
        connectorInstanceId: instance,
        createdAt: emittedAt,
        displayName: connector,
        ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
        sourceBinding: { account: instance },
        sourceBindingKey: instance,
        sourceKind: "account",
        status: "active",
        updatedAt: emittedAt,
      });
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
        const answer = gate();
        const searchRuns = gate();
        configureSemanticBackend({
          ...f.backend,
          embedQuery: async (text: string) => {
            searchRuns.open();
            await answer.opened;
            return f.backend.embedQuery(text);
          },
        });
        await f.ingest("second", { content: "another message" });
        const phases: string[] = [];
        let search: Promise<unknown> | undefined;
        __setSemanticRepairPhaseHookForTest(async (phase) => {
          phases.push(phase);
          if (phase !== "after-page-publish") return;
          search = f.search(oldText);
          await searchRuns.opened;
        });
        const rebuild = f.rebuild();
        await searchRuns.opened;
        await delay(30);
        assert.equal(phases.at(-1), "after-page-publish", "no index work while the search runs");
        answer.open();
        await Promise.all([search, rebuild]);
        assert.notEqual(phases.at(-1), "after-page-publish");
        assert.deepEqual(await f.entries(), ["old/content", "second/content"]);

        __setSemanticRepairPhaseHookForTest(null);
        __setSearchWaitLimitForTest(1);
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
        let searchEnded: () => void = () => undefined;
        __setLexicalBackfillPhaseHookForTest((phase: string) => {
          phases.push(phase);
          if (phase !== "after-page-upsert") return;
          searchEnded = searchStarted();
          pageDone.open();
        });
        const rebuild = f.lexicalRebuild();
        await pageDone.opened;
        await delay(30);
        assert.equal(phases.at(-1), "after-page-upsert", "no index work while the search runs");
        searchEnded();
        await rebuild;
        assert.notEqual(phases.at(-1), "after-page-upsert");
      })
    );

    await t.test("small rebuilds of one source finish beside a long rebuild of another", () =>
      fixture(async (long) => {
        for (let i = 0; i < 1001; i += 1) await long.ingest(`r${i}`, { content: `message ${i}` });
        const small = await addSource();
        await small.ingest("second", { content: "another message" });
        const wordsOnPage = gate();
        const meaningOnPage = gate();
        const release = gate();
        __setLexicalBackfillPhaseHookForTest(async (phase: string, at: { connectorInstanceId?: string }) => {
          if (phase !== "after-page-upsert" || at.connectorInstanceId !== long.instance) return;
          wordsOnPage.open();
          await release.opened;
        });
        __setSemanticRepairPhaseHookForTest(async (phase, at) => {
          if (phase !== "after-page-publish" || at.connectorInstanceId !== long.instance) return;
          meaningOnPage.open();
          await release.opened;
        });
        const ended: string[] = [];
        const track = (name: string, work: Promise<unknown>) => work.then(() => void ended.push(name));

        const longMeaning = track("long meaning", long.rebuild());
        await meaningOnPage.opened;
        const smallMeaning = track("small meaning", small.rebuild());
        // A page of meanings that hangs holds up other meanings, but no words.
        await track("small words", small.lexicalRebuild());
        await small.ingest("third", { content: "a third message" });

        const longWords = track("long words", long.lexicalRebuild());
        await wordsOnPage.opened;
        const smallWords = track("small words again", small.lexicalRebuild());
        await delay(20);
        assert.deepEqual(ended, ["small words"], "one page of each index at a time");

        release.open();
        await Promise.all([longMeaning, smallMeaning, longWords, smallWords]);
        assert.ok(ended.indexOf("small meaning") < ended.indexOf("long meaning"), ended.join(", "));
        assert.ok(ended.indexOf("small words again") < ended.indexOf("long words"), ended.join(", "));
        assert.ok((await small.entries()).includes("second/content"));
      })
    );

    await t.test("of two equal rebuilds only the first does the work", () =>
      fixture(async (f) => {
        await f.ingest("second", { content: "another message" });
        const passes: string[] = [];
        __setLexicalBackfillPhaseHookForTest((phase: string) => {
          if (phase === "before-meta-publication") passes.push("words");
        });
        __setSemanticRepairPhaseHookForTest((phase) => {
          if (phase === "before-progress-upsert") passes.push("meaning");
        });
        await Promise.all([f.lexicalRebuild(), f.lexicalRebuild()]);
        await Promise.all([f.rebuild(), f.rebuild()]);
        assert.deepEqual(passes, ["words", "meaning"]);
      })
    );
  });
}

/** Runs a rebuild of `pages` pages that notes each of them. */
function rebuildIn(order: PageOrder, seen: string[]) {
  return (
    stream: string,
    pages: number,
    { onPage, signal, target = "" }: { onPage?: () => unknown; signal?: AbortSignal; target?: string } = {}
  ) =>
    order.run({ stream, target }, signal, async (turns) => {
      for (let page = 1; page <= pages; page += 1) {
        await turns.next();
        seen.push(`${stream}${target}${page}`);
        await onPage?.();
      }
    });
}

test("rebuilds take turns page by page, first come first served", async () => {
  const seen: string[] = [];
  const rebuild = rebuildIn(new PageOrder(), seen);
  await Promise.all([rebuild("a", 4), rebuild("b", 2), rebuild("c", 1)]);
  assert.deepEqual(seen, ["a1", "b1", "c1", "a2", "b2", "a3", "a4"]);
});

test("a rebuild that is aborted in the queue, or throws on its page, holds up nothing", async () => {
  const seen: string[] = [];
  const rebuild = rebuildIn(new PageOrder(), seen);
  const release = gate();
  const abort = new AbortController();
  const failing = rebuild("a", 2, {
    onPage: async () => {
      await release.opened;
      throw new Error("page failed");
    },
  });
  const aborted = rebuild("b", 1, { signal: abort.signal });
  const last = rebuild("c", 1);
  await delay(5);
  abort.abort(new Error("shutdown"));
  await assert.rejects(aborted, /shutdown/);
  assert.deepEqual(seen, ["a1"], "the last one still waits for its turn");
  release.open();
  await assert.rejects(failing, /page failed/);
  await last;
  assert.deepEqual(seen, ["a1", "c1"]);
});

test("a rebuild whose abort comes together with its turn passes the turn on", async () => {
  const seen: string[] = [];
  const rebuild = rebuildIn(new PageOrder(), seen);
  const abort = new AbortController();
  const first = rebuild("a", 1, { onPage: () => queueMicrotask(() => abort.abort(new Error("shutdown"))) });
  const aborted = rebuild("b", 1, { signal: abort.signal });
  const last = rebuild("c", 1);
  await assert.rejects(aborted, /shutdown/);
  await Promise.all([first, last]);
  assert.deepEqual(seen, ["a1", "c1"]);
});

test("a replacement goes on beside a page of the older rebuild that never ends; other streams and equal rebuilds wait", async () => {
  const seen: string[] = [];
  const rebuild = rebuildIn(new PageOrder(), seen);
  const release = gate();
  const older = rebuild("a", 1, { onPage: () => release.opened, target: "-old-" });
  const equal = rebuild("a", 1, { target: "-old-" });
  const other = rebuild("b", 1);
  await rebuild("a", 2, { target: "-new-" });
  await delay(5);
  assert.deepEqual(seen, ["a-old-1", "a-new-1", "a-new-2"]);
  release.open();
  await Promise.all([older, equal, other]);
  assert.deepEqual(seen.slice(3).sort(), ["a-old-1", "b1"]);
});

test("two overlapping rebuilds of one stream do not keep the turn between them", async () => {
  const seen: string[] = [];
  const rebuild = rebuildIn(new PageOrder(), seen);
  await Promise.all([rebuild("a", 9, { target: "-old-" }), rebuild("a", 9, { target: "-new-" }), rebuild("b", 1)]);
  assert.ok(seen.indexOf("b1") < 5, seen.join(" "));
});
