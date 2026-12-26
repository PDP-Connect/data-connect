// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Newest first" for a search in Explore: what a person sees, on SQLite and PostgreSQL.
 *
 * Risks: a match is missing, shown twice or out of order when the search needs several requests; records that arrive
 * later move a page that is read again; records with the same date are lost or repeated where the database sorts their
 * keys in another order than JavaScript; one person finds another person's record; the walk and the word index disagree
 * about what matches. The expected lists are written down from the fixture, never read back from the code under test.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  executeExploreWordSearch,
  type WordSearchInput,
  type WordSearchOutput,
} from "../operations/rs-explore-word-search/index.ts";
import { registerConnector } from "../server/auth.ts";
import { __setSqlitePrepareObserverForTest, closeDb, getDb, initDb } from "../server/db.ts";
import { buildWordSearchDeps } from "../server/explore-word-search.ts";
import { type PersonScope, personScopeFromOwnerToken } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  forgetPostgresReadIndexValidity,
  initPostgresStorage,
  postgresQuery,
  runPostgresRunHistoryIndexMaintenance,
} from "../server/postgres-storage.ts";
import { drainConnectorInstanceIndexWork, ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CONNECTOR = "newest-first";
const MANIFEST_URI = `https://registry.pdpp.dev/connectors/${CONNECTOR}`;
const stream = (name: string, searchable: boolean) => ({
  consent_time_field: "created_at",
  cursor_field: "created_at",
  name,
  primary_key: ["id"],
  ...(searchable && { query: { search: { lexical_fields: ["title", "body"] } } }),
  schema: {
    properties: {
      body: { type: "string" },
      created_at: { format: "date-time", type: "string" },
      id: { type: "string" },
      note: { type: "string" },
      title: { type: "string" },
    },
    required: ["id"],
    type: "object",
  },
  selection: { fields: true, resources: true },
  semantics: "append_only",
});
const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR,
    display_name: "Newest first",
    manifest_uri: MANIFEST_URI,
    protocol_version: "0.1.0",
    streams: [stream("letters", true), stream("posts", true), stream("steps", false)],
    version: "1.0.0",
  },
  { sourceId: MANIFEST_URI }
);

const day = (n: number): string => new Date(Date.UTC(2024, 0, n)).toISOString();
const personOf = (id: string): PersonScope => personScopeFromOwnerToken({ tokenInfo: { subject_id: id } });
const ANNA = personOf("owner_local");
const BEN = personOf("person_ben");
const CLEO = personOf("person_cleo");

async function connect(id: string, ownerSubjectId: string): Promise<void> {
  await createRequestConnectorInstanceStore().upsert({
    connectorId: CONNECTOR,
    connectorInstanceId: id,
    createdAt: day(1),
    displayName: id,
    ownerSubjectId,
    sourceBinding: { account: id },
    sourceBindingKey: id,
    sourceKind: "account",
    status: "active",
    updatedAt: day(1),
  });
}

async function save(connection: string, streamName: string, key: string, data: Record<string, unknown>): Promise<void> {
  await ingestRecord(
    { connector_id: CONNECTOR, connector_instance_id: connection },
    { data: { id: key, ...data }, emitted_at: day(1), key, stream: streamName }
  );
}

async function run(sql: string, params: string[], isPostgres: boolean): Promise<void> {
  if (isPostgres) {
    let n = 0;
    await postgresQuery(sql.replaceAll("?", () => `$${(n += 1)}`), params);
  } else {
    getDb().prepare(sql).run(...params);
  }
}

type Limits = NonNullable<Parameters<typeof buildWordSearchDeps>[2]>;
/** `named`: the word index names the matches. `walk`: too many matches, three records looked at per request. */
const METHODS: Record<"named" | "walk", Limits> = { named: {}, walk: { namedMatches: 0, walkRecords: 3 } };

const search = async (person: PersonScope, q: string, limits: Limits, input: WordSearchInput = {}): Promise<WordSearchOutput> =>
  executeExploreWordSearch({ limit: 2, ...input }, await buildWordSearchDeps(person, q, limits));
const keysOf = (page: WordSearchOutput): string[] => page.data.map((record) => record.record_key);

