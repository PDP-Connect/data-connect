// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// SQLite's word index can look up words, but not the source or the field of an entry. A search that asks for each source
// and field by itself reads every match again each time, and the server answers nobody while it does.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import { runLexicalSearch } from "../server/search.ts";
import { configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { STREAM } from "./helpers/search-index-position-walk.ts";
import Database from "./helpers/sqlite-driver.ts";
import { declare, finishIndexes, instanceOf, saveTexts, wordManifest } from "./helpers/word-search-suite.ts";

const ownerPersonOf = (subject: string) => personScopeFromOwnerToken({ tokenInfo: { subject_id: subject } });

const WINDOW = 200;
const FIELDS = ["body", "title"];
const sources = ["words-one", "words-two", "words-three"];

/** The owner's search over all sources, and the statements with a MATCH that it ran. */
async function search(q: string, { knowsPerson = true, subject = OWNER_AUTH_DEFAULT_SUBJECT_ID } = {}) {
  let matches = 0;
  const statement = Object.getPrototypeOf(getDb().prepare("SELECT 1")) as { iterate: (...args: unknown[]) => unknown };
  const original = statement.iterate;
  const spy = mock.method(statement, "iterate", function count(this: { source: string }, ...args: unknown[]) {
    matches += /\bMATCH\b/.test(this.source) ? 1 : 0;
    return original.apply(this, args);
  });
  try {
    const { envelope } = await runLexicalSearch({
      buildOwnerReadGrantForManifest: () => ({ streams: [{ fields: ["body", "id", "title"], name: STREAM }] }),
      getOwnerSubjectId: () => subject,
      ...(knowsPerson && { ownerPerson: ownerPersonOf(subject) }),
      opts: { lexicalRetrievalSupported: true },
      req: { query: { limit: "100", q } },
      resolveGrantManifest: () => Promise.reject(new Error("the owner's search asks for no grant")),
      resolveOwnerManifestFromScope: ({ storage_binding }: { storage_binding: { connector_id: string } }) =>
        Promise.resolve({ manifest: wordManifest(storage_binding.connector_id, FIELDS), storageBinding: storage_binding }),
      resolveOwnerScopeForConnector: (connectorId: string) => ({ storage_binding: { connector_id: connectorId } }),
      resolveOwnerVisibleConnectorIds: () => sources,
      tokenInfo: { pdpp_token_kind: "owner", subject_id: subject },
    } as never);
    const { data, meta } = envelope as {
      data: { connector_id: string; matched_fields: string[]; record_key: string; snippet?: { field: string; text: string } }[];
      meta: { count: number; count_accuracy: string };
    };
    return { data, matches, meta };
  } finally {
    spy.mock.restore();
  }
}

/** The keys of one window in order, asked for with a statement of its own. */
const windowOf = (source: string, field: string, q: string): string[] =>
  getDb()
    .prepare(
      `SELECT l.record_key AS key FROM lexical_search_index l
       JOIN records r ON r.connector_instance_id = l.connector_instance_id AND r.stream = l.stream AND r.record_key = l.record_key
       WHERE l.connector_instance_id = ? AND l.field = ? AND l.text MATCH ? AND r.deleted = 0
       ORDER BY bm25(lexical_search_index) LIMIT ${WINDOW}`
    )
    .all<{ key: string }>(instanceOf(source), field, q)
    .map(({ key }) => key);

const keysOf = (found: Awaited<ReturnType<typeof search>>, source: string): string[] =>
  found.data.filter((hit) => hit.connector_id === source).map((hit) => hit.record_key);

test("a search reads the matches once for all sources and fields, and finds what one search each finds", { timeout: 120_000 }, async () => {
  initDb(":memory:");
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    for (const [index, source] of sources.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: the sources share one database.
      await declare(source, FIELDS);
      const texts = Array.from({ length: index === 0 ? WINDOW + 30 : 12 }, (_, record) => [
        `${source}-${record}`,
        // Another length for each record, so that no two have the same rank.
        { body: "other words", title: `harbour ${"filler ".repeat(record + 1)}` },
      ]);
      await saveTexts(source, Object.fromEntries(texts));
      await finishIndexes(source);
    }
    const found = await search("harbour");
    assert.equal(found.matches, 2, "one statement ranks the matches and one reads the excerpts of the page");
    for (const source of sources) {
      const keys = keysOf(found, source);
      assert.ok(keys.length > 0, source);
      assert.deepEqual(keys, windowOf(source, "title", "harbour").slice(0, keys.length), source);
    }
    const alone = await search("harbour", { knowsPerson: false });
    assert.equal(alone.matches, sources.length * FIELDS.length, "a search that does not know its person asks for each window alone");
    assert.deepEqual([alone.data, alone.meta], [found.data, found.meta], "and finds the same");
    assert.deepEqual(found.data[0]?.matched_fields, ["title"]);
    assert.match(found.data[0]?.snippet?.text ?? "", /<mark>harbour<\/mark>/);
    assert.deepEqual([found.meta.count, found.meta.count_accuracy], [WINDOW + 24, "lower_bound"]);

    // A deleted record that is still in the word index must not take the place of another match.
    getDb().prepare("UPDATE records SET deleted = 1 WHERE record_key = ?").run("words-one-0");
    const after = await search("harbour");
    assert.equal(after.meta.count, WINDOW + 24);
    assert.equal(keysOf(after, "words-one")[0], "words-one-1");

    assert.deepEqual((await search("nowhere")).data, []);
  } finally {
    configureSemanticBackend(null);
    closeDb();
  }
});

