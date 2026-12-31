// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { once } from "node:events";
import { type ClientRequest, type IncomingMessage, request, type ServerResponse } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, type Pool, type QueryResult } from "pg";
import { getPostgresPool } from "../server/postgres-storage.ts";
import { CONSOLE_OWNER_CLIENT_ID } from "../server/reference-local-defaults.ts";
import { CLIENT_A, CLIENT_TOKEN, makeFixture, OWNER_A, OWNER_TOKEN } from "./helpers/pairwise-rs-read-fixture.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const PASSWORD = "app-read-pool-fixture";
const SHARE = 4;
const STREAM = "/v1/streams/top_artists";
const SELECTOR = `instance_id=${CLIENT_A}`;

async function until(condition: () => boolean): Promise<void> {
  const end = performance.now() + 4_000;
  while (!condition()) {
    assert.ok(performance.now() < end, "request did not reach the expected database state");
    // biome-ignore lint/performance/noAwaitInLoops: Sample driver state that changes independently of the test.
    await delay(10);
  }
}

function signIn(asUrl: string): Promise<void> {
  const body = JSON.stringify({ password: PASSWORD });
  return new Promise((resolve, reject) => {
    // Same JSON login as the desktop. It sends no browser User-Agent.
    const outgoing = request(`${asUrl}/owner/login`, {
      method: "POST", signal: AbortSignal.timeout(4_000),
      headers: { Accept: "application/json", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (response) => {
      response.resume();
      if (response.headers["set-cookie"]?.some((cookie) => cookie.startsWith("pdpp_owner_session="))) resolve();
      else reject(new Error(`sign-in returned ${response.statusCode} without a session`));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

function readKind(sql: string): "list" | "aggregate" | "search" | undefined {
  if (sql.includes("ts_rank_cd(") && sql.includes("lexical_search_index")) return "search";
  if (sql.includes("SELECT record_key, record_json::text AS record_json") && sql.includes("ORDER BY record_key ASC")) return "aggregate";
  if (sql.includes("SELECT record_key, record_json, emitted_at") && sql.includes("ORDER BY")) return "list";
  return undefined;
}

test("slow app lists, counts and search leave sign-in and console reads available", {
  skip: !configuredPostgresTestUrl, timeout: 60_000,
}, async (t) => {
  const fixture = await makeFixture(t, {
    ownerAuthPassword: PASSWORD, groupedCounts: true, searchableNames: true, lexicalCrossStreamEnabled: true,
  });
  const consoleToken = fixture.introspection.get(OWNER_TOKEN);
  assert.ok(consoleToken);
  consoleToken.client_id = CONSOLE_OWNER_CLIENT_ID;
  const interactive = getPostgresPool();
  const settings = await interactive.query<{ max_parallel_workers_per_gather: string }>("SHOW max_parallel_workers_per_gather");
  const ownerWorkers = settings.rows[0]?.max_parallel_workers_per_gather;
  assert.ok(ownerWorkers && ownerWorkers !== "0");
  const quotas = { list: 1, aggregate: 2, search: 1 };
  const held: { kind: keyof typeof quotas; pool: Pool; workers: string | undefined }[] = [];
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const original = Client.prototype.query;
  let abandonedQueries = 0;
  (Client.prototype as { query: unknown }).query = function (this: Client, ...args: unknown[]) {
    const [sql, values] = args;
    if (typeof sql !== "string") return Reflect.apply(original, this, args);
    const kind = readKind(sql);
    if (kind === "list" && Array.isArray(values) && values.includes("parents")) abandonedQueries += 1;
    if (!kind || quotas[kind] === 0) return Reflect.apply(original, this, args);
    quotas[kind] -= 1;
    const pool = getPostgresPool();
    const check = Reflect.apply(original, this, ["SHOW max_parallel_workers_per_gather"]) as
      Promise<QueryResult<{ max_parallel_workers_per_gather: string }>>;
    return check.then(async (setting) => {
      held.push({ kind, pool, workers: setting.rows[0]?.max_parallel_workers_per_gather });
      await wait;
      return Reflect.apply(original, this, args);
    });
  };

  const auth = { Authorization: `Bearer ${CLIENT_TOKEN}` };
  const slowPaths = [
    `${STREAM}/records?${SELECTOR}`,
    `${STREAM}/aggregate?metric=count&group_by=rank&${SELECTOR}`,
    `${STREAM}/aggregate?metric=count&${SELECTOR}`,
    `/v1/search?q=application&${SELECTOR}`,
  ];
  const slow = slowPaths.map((path) => fixture.client(path));
  let outgoing: ClientRequest | undefined;
  let abandonedResponse: ServerResponse | undefined;
  const observe = (incoming: IncomingMessage, response: ServerResponse) => {
    if (incoming.headers["x-pool-test-abandon"] === "yes") abandonedResponse = response;
  };
  try {
    await until(() => held.length === SHARE);
    const appPool = held[0]?.pool;
    assert.ok(appPool);
    assert.notEqual(appPool, interactive, "app reads must leave the interactive pool free");
    assert.equal(appPool.options.max, SHARE);
    assert.equal(appPool.totalCount - appPool.idleCount, SHARE);
    assert.ok(held.every(({ pool, workers }) => pool === appPool && workers === "0"));

    await signIn(fixture.asUrl);
    const consolePage = await fetch(`${fixture.rsUrl}${STREAM}/records?instance_id=${OWNER_A}`, {
      headers: { Authorization: `Bearer ${OWNER_TOKEN}` }, signal: AbortSignal.timeout(4_000),
    });
    assert.equal(consolePage.status, 200, await consolePage.text());
    const busy = await fetch(`${fixture.rsUrl}${slowPaths[0]}`, { headers: auth, signal: AbortSignal.timeout(36_000) });
    assert.equal(busy.status, 503, await busy.clone().text());
    assert.equal(busy.headers.get("Retry-After"), "5");
    assert.equal((await busy.json() as { error: { code: string } }).error.code, "app_read_busy");

    const abandonedPath = `/v1/streams/parents/records?${SELECTOR}`;
    const queuedBefore = appPool.waitingCount;
    fixture.rsServer.prependListener("request", observe);
    outgoing = request(`${fixture.rsUrl}${abandonedPath}`, {
      agent: false, headers: { ...auth, "x-pool-test-abandon": "yes" },
    });
    // biome-ignore lint/suspicious/noEmptyBlockStatements: Destroying the socket is the point of this request.
    outgoing.on("error", () => {});
    outgoing.end();
    await until(() => abandonedResponse !== undefined && appPool.waitingCount > queuedBefore);
    assert.ok(abandonedResponse);
    const serverSawClose = once(abandonedResponse, "close", { signal: AbortSignal.timeout(4_000) });
    outgoing.destroy();
    await serverSawClose;
    release();
    for (const reply of await Promise.all(slow)) assert.equal(reply.status, 200, reply.text);
    await until(() => appPool.waitingCount === 0 && appPool.totalCount === appPool.idleCount);
    assert.equal(abandonedQueries, 0);
    await until(() => interactive.totalCount === interactive.idleCount);
    const restored = await interactive.query<{ max_parallel_workers_per_gather: string }>("SHOW max_parallel_workers_per_gather");
    assert.equal(restored.rows[0]?.max_parallel_workers_per_gather, ownerWorkers);
  } finally {
    outgoing?.destroy();
    fixture.rsServer.off("request", observe);
    release();
    await Promise.allSettled(slow);
    Client.prototype.query = original;
  }
});