/** Searches to the end as the page does: fill a screen, then start the next. Returns each screen and its cursor. */
async function allScreens(person: PersonScope, q: string, limits: Limits, input: WordSearchInput = {}) {
  const screens: { cursor: string; keys: string[]; requests: number }[] = [];
  let page = await search(person, q, limits, input);
  for (;;) {
    const screen = { cursor: page.page_cursor, keys: keysOf(page), requests: 1 };
    while (page.searched_back_to !== null) {
      // biome-ignore lint/performance/noAwaitInLoops: each request starts where the one before stopped.
      page = await search(person, q, limits, { ...input, cursor: page.page_cursor, read: "fill" });
      screen.keys.push(...keysOf(page));
      screen.cursor = page.page_cursor;
      screen.requests += 1;
    }
    screens.push(screen);
    assert.ok(screens.length < 50, "the search ends");
    if (!page.has_more) {
      return screens;
    }
    page = await search(person, q, limits, { ...input, cursor: page.page_cursor });
  }
}

const MIXED = [
  "Straße und CAFÉ",
  "cafe\u0301 au lait",
  "party 🎉 tonight",
  "東京 の 天気",
  "東京都",
  "well-known mail-server",
  "see https://example.org/a-b?c=d_e",
  "two words here and more words",
  "words two apart",
  'she said "good morning" twice',
  "good evening, morning person",
  "İstanbul ILIK",
  "it's o'clock",
  "x".repeat(3000),
];
const MIXED_QUERIES = [
  "strasse", "STRASSE", "straße", "cafe", "CAFÉ", "🎉", "party 🎉", "東京", "東京都", "well-known", "known well",
  "mail-server", "https://example.org/a-b?c=d_e", "example.org", "two words", "words two", '"good morning"', "morning good",
  "istanbul", "ilik", "o'clock", "x".repeat(3000), "x".repeat(2999), "!!!", "nothing",
];

/** Keys that a language-aware database order and a comparison of characters sort differently, all on one date. */
const SAME_DATE_KEYS = Array.from({ length: 60 }, (_, n) => {
  const start = ["a", "B", "b", "-", "_", "\u{1f389}", "\uff21"][n % 7];
  const letter = String.fromCharCode((n % 2 ? 65 : 97) + ((n * 7) % 26));
  return `${start}${letter}${n % 3 ? "-" : "_"}${n}`;
});

