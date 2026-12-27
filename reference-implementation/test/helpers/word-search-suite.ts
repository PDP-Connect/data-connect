// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a search for words must find, and may say about it, on both databases.
 * word-search.test.ts and word-search.postgres.test.ts run the same tests, so
 * every expected answer below is written once.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../../server/auth.ts";
import { getDb } from "../../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../../server/owner-auth.ts";
import { isPostgresStorageBackend, postgresQuery } from "../../server/postgres-storage.ts";
import { ingestRecord } from "../../server/records.ts";
import { createRequestConnectorInstanceStore } from "../../server/request-store-factories.ts";
import { __setLexicalBackfillPhaseHookForTest, lexicalIndexBackfillForManifest, runLexicalSearch } from "../../server/search.ts";
import { reconcileSearchIndexDirtyScope } from "../../server/search-index-reconcile.ts";
import { configureSemanticBackend, makeStubBackend } from "../../server/search-semantic.ts";
import {
  makeDefaultAccountConnectorInstanceId,
  READABLE_CONNECTION_STATUSES,
} from "../../server/stores/connector-instance-store.ts";
import { differentWords } from "./different-words.ts";
import { withFixtureSourceDeclaration } from "./fixture-source-declaration.ts";
import { queuedScope, STREAM } from "./search-index-position-walk.ts";

export const instanceOf = (connector: string) =>
  makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, connector);

