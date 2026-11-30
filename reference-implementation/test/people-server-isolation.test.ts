// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { redDrift } from "./helpers/people/server-isolation.ts";
import {
  assertResourceServerTripwire,
  type IsolationRow,
  RS_REASON,
  routeFamily,
  runIsolationRow,
} from "./helpers/people/server-isolation-cases.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";

const manifest = JSON.parse(
  readFileSync(new URL("./fixtures/people/access-manifest.json", import.meta.url), "utf8")
) as {
  entries: Record<string, unknown>;
};
const serverKeys = Object.keys(manifest.entries)
  .filter((key) => key.startsWith("AS ") || key.startsWith("RS "))
  .sort();
const expectedRed = JSON.parse(
  readFileSync(new URL("./fixtures/people/server-expected-red.json", import.meta.url), "utf8")
) as {
  both: { key: string; kind: "content" | "existence" }[];
  postgres: { key: string; kind: "content" | "existence" }[];
  sqlite: { key: string; kind: "content" | "existence" }[];
};
const postgresUrl = dedicatedPostgresTestUrl(process.env.PDPP_TEST_POSTGRES_URL);
const expectedRows = [...expectedRed.both, ...expectedRed[postgresUrl ? "postgres" : "sqlite"]];
const expected = expectedRows.map(({ key }) => key);

async function freshWorld(body: (world: PeopleWorld) => Promise<void>): Promise<void> {
  async function run() {
    const world = await startPeopleWorld();
    try {
      await body(world);
    } finally {
      await world.close();
    }
  }
  if (!postgresUrl) {
    return run();
  }
  await withTemporaryPostgresDatabase(
    { connectionString: postgresUrl, databaseName: `pdpp_test_isolation_${randomBytes(4).toString("hex")}_1` },
    async (url) => {
      process.env.PDPP_TEST_POSTGRES_URL = url;
      try {
        await run();
      } finally {
        process.env.PDPP_TEST_POSTGRES_URL = postgresUrl;
      }
    }
  );
}

test("person session cannot reach the resource server (lane 1 tripwire)", async () => {
  await freshWorld(async (world) => {
    const person = actAs(world, personActor(world, "A"));
    assertResourceServerTripwire(await person.rs(`/v1/streams?connector_instance_id=${world.people.B.connectionId}`));
  });
});

test("every server manifest entry has a person-isolation outcome and red can only shrink", async (t) => {
  assert.deepEqual(Object.keys(expectedRed).sort(), ["both", "postgres", "sqlite"]);
  assert.ok(expectedRows.every(({ kind }) => kind === "content" || kind === "existence"));
  assert.equal(new Set(expected).size, expected.length, "no duplicate expected-red lines");
  const rows: IsolationRow[] = [];
  for (const key of serverKeys) {
    // biome-ignore lint/performance/noAwaitInLoops: The backend and storage modules are process-wide; independent worlds must run sequentially.
    await t.test(key, async () => {
      if (key.startsWith("RS ")) {
        rows.push({ family: routeFamily(key), key, reason: RS_REASON, result: "not-reachable" });
      } else {
        await freshWorld(async (world) => {
          rows.push(await runIsolationRow(world, key));
        });
      }
    });
  }
  const counts: Record<string, { green: number; red: number; unproven: number; "not-reachable": number }> = {};
  for (const row of rows) {
    const count = counts[row.family] ?? { green: 0, "not-reachable": 0, red: 0, unproven: 0 };
    count[row.result] += 1;
    counts[row.family] = count;
  }
  const report = {
    backend: postgresUrl ? "postgres" : "sqlite",
    console: Object.keys(manifest.entries).filter((key) => key.startsWith("console ")).length,
    counts,
    jobs: Object.keys(manifest.entries).filter((key) => key.startsWith("job ")).length,
    rows,
  };
  console.log("PEOPLE_SERVER_ISOLATION", JSON.stringify(report));
  if (process.env.PEOPLE_ISOLATION_REPORT) {
    writeFileSync(process.env.PEOPLE_ISOLATION_REPORT, `${JSON.stringify(report, null, 2)}\n`);
  }
  assert.deepEqual(
    rows.map((row) => row.key).sort(),
    serverKeys,
    "server routes without a row fail; fixture failures never become not-reachable"
  );
  assert.deepEqual(
    redDrift(
      expected,
      rows.filter((row) => row.result === "red").map((row) => row.key)
    ),
    { newRed: [], noLongerRed: [] },
    "new red rows are regressions; delete expected-red lines when their routes become green"
  );
  for (const expectedRow of expectedRows) {
    const observed = rows.find((row) => row.key === expectedRow.key);
    assert.equal(observed?.result, "red", `${expectedRow.key}: expected-red row must remain proven RED`);
    assert.equal(observed?.leak, expectedRow.kind, `${expectedRow.key}: observed RED kind changed`);
  }
});