const LISTS = ["granted_one", "granted_two", "private"];
const CONNECTOR = "words-lists";

/** One entry of the word index with its record, written past the server, so that a test decides every rank and row number. */
function putRecord(
  db: { prepare: (sql: string) => { run: (...values: never[]) => unknown } },
  { connector, instance, key, list }: { connector: string; instance: string; key: string; list: string },
  texts: Record<string, string>
) {
  const run = (sql: string, ...values: string[]) => db.prepare(sql).run(...(values as never[]));
  run(
    `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at)
     VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
    connector, instance, list, key, JSON.stringify({ created_at: "2025-02-03T04:05:06Z", id: key, ...texts })
  );
  for (const [field, text] of Object.entries(texts)) {
    run(
      `INSERT INTO lexical_search_index(connector_id, connector_instance_id, stream, record_key, field, text)
       VALUES (?, ?, ?, ?, ?, ?)`,
      connector, instance, list, key, field, text
    );
  }
}

const put = (db: Parameters<typeof putRecord>[0], list: string, key: string, texts: Record<string, string>) =>
  putRecord(db, { connector: CONNECTOR, instance: instanceOf(CONNECTOR), key, list }, texts);

interface Hit { matched_fields: string[]; record_key: string; snippet?: { field: string; text: string }; stream: string }

/** All pages of a search in `lists`, and of these only in the records in `named`, if given: the owner's, or an app's. */
async function searchAs(
  who: "app" | "owner",
  q: string,
  lists: readonly string[],
  named?: readonly string[],
  afterPage?: () => void
): Promise<Hit[]> {
  const base = wordManifest(CONNECTOR, FIELDS);
  const manifest = { ...base, streams: LISTS.flatMap((name) => base.streams.map((stream) => ({ ...stream, name }))) };
  const streams = lists.map((name) => ({
    fields: ["body", "id", "title"],
    instance_ids: [instanceOf(CONNECTOR)],
    name,
    ...(named ? { resources: named } : {}),
  }));
  const hits: Hit[] = [];
  let cursor: string | undefined;
  do {
    // biome-ignore lint/performance/noAwaitInLoops: each page gives the place of the next.
    const { envelope } = await runLexicalSearch({
      buildOwnerReadGrantForManifest: () => ({ streams }),
      getOwnerSubjectId: () => OWNER_AUTH_DEFAULT_SUBJECT_ID,
      ...(who === "owner" && { ownerPerson: ownerPersonOf(OWNER_AUTH_DEFAULT_SUBJECT_ID) }),
      opts: { lexicalRetrievalSupported: true },
      req: { query: { limit: "40", q, ...(cursor ? { cursor } : {}) } },
      resolveGrantManifest: async () => ({ manifest, storageBinding: { connector_id: CONNECTOR } }),
      resolveOwnerManifestFromScope: async () => ({ manifest, storageBinding: { connector_id: CONNECTOR } }),
      resolveOwnerScopeForConnector: () => ({ storage_binding: { connector_id: CONNECTOR } }),
      resolveOwnerVisibleConnectorIds: () => [CONNECTOR],
      tokenInfo: who === "owner" ? { pdpp_token_kind: "owner", subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } : {
        client_id: "word_search_test",
        grant: { source: { id: CONNECTOR, kind: "connector" }, streams },
        grant_id: "word_search_test",
        pdpp_token_kind: "client",
        subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID,
      },
    } as never);
    const page = envelope as { data: Hit[]; next_cursor?: string };
    hits.push(...page.data);
    cursor = page.next_cursor;
    afterPage?.();
  } while (cursor);
  return hits.map(({ matched_fields, record_key, snippet, stream }) => ({ matched_fields, record_key, snippet, stream }) as Hit);
}

/** What the owner's search must find, from one statement for each list and field. */
function expectedHits(q: string, lists: readonly string[], named?: readonly string[]): Hit[] {
  const hits = new Map<string, Hit & { score: number }>();
  for (const stream of lists) {
    for (const field of FIELDS) {
      const rows = getDb()
        .prepare(
          `SELECT l.record_key AS key, snippet(lexical_search_index, 5, '<mark>', '</mark>', '…', 48) AS text, bm25(lexical_search_index) AS score
           FROM lexical_search_index l
           JOIN records r ON r.connector_instance_id = l.connector_instance_id AND r.stream = l.stream AND r.record_key = l.record_key
           WHERE l.stream = ? AND l.field = ? AND l.text MATCH ? AND r.deleted = 0
             AND (? IS NULL OR l.record_key IN (SELECT value FROM json_each(?)))
           ORDER BY score, l.rowid LIMIT ${WINDOW}`
        )
        .all<{ key: string; score: number; text: string }>(stream, field, q, named ? 1 : null, JSON.stringify(named ?? []));
      for (const { key, score, text } of rows) {
        const hit = hits.get(`${stream}:${key}`);
        if (!hit) {
          hits.set(`${stream}:${key}`, { matched_fields: [field], record_key: key, score, snippet: { field, text }, stream });
          continue;
        }
        hit.matched_fields.push(field);
        if (score < hit.score) {
          Object.assign(hit, { score, snippet: { field, text } });
        }
      }
    }
  }
  return [...hits.values()].sort((a, b) => a.score - b.score).map(({ matched_fields, record_key, snippet, stream }) => ({ matched_fields, record_key, stream, ...(snippet && { snippet }) }));
}

/** Which records were found, and where, without the order. */
const places = (hits: readonly Hit[]): string[] =>
  hits.map(({ matched_fields, record_key, stream }) => JSON.stringify([stream, record_key, matched_fields.toSorted()])).toSorted();

test("a search in some lists finds what one statement for each list and field finds, and an app learns nothing of the others", { timeout: 120_000 }, async () => {
  initDb(":memory:");
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    await declare(CONNECTOR, FIELDS);
    let seed = 7;
    const random = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * below);
    };
    const words = ["harbour", "river", "the", "lamp", "stone"];
    // Few words and short texts, so that many entries have the same rank.
    const text = () => Array.from({ length: 1 + random(4) }, () => words[random(words.length)]).join(" ");
    const keys = Array.from({ length: 900 }, (_, index) => `r${index}`);
    getDb().transaction(() => {
      for (const key of keys) {
        // A list outside the search matches too, often better.
        put(getDb(), LISTS[random(3)] as string, key, { body: text(), title: text() });
      }
    })();
    getDb().prepare("UPDATE records SET deleted = 1 WHERE CAST(substr(record_key, 2) AS INTEGER) % 17 = 0").run();
    const granted = LISTS.slice(0, 2);
    const named = keys.filter((_, index) => index % 5 === 0);
    for (let round = 0; round < 12; round += 1) {
      const q = [words[random(words.length)], ...(round % 3 === 0 ? [words[random(words.length)]] : [])].join(" ");
      for (const [lists, records] of [[granted, undefined], [granted, named], [granted.slice(1), undefined]] as const) {
        // biome-ignore lint/performance/noAwaitInLoops: one database.
        const found = await searchAs("owner", q, lists, records);
        const expected = expectedHits(q, lists, records);
        assert.ok(found.length > 0, q);
        assert.deepEqual(found, expected, `${q} in ${lists}${records ? ", named records" : ""}`);
        assert.deepEqual(places(await searchAs("app", q, lists, records)), places(expected), `an app: ${q} in ${lists}`);
      }
    }
    assert.ok((await searchAs("owner", "the", granted)).length > 80, "more than two pages");

    // How rare a word is in the whole index would tell an app about lists that it may not read. The words below are rare
    // in the lists of the app and common in the private one, so a rank that counts all lists would change the order.
    const before = await searchAs("app", "harbour OR lamp", granted);
    const both = await searchAs("app", "harbour lamp", granted);
    getDb().transaction(() => {
      for (let index = 0; index < 3000; index += 1) {
        put(getDb(), "private", `later-${index}`, { title: index % 10 === 0 ? "harbour lamp" : "harbour river stone the the the the" });
      }
    })();
    assert.deepEqual(await searchAs("app", "harbour OR lamp", granted), before);
    assert.deepEqual(await searchAs("app", "harbour lamp", granted), both);
  } finally {
    configureSemanticBackend(null);
    closeDb();
  }
});

test("a row number that another process gives to an entry of another list during a search does not show that entry", { timeout: 120_000 }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "words-second-process-"));
  const file = join(folder, "words.sqlite");
  initDb(file);
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  const other = new Database(file);
  try {
    await declare(CONNECTOR, FIELDS);
    put(getDb(), "granted_two", "stays", { title: "harbour open" });
    put(getDb(), "granted_one", "goes", { title: "harbour public" });
    const statement = Object.getPrototypeOf(getDb().prepare("SELECT 1")) as { iterate: (...args: unknown[]) => unknown };
    const original = statement.iterate;
    let matches = 0;
    t.mock.method(statement, "iterate", function between(this: { source: string }, ...args: unknown[]) {
      matches += /\bMATCH\b/.test(this.source) ? 1 : 0;
      if (matches === 2 && /\bMATCH\b/.test(this.source)) {
        const last = () => other.prepare("SELECT max(rowid) FROM lexical_search_index").pluck().get();
        const before = last();
        other.prepare("DELETE FROM lexical_search_index WHERE record_key = 'goes'").run();
        put(other, "private", "secret", { title: "harbour secret" });
        assert.equal(last(), before, "the private entry has the row number of the deleted one");
      }
      return original.apply(this, args);
    });
    const found = await searchAs("owner", "harbour", LISTS.slice(0, 2));
    assert.equal(matches, 2);
    assert.ok(found.some((hit) => hit.record_key === "stays"));
    assert.ok(!JSON.stringify(found).includes("secret"), "no text of a list outside the search");
  } finally {
    other.close();
    configureSemanticBackend(null);
    closeDb();
    rmSync(folder, { force: true, recursive: true });
  }
});

test("each person's search returns only their own rows, also when it is handed another person's connections and row numbers", { timeout: 120_000 }, async (t) => {
  initDb(":memory:");
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  const people = [OWNER_AUTH_DEFAULT_SUBJECT_ID, "person-two"];
  try {
    const connections = new Map<string, string[]>(people.map((person) => [person, []]));
    for (const [index, person] of people.entries()) {
      getDb()
        .prepare("INSERT OR IGNORE INTO people(person_id, subject_id, name, created_at) VALUES (?, ?, ?, 0)")
        .run(`id-${index}`, person, `Person ${index}`);
    }
    for (const source of sources) {
      await declare(source, FIELDS);
      for (const person of people) {
        const { connectorInstanceId } = await createRequestConnectorInstanceStore().ensureDefaultAccountConnection({
          connectorId: source,
          now: "2026-12-24T00:00:00.000Z",
          ownerSubjectId: person,
        });
        connections.get(person)?.push(connectorInstanceId);
        putRecord(getDb(), { connector: source, instance: connectorInstanceId, key: `${person}-${source}`, list: STREAM }, { title: `harbour of ${person}` });
      }
    }
    const everyone = [...connections.values()].flat();
    assert.equal(new Set(everyone).size, sources.length * people.length);
    const everyWindow = everyone.flatMap((instance) => FIELDS.map((field) => ({ field, instance, stream: STREAM })));
    const everyHit = people.flatMap((person) =>
      sources.map((source, index) => ({
        field: "title",
        instance: connections.get(person)?.[index] as string,
        key: `${person}-${source}`,
        stream: STREAM,
      }))
    );

    // Hands the three statements (ranks, dates, excerpts) everything there is, and looks at the rows that they return.
    const statement = Object.getPrototypeOf(getDb().prepare("SELECT 1")) as {
      iterate: (...args: unknown[]) => Iterable<{ instance_id?: string; number: number }>;
    };
    const original = statement.iterate;
    const returned: string[][] = [];
    t.mock.method(statement, "iterate", function widened(this: { source: string }, ...args: unknown[]) {
      if (!/\bMATCH\b|\) asked\b/.test(this.source)) {
        return original.apply(this, args);
      }
      const handed = returned.length === 0 ? everyWindow : everyHit;
      const [, ...rest] = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
      const widest = [...original.apply(this, [JSON.stringify(handed), ...rest])];
      returned.push(widest.map((row) => row.instance_id ?? (handed[row.number]?.instance as string)));
      return original.apply(this, args);
    });
    for (const person of people) {
      returned.length = 0;
      const found = await search("harbour", { subject: person });
      const own = (connections.get(person) ?? []).toSorted();
      assert.deepEqual(returned.map((ids) => ids.toSorted()), [own, own, own], `all three statements, for ${person}`);
      assert.deepEqual(found.data.map((hit) => hit.record_key).toSorted(), sources.map((source) => `${person}-${source}`).toSorted());
    }
  } finally {
    configureSemanticBackend(null);
    closeDb();
  }
});

test("a search reads the texts and records of the page it shows, and of no other match", { timeout: 120_000 }, async (t) => {
  initDb(":memory:");
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    await declare(CONNECTOR, FIELDS);
    getDb().transaction(() => {
      for (let index = 0; index < 150; index += 1) {
        put(getDb(), "granted_one", `r${index}`, { title: `harbour ${"filler ".repeat(index + 1)}` });
      }
    })();
    const statement = Object.getPrototypeOf(getDb().prepare("SELECT 1")) as { iterate: (...args: unknown[]) => Iterable<object> };
    const original = statement.iterate;
    const read = new Map<string, number>();
    const plans: string[] = [];
    t.mock.method(statement, "iterate", function counted(this: { source: string }, ...args: unknown[]) {
      const rows = [...original.apply(this, args)];
      for (const column of ["record_json", "excerpt", "snippet_text"]) {
        read.set(column, (read.get(column) ?? 0) + rows.filter((row) => column in row).length);
      }
      if (/bm25/.test(this.source)) {
        const binds = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
        plans.push(...getDb().prepare(`EXPLAIN QUERY PLAN ${this.source}`).all<{ detail: string }>(...binds).map(({ detail }) => detail));
      }
      return rows;
    });
    const hits = await searchAs("owner", "harbour", LISTS.slice(0, 1));
    assert.equal(hits.length, 150, "all pages");
    assert.deepEqual(Object.fromEntries(read), { excerpt: 150, record_json: 150, snippet_text: 0 }, "each shown hit once");
    const places = plans.filter((step) => /\bplace\b/.test(step));
    assert.equal(places.length, 2);
    for (const step of places) {
      assert.match(step, /USING COVERING INDEX idx_lexical_search_places \(id=\?\)$/, "one lookup for each match, not in the text table");
    }

    // Without the index the search is slow, and finds the same.
    t.mock.restoreAll();
    getDb().exec("DROP INDEX idx_lexical_search_places");
    assert.deepEqual(await searchAs("owner", "harbour", LISTS.slice(0, 1)), hits);
    assert.equal((await searchAs("app", "harbour", LISTS.slice(0, 1))).length, hits.length);
  } finally {
    configureSemanticBackend(null);
    closeDb();
  }
});

test("a later page shows the records as they are then: a deleted one is gone, a changed one has no old excerpt", { timeout: 120_000 }, async () => {
  initDb(":memory:");
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    await declare(CONNECTOR, FIELDS);
    for (let index = 0; index < 60; index += 1) {
      put(getDb(), "granted_one", `r${index}`, { title: `harbour ${"filler ".repeat(index + 1)}` });
    }
    let page = 0;
    const hits = await searchAs("owner", "harbour", LISTS.slice(0, 1), undefined, () => {
      page += 1;
      if (page === 1) {
        getDb().prepare("DELETE FROM lexical_search_index WHERE record_key IN ('r50', 'r55')").run();
        getDb().prepare("UPDATE records SET deleted = 1 WHERE record_key = 'r50'").run();
        getDb()
          .prepare(
            `INSERT INTO lexical_search_index(connector_id, connector_instance_id, stream, record_key, field, text)
             VALUES (?, ?, 'granted_one', 'r55', 'title', 'something else')`
          )
          .run(CONNECTOR, instanceOf(CONNECTOR));
      }
    });
    assert.equal(page, 2);
    assert.equal(hits.length, 59);
    assert.ok(!hits.some((hit) => hit.record_key === "r50"));
    assert.equal(hits.find((hit) => hit.record_key === "r55")?.snippet, undefined);
    assert.ok(hits.find((hit) => hit.record_key === "r55"), "a result of the search stays one");
    assert.match(hits.find((hit) => hit.record_key === "r56")?.snippet?.text ?? "", /<mark>harbour<\/mark>/);
  } finally {
    configureSemanticBackend(null);
    closeDb();
  }
});
