// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Prototype, not used by the server: one word-search row per record instead of one per searched field.
 *
 *   PDPP_TEST_POSTGRES_URL=<a scratch database that measure-record-disk-cost.ts has filled> \
 *     node --import tsx scripts/prototype-word-rows.ts [--batch 5000]
 *
 * It fills side tables from `lexical_search_index`, prints their size, times single-batch writes in the old and
 * the new shape, and asks the same questions of both. Scratch databases only.
 *
 * How it keeps the answers: each word carries the number of its field ("2/hello"), so a word of one field never
 * answers for another, which matters where an app may read some fields only. Each field keeps its own word positions,
 * so phrases and `ts_rank_cd` see exactly what they saw in a row of its own. A record whose fields together pass
 * PostgreSQL's 1 MB for one document gets one row per field ("part").
 */

import { parseArgs } from "node:util";
import { Client } from "pg";
import { assertTestDatabaseMarker } from "../server/postgres-test-database-guard.ts";
import { postgresWordQuery } from "../server/search-words.ts";
import { configuredPostgresTestUrl } from "../test/helpers/postgres-test-urls.ts";

const { values: args } = parseArgs({ options: { batch: { default: "5000", type: "string" } } });
if (!configuredPostgresTestUrl) throw new Error("Set PDPP_TEST_POSTGRES_URL to the scratch database.");
const FIELDS = ["text", "role", "type", "user_type"];
/** Room for the words of a record in one document; beyond it the record gets one row per field. */
const ONE_ROW_BYTES = 900_000;

await assertTestDatabaseMarker(configuredPostgresTestUrl);
const client = new Client({ connectionString: configuredPostgresTestUrl });
await client.connect();
const run = async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows;

/** The words of a document with the number of their field in front. Words hold letters, digits and "#" only. */
const numbered = (document: string, field: string) =>
  `regexp_replace(${document}::text, '''([^'']*)''', '''' || (array_position($1::text[], ${field}) - 1) || '/\\1''', 'g')`;

const columns = (values: boolean) => `connector_id TEXT NOT NULL, connector_instance_id TEXT NOT NULL, stream TEXT NOT NULL,
  record_key TEXT NOT NULL, part SMALLINT NOT NULL, fields SMALLINT[] NOT NULL, ${values ? "field_values TEXT[] NOT NULL," : ""}
  document TSVECTOR NOT NULL`;
const SHAPES = [
  { table: "proto_words_with_text", values: true },
  { table: "proto_words_only", values: false },
] as const;

/** Rows of the new shape for the old rows that `where` selects. */
const convert = (table: string, values: boolean, where: string) => `
  INSERT INTO ${table}
  SELECT connector_id, connector_instance_id, stream, record_key,
         CASE WHEN whole > ${ONE_ROW_BYTES} THEN place ELSE 0 END AS part,
         array_agg(place ORDER BY place), ${values ? "array_agg(value ORDER BY place)," : ""}
         string_agg(words, ' ' ORDER BY place)::tsvector
    FROM (SELECT l.*, (array_position($1::text[], field) - 1)::smallint AS place, ${numbered("document", "field")} AS words,
                 sum(pg_column_size(document)) OVER (PARTITION BY connector_instance_id, stream, record_key) AS whole
            FROM lexical_search_index l WHERE ${where}) AS old
   GROUP BY connector_id, connector_instance_id, stream, record_key, CASE WHEN whole > ${ONE_ROW_BYTES} THEN place ELSE 0 END`;

await run("CREATE EXTENSION IF NOT EXISTS btree_gin");
const [{ n }] = (await run("SELECT count(DISTINCT (connector_instance_id, record_key))::int AS n FROM lexical_search_index")) as [{ n: number }];
const size = async (table: string) => {
  await run(`VACUUM (ANALYZE) ${table}`);
  const rows = (await run(
    `SELECT '(table)' AS name, pg_table_size($1::regclass)::bigint AS bytes
     UNION ALL SELECT indexrelid::regclass::text, pg_relation_size(indexrelid) FROM pg_index WHERE indrelid = $1::regclass`,
    [table]
  )) as { bytes: string; name: string }[];
  const sum = rows.reduce((total, row) => total + Number(row.bytes), 0);
  console.log(`${table}: ${(sum / n).toFixed(1)} bytes per record  (${rows.map((row) => `${row.name} ${(Number(row.bytes) / n).toFixed(1)}`).join(", ")})`);
};
console.log(`${n} records`);
await size("lexical_search_index");
// Today's shape filled in one go like the side tables, so that the comparison is not one of packed with worn pages.
await run("DROP TABLE IF EXISTS proto_words_today");
await run("CREATE TABLE proto_words_today (LIKE lexical_search_index, PRIMARY KEY (connector_instance_id, stream, record_key, field))");
await run("CREATE INDEX proto_words_today_document ON proto_words_today USING GIN (connector_instance_id, stream, document)");
await run("INSERT INTO proto_words_today SELECT * FROM lexical_search_index ORDER BY connector_instance_id, stream, record_key, field");
await size("proto_words_today");
for (const { table, values } of SHAPES) {
  // biome-ignore lint/performance/noAwaitInLoops: one shape after the other.
  await run(`DROP TABLE IF EXISTS ${table}`);
  await run(`CREATE TABLE ${table} (${columns(values)}, PRIMARY KEY (connector_instance_id, stream, record_key, part))`);
  await run(`CREATE INDEX ${table}_document ON ${table} USING GIN (connector_instance_id, stream, document)`);
  const started = performance.now();
  let after: [string, string] = ["", ""];
  for (;;) {
    // One page of records in key order, in its own transaction: it can stop after any page and go on from the last key.
    const [page] = (await run(
      `SELECT max(ci) AS ci, (array_agg(k ORDER BY ci DESC, k DESC))[1] AS k FROM
         (SELECT DISTINCT connector_instance_id AS ci, record_key AS k FROM lexical_search_index
           WHERE stream = 'messages' AND (connector_instance_id, record_key) > ($1, $2) ORDER BY 1, 2 LIMIT $3) AS keys`,
      [...after, Number(args.batch)]
    )) as [{ ci: string | null; k: string }];
    if (page.ci === null) break;
    await run(
      convert(table, values, "stream = 'messages' AND (connector_instance_id, record_key) > ($2, $3) AND (connector_instance_id, record_key) <= ($4, $5)"),
      [FIELDS, ...after, page.ci, page.k]
    );
    after = [page.ci, page.k];
  }
  console.log(`filled ${table} in ${((performance.now() - started) / 1000).toFixed(1)} s, ${args.batch} records at a time`);
  await size(table);
}