function defineTests(name: string, isPostgres: boolean, withDatabase: (run: () => Promise<void>) => Promise<void>): void {
  test(`${name}: a search by date finds everything, once, in order, for one person`, { timeout: 180_000 }, async (t) => {
    configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
    t.after(() => configureSemanticBackend(null));
    await withDatabase(async () => {
      await registerConnector(manifest);
      await connect("anna_mail", "owner_local");
      await connect("anna_blog", "owner_local");
      await connect("ben_mail", "person_ben");
      // The word is on days 4, 5, 6, 20 and 40, in two sources and two kinds; the rest does not have it.
      for (let n = 1; n <= 40; n += 1) {
        const at = { created_at: day(n) };
        const title = [4, 6, 20, 40].includes(n) ? "The Harbour at noon" : "Nothing here";
        await save("anna_mail", n === 20 ? "posts" : "letters", `mail_${n}`, { ...at, title });
      }
      await save("anna_blog", "posts", "blog_5", { body: "old harbour", created_at: day(5), title: "Trip" });
      await save("anna_blog", "posts", "hidden", { created_at: day(30), note: "harbour in a field that is not searched" });
      await save("anna_blog", "steps", "steps", { created_at: day(31), title: "harbour in a kind that is not searched" });
      await save("anna_blog", "posts", "future", { created_at: "2999-01-01T00:00:00.000Z", title: "harbour one day" });
      await save("anna_blog", "posts", "undated", { title: "harbour without a date" });
      await save("ben_mail", "letters", "ben_7", { created_at: day(7), title: "Ben's harbour" });
      await run("UPDATE records SET first_copied_at = NULL WHERE record_key = ?", ["undated"], isPostgres);
      for (const [index, title] of MIXED.entries()) {
        await save("ben_mail", "posts", `mixed_${index}`, { created_at: day(100 + index), title });
      }
      await drainConnectorInstanceIndexWork();

      if (!isPostgres) {
        await t.test("on a large account no statement reads a whole source: each enters an index at its place", async () => {
          const statements = new Set<string>();
          __setSqlitePrepareObserverForTest((text) => statements.add(text));
          try {
            for (const limits of Object.values(METHODS)) {
              const [first] = await allScreens(ANNA, "harbour", limits);
              await search(ANNA, "harbour", limits, { cursor: first?.cursor, read: "again" });
            }
          } finally {
            __setSqlitePrepareObserverForTest(null);
          }
          const plans = (marker: string) => {
            const found = [...statements].filter((text) => text.includes(marker));
            assert.ok(found.length > 0, `a statement with "${marker}" was made`);
            return found.map((text) =>
              (getDb().prepare(`EXPLAIN QUERY PLAN ${text}`).all(...text.split("?").slice(1).map(() => "[]")) as { detail: string }[])
                .map((row) => row.detail)
                .join("\n")
            );
          };
          for (const plan of plans("kinds(id, stream)")) {
            assert.match(plan, /SEARCH \w+ USING COVERING INDEX \w+ \(connector_instance_id=\? AND deleted=\? AND stream>\?\)/u);
          }
          for (const plan of plans("named_key")) {
            assert.match(plan, /SEARCH records USING INDEX \w+ \(connector_instance_id=\? AND stream=\? AND record_key=\?/u);
          }
          for (const plan of plans("semantic_time, ''), first_copied_at) <= ?")) {
            assert.doesNotMatch(plan, /SCAN records/u);
          }
        });
      }

      for (const [method, limits] of Object.entries(METHODS)) {
        await t.test(`${method}: newest first across sources, no gap and no repeat`, async () => {
          const screens = await allScreens(ANNA, "harbour", limits);
          assert.deepEqual(screens.map((screen) => screen.keys).filter((keys) => keys.length > 0), [
            ["mail_40", "mail_20"],
            ["mail_6", "blog_5"],
            ["mail_4"],
          ]);
          assert.equal(screens.some((screen) => screen.requests > 1), method === "walk", "only the walk needs several requests");
        });

        await t.test(`${method}: a chosen source or kind narrows it, and the other person sees only their own`, async () => {
          const keys = async (person: PersonScope, input: WordSearchInput) =>
            (await allScreens(person, "harbour", limits, input)).flatMap((screen) => screen.keys);
          assert.deepEqual(await keys(ANNA, { connectionIds: ["anna_blog"] }), ["blog_5"]);
          assert.deepEqual(await keys(ANNA, { streams: ["posts"] }), ["mail_20", "blog_5"]);
          assert.deepEqual(await keys(ANNA, { excludeStreams: ["posts"] }), ["mail_40", "mail_6", "mail_4"]);
          assert.deepEqual(await keys(BEN, {}), ["ben_7"]);
          assert.deepEqual(await keys(ANNA, { connectionIds: ["ben_mail"] }), []);
          const [annas] = await allScreens(ANNA, "harbour", limits);
          assert.deepEqual(keysOf(await search(BEN, "harbour", limits, { cursor: annas?.cursor, read: "again" })), []);
          assert.deepEqual(keysOf(await search(BEN, "harbour", limits, { cursor: annas?.cursor, read: "next" })), []);
        });

        await t.test(`${method}: a record in the future is upcoming, not first`, async () => {
          const page = await search(ANNA, "harbour", limits, { upcomingLimit: 10 });
          assert.deepEqual(page.upcoming.map((record) => record.record_key), ["future"]);
          assert.equal(page.upcoming_total, 1);
        });

        await t.test(`${method}: the row's date is the date it is sorted by, with the words marked`, async () => {
          const { data } = await search(ANNA, "harbour", limits, { limit: 5, streams: ["posts"] });
          const found = data[0] ?? (await search(ANNA, "harbour", { ...limits, walkRecords: 50 }, { streams: ["posts"] })).data[0];
          assert.equal(found?.semantic_time, day(20));
          assert.equal(found?.snippet?.text, "The <mark>Harbour</mark> at noon");
        });
      }

      await t.test("the walk and the word index find the same in a mixed set of texts", async () => {
        for (const q of MIXED_QUERIES) {
          const found = async (limits: Limits) =>
            (await allScreens(BEN, q, limits, { limit: 50 })).flatMap((screen) => screen.keys);
          assert.deepEqual(await found({ namedMatches: 0, walkRecords: 100 }), await found({}), `"${q.slice(0, 40)}"`);
        }
        const count = async (q: string) => (await search(BEN, q, {}, { limit: 50 })).data.length;
        // The comparison above would also pass if both found nothing.
        assert.deepEqual([await count("cafe"), await count("東京"), await count("two words"), await count("!!!")], [2, 1, 2, 0]);
      });

      await t.test("records with the same date are all found, once, in one order", async () => {
        const all: string[] = [];
        for (const connection of ["cleo_mail", "cleo_blog"]) {
          await connect(connection, "person_cleo");
          for (const key of SAME_DATE_KEYS) {
            await save(connection, "letters", key, { created_at: day(3), title: "harbour" });
            all.push(`${connection} ${key}`);
          }
        }
        await drainConnectorInstanceIndexWork();
        if (isPostgres) {
          const { rows } = await postgresQuery("SELECT DISTINCT record_key FROM records ORDER BY record_key", []);
          const keys = rows.map((row) => row.record_key as string);
          assert.notDeepEqual(keys, [...keys].sort(), "this database sorts as JavaScript does, so the test shows nothing");
        }
        for (const [method, limits] of Object.entries({
          named: { namedPiece: 7 },
          walk: { namedMatches: 0, walkRecords: 50 },
        } satisfies Record<string, Limits>)) {
          const read = async (limit: number): Promise<string[]> => {
            const found: string[] = [];
            let page = await search(CLEO, "harbour", limits, { limit });
            for (let requests = 1; ; requests += 1) {
              found.push(...page.data.map((record) => `${record.connector_instance_id} ${record.record_key}`));
              assert.ok(requests < 100, "the search ends");
              if (!page.has_more) {
                return found;
              }
              const unfinished = page.searched_back_to !== null;
              page = await search(CLEO, "harbour", limits, { cursor: page.page_cursor, limit, read: unfinished ? "fill" : "next" });
            }
          };
          const small = await read(7);
          const missing = all.filter((record) => !small.includes(record)).length;
          const repeated = small.length - new Set(small).size;
          assert.deepEqual({ method, missing, repeated }, { method, missing: 0, repeated: 0 });
          assert.deepEqual(small, await read(100), `${method}: the size of a screen does not change the order`);
        }
      });

      // Last: these change the data.
      for (const [method, limits] of Object.entries(METHODS)) {
        await t.test(`${method}: screens read again stay as they were when matching records arrive`, async () => {
          const screens = await allScreens(ANNA, "harbour", limits);
          const late = `late_${method}`;
          await save("anna_mail", "letters", late, { created_at: day(41), title: "harbour again" });
          await save("anna_mail", "letters", `${late}_old`, { created_at: day(10), title: "harbour again" });
          await drainConnectorInstanceIndexWork();
          for (const screen of screens) {
            assert.deepEqual(keysOf(await search(ANNA, "harbour", limits, { cursor: screen.cursor, read: "again" })), screen.keys);
          }
          const rest = await search(ANNA, "harbour", { ...limits, walkRecords: 100 }, { cursor: screens[0]?.cursor, limit: 50 });
          assert.ok(!keysOf(rest).some((key) => key.startsWith(late)), "the fixed set goes on under the first screen");
          assert.equal(keysOf(await search(ANNA, "harbour", { ...limits, walkRecords: 100 }))[0], late, "a new search has it");
          await run("DELETE FROM records WHERE record_key IN (?, ?)", [late, `${late}_old`], isPostgres);
        });
      }

      await t.test("a deleted record leaves its screen, and a cursor of something else is refused", async () => {
        const [first] = await allScreens(ANNA, "harbour", {});
        await run("UPDATE records SET deleted = TRUE WHERE record_key = ?", ["mail_20"], isPostgres);
        assert.deepEqual(keysOf(await search(ANNA, "harbour", {}, { cursor: first?.cursor, read: "again" })), ["mail_40"]);
        await assert.rejects(search(ANNA, "harbour", {}, { cursor: "ecr1_unknown" }), { code: "invalid_cursor" });
      });
    });
  });
}

defineTests("sqlite", false, async (runTest) => {
  initDb(":memory:");
  try {
    await runTest();
  } finally {
    closeDb();
  }
});

if (configuredPostgresTestUrl) {
  const connectionString = configuredPostgresTestUrl;
  defineTests("postgres", true, async (runTest) => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString,
        databaseName: `pdpp_explore_words_${process.pid.toString(16)}`,
        // Sorts as a usual installation (en_US). A test server often has the plain "C" order, which hides mistakes.
        databaseOptions: "TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C' LOCALE_PROVIDER icu ICU_LOCALE 'en-US'",
      },
      async (databaseUrl) => {
        initDb(":memory:");
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          // A record without a date is left out of the feed once this index is built, as it is on a running server.
          await runPostgresRunHistoryIndexMaintenance();
          forgetPostgresReadIndexValidity();
          await runTest();
        } finally {
          closeDb();
        }
      }
    );
  });
}
