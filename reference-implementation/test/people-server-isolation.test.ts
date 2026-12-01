// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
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

test("a leaking fixture remains red when its own control fails", async () => {
  await freshWorld(async (world) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.searchParams.get("connector_instance_id") === world.people.B.connectionId) {
        res.end(world.people.B.recordKey);
      } else {
        res.statusCode = 404;
        res.end("missing");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const row = await runIsolationRow({ ...world, asUrl: `http://127.0.0.1:${address.port}` }, "AS GET /_ref/dataset/size");
      assert.equal(row.result, "red", "B's marker is a leak even when A's control fails");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

const publicRsRoutes: Record<string, string> = {
  "RS GET /": "public landing and discovery",
  "RS GET /.well-known/oauth-protected-resource": "public OAuth discovery",
  "RS GET /.well-known/oauth-protected-resource/mcp": "public OAuth discovery",
  "RS GET /__pdpp/hosted-ui.css": "public landing stylesheet",
  "RS POST /_ref/source-webhooks/:sourceId": "webhooks authenticate with a signature, not a bearer",
};

test("person session cannot reach protected resource server routes (lane 1 tripwire)", async (t) => {
  assert.ok(Object.keys(publicRsRoutes).every((key) => serverKeys.includes(key)), "public route allowlist must match the manifest");
  await freshWorld(async (world) => {
    const person = actAs(world, personActor(world, "A"));
    const b = world.people.B;
    const ids: Record<string, string> = {
      connectionId: b.connectionId, connectorInstanceId: b.connectionId, connectorId: b.connectorId,
      subscription_id: b.webhook.subscriptionId, stream: "messages", id: b.recordKey,
    };
    for (const key of serverKeys.filter((entry) => entry.startsWith("RS "))) {
      if (publicRsRoutes[key]) continue;
      await t.test(key, async () => {
        const [, method, template] = key.split(" ") as [string, string, string];
        // Authentication precedes input validation; placeholders select the route when no fixture exists.
        const path = template.replace(/:([A-Za-z_]+)/g, (_, name: string) => encodeURIComponent(ids[name] ?? "people-tripwire"));
        assertResourceServerTripwire(await person.rs(`${path}?connector_instance_id=${b.connectionId}`, { method }));
      });
    }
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
        rows.push({ family: routeFamily(key), key, reason: publicRsRoutes[key] ?? RS_REASON, result: "not-reachable" });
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
  assert.deepEqual(rows.filter((row) => row.result === "unproven").map((row) => row.key), [], "every unproven control needs an explicit reason");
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