// Writes: the same 50 records per transaction in each shape, into tables that already hold the rest.
const WRITES = 60;
const taken = (await run("SELECT DISTINCT connector_instance_id AS ci, record_key AS k FROM lexical_search_index WHERE field = 'text' LIMIT $1", [WRITES * 50])) as { ci: string; k: string }[];
await run("CREATE TEMP TABLE sent AS SELECT * FROM lexical_search_index WHERE (connector_instance_id, record_key) IN (SELECT * FROM unnest($1::text[], $2::text[]))", [taken.map((row) => row.ci), taken.map((row) => row.k)]);
for (const { table } of SHAPES) {
  await run(`CREATE TEMP TABLE sent_${table} AS SELECT * FROM ${table} WHERE (connector_instance_id, record_key) IN (SELECT * FROM unnest($1::text[], $2::text[]))`, [taken.map((row) => row.ci), taken.map((row) => row.k)]);
}
const targets = [{ from: "sent", to: "lexical_search_index" }, ...SHAPES.map(({ table }) => ({ from: `sent_${table}`, to: table }))];
const spent = new Map<string, number[]>(targets.map(({ to }) => [to, []]));
for (let round = 0; round < 6; round += 1) {
  for (const { from, to } of targets) {
    // Never kept: only the time counts. The first round warms up and is left out.
    await run("BEGIN");
    await run(`DELETE FROM ${to} WHERE (connector_instance_id, stream, record_key) IN (SELECT connector_instance_id, stream, record_key FROM ${from})`);
    const started = performance.now();
    for (let write = 0; write < WRITES; write += 1) {
      const some = taken.slice(write * 50, write * 50 + 50);
      await run(`INSERT INTO ${to} SELECT * FROM ${from} WHERE (connector_instance_id, record_key) IN (SELECT * FROM unnest($1::text[], $2::text[]))`, [some.map((row) => row.ci), some.map((row) => row.k)]);
    }
    if (round > 0) spent.get(to)?.push(performance.now() - started);
    await run("ROLLBACK");
  }
}
for (const [to, times] of spent) console.log(`write ${WRITES * 50} records into ${to}: ${times.map((time) => time.toFixed(0)).join(" ")} ms`);

// Answers: every match of each question, with its score, in both shapes and for several sets of readable fields.
const [{ value: sample }] = (await run("SELECT value FROM lexical_search_index WHERE field = 'text' ORDER BY record_key LIMIT 1")) as [{ value: string }];
const words = sample.split(" ");
const questions = ["assistant", "user external", "tool_use", "message internal", words[0], words[5], `${words[2]} ${words[3]}`, `${words[2]}-${words[3]}`, `${words[1]} assistant`, "nothinglikethis"] as string[];
const readable = [FIELDS, ["text"], ["role", "type"], ["user_type"]];
let asked = 0;
let different = 0;
for (const { table } of SHAPES) {
  for (const question of questions) {
    for (const fields of readable) {
      const query = postgresWordQuery(question);
      if (!query) continue;
      const places = fields.map((field) => FIELDS.indexOf(field));
      const inField = (text: string, place: number) => text.replaceAll(/'([^']*)'/g, `'${place}/$1'`);
      const old = await run(
        `SELECT md5(string_agg(connector_instance_id || record_key || field || ts_rank_cd(document, $3::tsquery)::text, ',' ORDER BY connector_instance_id, record_key, field COLLATE "C")) AS sum, count(*)::int AS n
           FROM lexical_search_index WHERE stream = 'messages' AND field = ANY($1::text[]) AND document @@ $2::tsquery`,
        [fields, query.document, query.rank]
      );
      const now = await run(
        `SELECT md5(string_agg(connector_instance_id || record_key || field || ts_rank_cd(document, rank)::text, ',' ORDER BY connector_instance_id, record_key, field COLLATE "C")) AS sum, count(*)::int AS n
           FROM (SELECT * FROM ${table} WHERE stream = 'messages' AND document @@ $1::tsquery) AS found
           JOIN unnest($2::text[], $3::tsquery[], $4::tsquery[]) AS asked(field, match, rank) ON found.document @@ asked.match`,
        [
          places.map((place) => `(${inField(query.document, place)})`).join(" | "),
          fields,
          places.map((place) => inField(query.document, place)),
          places.map((place) => inField(query.rank, place)),
        ]
      );
      asked += 1;
      if (old[0].sum !== now[0].sum || old[0].n !== now[0].n) {
        different += 1;
        console.log(`DIFFERENT ${table} ${JSON.stringify(question)} ${fields}: ${old[0].n} / ${now[0].n}`);
      }
    }
  }
}
console.log(`${asked} questions asked of both shapes, ${different} answered differently`);
await client.end();
process.exit(different === 0 ? 0 : 1);