export function wordManifest(connector: string, fields: readonly string[]) {
  const source = `https://sources.example/${connector}`;
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: connector,
      display_name: connector,
      manifest_uri: source,
      protocol_version: "0.1.0",
      streams: [
        {
          name: STREAM,
          primary_key: ["id"],
          query: { search: { lexical_fields: [...fields], semantic_fields: [...fields] } },
          schema: {
            properties: { body: { type: "string" }, id: { type: "string" }, title: { type: "string" } },
            required: ["id"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "0.1.0",
    },
    { sourceId: source }
  );
}

/** What each source declares now; a search is planned with it. */
const declaredNow = new Map<string, ReturnType<typeof wordManifest>>();

/** Registers (or updates) a source as `POST /connectors` does, and connects it. */
export async function declare(connector: string, fields: readonly string[]) {
  const manifest = wordManifest(connector, fields);
  declaredNow.set(connector, manifest);
  await registerConnector(manifest);
  const connection = await createRequestConnectorInstanceStore().ensureDefaultAccountConnection({
    connectorId: connector,
    now: "2026-12-24T00:00:00.000Z",
    ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
  });
  assert.equal(connection.connectorInstanceId, instanceOf(connector));
}

export async function saveTexts(connector: string, texts: Readonly<Record<string, Record<string, string>>>) {
  for (const [key, fields] of Object.entries(texts)) {
    // biome-ignore lint/performance/noAwaitInLoops: versions follow the keys.
    const outcome = await ingestRecord(
      { connector_id: connector, connector_instance_id: instanceOf(connector) },
      { data: { id: key, ...fields }, emitted_at: "2026-12-24T00:00:00.000Z", key, stream: STREAM },
      { deferIndexes: true }
    );
    assert.equal(outcome.accepted, true, `${key} is saved`);
  }
}

/** Runs the queued index work of a source until none is left. */
export async function finishIndexes(connector: string) {
  const outcomes: string[] = [];
  for (let round = 0; round < 3; round += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: one round can leave work for the next.
    const scope = await queuedScope(instanceOf(connector));
    if (!scope) {
      return outcomes;
    }
    outcomes.push((await reconcileSearchIndexDirtyScope(scope)).outcome);
  }
  assert.equal(await queuedScope(instanceOf(connector)), undefined, `the index work does not end: ${outcomes}`);
  return outcomes;
}

export interface WordAnswer {
  accuracy: string | undefined;
  complete: boolean | undefined;
  count: number | undefined;
  keys: string[];
  snippets: (string | undefined)[];
}

/** The search an app with access to the whole stream makes. */
export async function searchWords(connector: string, q: string, limit = 25): Promise<WordAnswer> {
  const { envelope } = await runLexicalSearch({
    buildOwnerReadGrantForManifest: () => ({ streams: [{ name: STREAM }] }),
    getOwnerSubjectId: () => OWNER_AUTH_DEFAULT_SUBJECT_ID,
    opts: { lexicalRetrievalSupported: true },
    req: { query: { limit: String(limit), q } },
    resolveGrantManifest: async () => ({
      manifest: declaredNow.get(connector),
      storageBinding: { connector_id: connector },
    }),
    resolveOwnerManifestFromScope: () => Promise.reject(new Error("an app's search does not ask for the owner's")),
    resolveOwnerScopeForConnector: () => ({ connectorId: connector }),
    resolveOwnerVisibleConnectorIds: () => [connector],
    tokenInfo: {
      client_id: "word_search_test",
      grant: {
        source: { id: connector, kind: "connector" },
        streams: [{ fields: ["body", "id", "title"], instance_ids: [instanceOf(connector)], name: STREAM }],
      },
      grant_id: "word_search_test",
      pdpp_token_kind: "client",
      subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    },
  } as never);
  const page = envelope as {
    data: { record_key: string; snippet?: { text?: string } }[];
    meta?: { count?: number; count_accuracy?: string; recall?: { complete?: boolean } };
  };
  return {
    accuracy: page.meta?.count_accuracy,
    complete: page.meta?.recall?.complete,
    count: page.meta?.count,
    keys: page.data.map((hit) => hit.record_key).sort(),
    snippets: page.data.map((hit) => hit.snippet?.text),
  };
}

export const exact = (...keys: string[]) => ({ accuracy: "exact", complete: true, count: keys.length, keys });
export const atLeast = (...keys: string[]) => ({ accuracy: "lower_bound", complete: false, count: keys.length, keys });

export function withoutSnippets({ accuracy, complete, count, keys }: WordAnswer) {
  return { accuracy, complete, count, keys };
}

/**
 * @param holdsEveryWord false when one text can have more words than the index
 *   holds (PostgreSQL): then the answer must say "at least".
 * @param meaningEntries how many entries the index by meaning has for a source.
 */
export function defineWordSearchTests({
  database,
  holdsEveryWord,
  meaningEntries,
  withDatabase,
}: {
  database: string;
  holdsEveryWord: boolean;
  meaningEntries: (instance: string) => Promise<number> | number;
  withDatabase: (run: () => Promise<void>) => Promise<void>;
}) {
  const options = { concurrency: false, timeout: 120_000 } as const;
  const run = (work: () => Promise<void>) =>
    withDatabase(async () => {
      configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
      try {
        await work();
      } finally {
        __setLexicalBackfillPhaseHookForTest(null);
        configureSemanticBackend(null);
      }
    });

  test(`${database}: a search finds the parts of an address, a link and a path`, options, async () => {
    await run(async () => {
      const connector = "word-parts";
      await declare(connector, ["title"]);
      await saveTexts(connector, {
        accent: { title: "Café Zürich" },
        apart: { title: "a widget that acme sells" },
        link: { title: "see https://github.com/acme/widget now" },
        mail: { title: "Receipt from billing@stripe.com" },
        path: { title: "opened /home/me/code/budget-app/README.md" },
      });
      await finishIndexes(connector);
      for (const [q, ...keys] of [
        ["stripe", "mail"],
        ["billing", "mail"],
        ["billing@stripe.com", "mail"],
        ["RECEIPT stripe", "mail"],
        ["github", "link"],
        ["widget", "apart", "link"],
        ["acme widget", "apart", "link"],
        // One part between spaces is found only where its words stand together.
        ["acme/widget", "link"],
        ["https://github.com/acme/widget", "link"],
        ["budget", "path"],
        ["budget-app", "path"],
        ["readme", "path"],
        ["/home/me/code", "path"],
        ["cafe zurich", "accent"],
        ["strip"],
        ["stripe/billing"],
        ["@"],
      ] as const) {
        // biome-ignore lint/performance/noAwaitInLoops: one search after the other.
        assert.deepEqual(withoutSnippets(await searchWords(connector, q)), exact(...keys), q);
      }
      assert.deepEqual((await searchWords(connector, "stripe")).snippets, [
        "Receipt from billing@<mark>stripe</mark>.com",
      ]);
      assert.deepEqual((await searchWords(connector, "budget")).snippets, [
        "opened /home/me/code/<mark>budget</mark>-app/README.md",
      ]);
    });
  });

  test(`${database}: a very long message is found, and stops neither index`, options, async () => {
    await run(async () => {
      const connector = "word-long";
      const long = `ostrich ${differentWords(400_000)} emu`;
      await declare(connector, ["title"]);
      await saveTexts(connector, {
        a: { body: "heron first", title: "ostrich first" },
        b: { body: long, title: long },
        c: { body: "heron last", title: "ostrich last" },
      });
      assert.deepEqual(await finishIndexes(connector), ["converged"]);
      const says = holdsEveryWord ? exact : atLeast;
      assert.deepEqual(withoutSnippets(await searchWords(connector, "ostrich")), says("a", "b", "c"));
      assert.deepEqual(withoutSnippets(await searchWords(connector, "last")), says("c"));
      // The end of the long text did not fit on PostgreSQL. A search for it may not say that nothing is there.
      assert.deepEqual(withoutSnippets(await searchWords(connector, "emu")), holdsEveryWord ? exact("b") : atLeast());
      assert.equal(await meaningEntries(instanceOf(connector)), 3);

      // An update of the source that adds a search field reads every record again.
      await declare(connector, ["title", "body"]);
      await finishIndexes(connector);
      assert.deepEqual(withoutSnippets(await searchWords(connector, "heron")), says("a", "c"));
      assert.equal(await meaningEntries(instanceOf(connector)), 6);
    });
  });

  test(`${database}: a long message whose words all fit is searched like a short one`, options, async () => {
    await run(async () => {
      const connector = "word-fits";
      await declare(connector, ["title"]);
      await saveTexts(connector, {
        long: { title: `${differentWords(90_000)} acme/widget and stripe, later billing` },
        short: { title: "nothing here" },
      });
      await finishIndexes(connector);
      assert.deepEqual(withoutSnippets(await searchWords(connector, "acme/widget")), exact("long"));
      assert.deepEqual(withoutSnippets(await searchWords(connector, "billing@stripe.com")), exact());
      assert.deepEqual(withoutSnippets(await searchWords(connector, "billing@stripe")), exact(), "the words stand apart");
      assert.match((await searchWords(connector, "acme/widget")).snippets[0] ?? "", /<mark>acme\/widget<\/mark> and/);
    });
  });

  test(`${database}: a search says "at least" until a changed source is read again`, options, async () => {
    await run(async () => {
      const connector = "word-update";
      await declare(connector, ["title"]);
      await saveTexts(connector, { a: { body: "heron", title: "ostrich" }, b: { body: "ostrich", title: "heron" } });
      await finishIndexes(connector);
      assert.deepEqual(withoutSnippets(await searchWords(connector, "ostrich")), exact("a"));

      const during: ReturnType<typeof withoutSnippets>[] = [];
      const markers: Array<string | undefined> = [];
      __setLexicalBackfillPhaseHookForTest(async (phase) => {
        if (phase === "before-meta-publication") {
          during.push(withoutSnippets(await searchWords(connector, "ostrich")));
        }
        if (phase === "after-page-upsert") {
          const meta = isPostgresStorageBackend()
            ? (await postgresQuery<{ fields_fingerprint: string }>(
                "SELECT fields_fingerprint FROM lexical_search_meta WHERE connector_instance_id = $1 AND stream = $2",
                [instanceOf(connector), STREAM]
              )).rows[0]
            : getDb().prepare("SELECT fields_fingerprint FROM lexical_search_meta WHERE connector_instance_id = ? AND stream = ?")
                .get(instanceOf(connector), STREAM) as { fields_fingerprint: string } | undefined;
          markers.push(meta?.fields_fingerprint);
        }
      });
      await declare(connector, ["title", "body"]);
      await finishIndexes(connector);
      __setLexicalBackfillPhaseHookForTest(null);
      assert.deepEqual(during, [atLeast("a")]);
      assert.ok(markers.length > 0);
      assert.ok(markers.every((marker) => marker === "lexical-rebuild-incomplete"));
      assert.deepEqual(withoutSnippets(await searchWords(connector, "ostrich")), exact("a", "b"));
    });
  });

  async function interruptedWordRebuild(connector: string) {
    await declare(connector, ["title"]);
    const keys = Array.from({ length: 1100 }, (_, index) => `entry-${String(index).padStart(4, "0")}`);
    const first = keys[0];
    const last = keys[keys.length - 1];
    assert.ok(first && last);
    await saveTexts(
      connector,
      Object.fromEntries(
        keys.map((key) => [
          key,
          {
            title: key === first ? "firstcrane" : key === last ? "lastcrane" : "ordinary",
            body: key === last ? "bodyheron" : "ordinary",
          },
        ])
      )
    );
    await finishIndexes(connector);
    assert.deepEqual(withoutSnippets(await searchWords(connector, "firstcrane")), exact(first));
    assert.deepEqual(withoutSnippets(await searchWords(connector, "lastcrane")), exact(last));
    const stopped = new Error("pause the synthetic word rebuild");
    let interrupted = false;
    __setLexicalBackfillPhaseHookForTest(async (phase) => {
      if (phase === "after-page-upsert") {
        interrupted = true;
        throw stopped;
      }
    });
    try {
      // The registration rebuilds at once on SQLite and leaves the work to the queue on PostgreSQL.
      await assert.rejects(async () => {
        await declare(connector, ["title", "body"]);
        await lexicalIndexBackfillForManifest({ manifest: wordManifest(connector, ["title", "body"]) as never });
      }, (error: unknown) => error === stopped);
    } finally {
      __setLexicalBackfillPhaseHookForTest(null);
    }
    assert.equal(interrupted, true, "the rebuild reached its first completed page");
    return { first, last };
  }

  async function lexicalMeta(connector: string) {
    const params = [instanceOf(connector), STREAM];
    if (isPostgresStorageBackend()) {
      return (await postgresQuery("SELECT * FROM lexical_search_meta WHERE connector_instance_id = $1 AND stream = $2", params)).rows[0];
    }
    return getDb().prepare("SELECT * FROM lexical_search_meta WHERE connector_instance_id = ? AND stream = ?").get(...params);
  }

  test(`${database}: going back after an interrupted field change rebuilds the whole word index`, options, async () => {
    await run(async () => {
      const connector = "word-return";
      const { first, last } = await interruptedWordRebuild(connector);
      await declare(connector, ["title"]);
      await finishIndexes(connector);
      assert.deepEqual(withoutSnippets(await searchWords(connector, "firstcrane")), exact(first));
      assert.deepEqual(withoutSnippets(await searchWords(connector, "lastcrane")), exact(last));
    });
  });

  test(`${database}: an interrupted rebuild never claims exact recall while returning to the old fields`, options, async () => {
    await run(async () => {
      const connector = "word-stopped";
      const { last } = await interruptedWordRebuild(connector);
      const stopped = withoutSnippets(await searchWords(connector, "bodyheron"));
      assert.deepEqual(stopped, atLeast(...stopped.keys));
      // Going back rebuilds at once on SQLite and later on PostgreSQL: "exact" is said only with the whole answer.
      await declare(connector, ["title"]);
      const answer = withoutSnippets(await searchWords(connector, "lastcrane"));
      assert.deepEqual(answer, answer.accuracy === "exact" ? exact(last) : atLeast(...answer.keys));
    });
  });

  test(`${database}: continuing an interrupted field change indexes the newly declared words`, options, async () => {
    await run(async () => {
      const connector = "word-continue";
      const { last } = await interruptedWordRebuild(connector);
      // The pass of the next start.
      await lexicalIndexBackfillForManifest({ manifest: wordManifest(connector, ["title", "body"]) as never });
      await finishIndexes(connector);
      assert.deepEqual(withoutSnippets(await searchWords(connector, "bodyheron")), exact(last));
    });
  });

  test(`${database}: unchanged fields and records leave the word-index metadata row untouched`, options, async () => {
    await run(async () => {
      const connector = "word-unchanged";
      await declare(connector, ["title"]);
      await saveTexts(connector, { a: { title: "ostrich" } });
      await finishIndexes(connector);
      assert.ok(await lexicalMeta(connector), "the index has published metadata");
      // A distinct fixture timestamp detects a rewrite even within the same clock tick.
      const params = ["2026-01-01T00:00:00.000Z", instanceOf(connector), STREAM];
      if (isPostgresStorageBackend()) {
        await postgresQuery("UPDATE lexical_search_meta SET updated_at = $1 WHERE connector_instance_id = $2 AND stream = $3", params);
      } else {
        getDb().prepare("UPDATE lexical_search_meta SET updated_at = ? WHERE connector_instance_id = ? AND stream = ?").run(...params);
      }
      const before = await lexicalMeta(connector);
      assert.ok(before);
      await lexicalIndexBackfillForManifest({ manifest: wordManifest(connector, ["title"]) as never });
      assert.deepEqual(await lexicalMeta(connector), before);
    });
  });

  for (const status of READABLE_CONNECTION_STATUSES) {
    test(`${database}: the next start reads an outdated index of a source that is ${status} again`, options, async () => {
      await run(async () => {
        const connector = `word-${status}`;
        await declare(connector, ["title"]);
        await saveTexts(connector, { a: { title: "ostrich" } });
        await finishIndexes(connector);
        const write = async (sqlite: string, postgres: string, value: string) => {
          if (isPostgresStorageBackend()) await postgresQuery(postgres, [value, instanceOf(connector)]);
          else getDb().prepare(sqlite).run(value, instanceOf(connector));
        };
        await write(
          "UPDATE connector_instances SET status = ? WHERE connector_instance_id = ?",
          "UPDATE connector_instances SET status = $1 WHERE connector_instance_id = $2",
          status
        );
        await write(
          "UPDATE lexical_search_meta SET fields_fingerprint = ? WHERE connector_instance_id = ?",
          "UPDATE lexical_search_meta SET fields_fingerprint = $1 WHERE connector_instance_id = $2",
          "made by an earlier version"
        );
        assert.deepEqual(withoutSnippets(await searchWords(connector, "ostrich")), atLeast("a"));

        await lexicalIndexBackfillForManifest({ manifest: wordManifest(connector, ["title"]) as never });
        await finishIndexes(connector);
        assert.deepEqual(withoutSnippets(await searchWords(connector, "ostrich")), exact("a"));
      });
    });
  }
}
