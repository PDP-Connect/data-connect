// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Core list-records conformance for a grant that lists more than one
 * instance handle (Core §7 StreamGrant `instance_ids`; §8 List records).
 *
 * Covers the multi-binding fan-in defects D2-D5 from the 2026-10-17
 * RI-vs-Core review, plus the missing-cursor DESC ordering defect:
 *
 *   - D2: `limit` bounds the combined page (default 25, max 100).
 *   - D3: records follow the `(cursor_field, primary_key)` order the same
 *     backend uses for one connection; missing cursor values sort last in
 *     both directions.
 *   - D4: a truncated page carries `next_cursor`, and following it with only
 *     Core parameters visits every record exactly once on an unchanged dataset.
 *   - D5: `changes_since` works across connections, pages stay anchored to the
 *     horizon chosen on page 1, and the terminal page carries a
 *     `next_changes_since` that keeps each connection's progress separately.
 *
 * Every case runs on SQLite (memory-default) and, when
 * PDPP_TEST_POSTGRES_URL is set, on a temporary PostgreSQL database. The
 * ordering oracle is the backend itself: the same rows stored under one
 * connection and read through the single-binding path.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import * as recordsModule from "../server/records.ts";
import { deleteAllRecords, ingestRecord, queryRecords, queryRecordsAcrossBindings } from "../server/records.ts";
import {
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Json = Record<string, unknown>;
interface ListPage {
  data: Json[];
  has_more: boolean;
  meta?: { warnings?: Json[]; [key: string]: unknown };
  next_changes_since?: string;
  next_cursor?: string | null;
  object: string;
}
interface Binding {
  connectorId: string;
  connectorInstanceId: string;
  displayName: string;
}
interface Backend {
  name: "postgres" | "sqlite";
  pruneChangesThrough(instanceId: string, stream: string, version: number): Promise<void>;
  seedInstance(connectorId: string, instanceId: string, displayName: string): Promise<void>;
}

const EVENTS = "events";
const NOTES = "notes";
const COUNTERS = "counters";
const READINGS = "readings";
const ITEMS = "items";
const PAIRS = "pairs";

function manifestFor(connectorId: string) {
  return {
    capabilities: { human_interaction: [] },
    connector_id: connectorId,
    display_name: "Fan-in Core conformance",
    manifest_uri: `https://sources.example/${connectorId}`,
    protocol_version: "0.1.0",
    streams: [
      {
        consent_time_field: "occurred_at",
        cursor_field: "occurred_at",
        name: EVENTS,
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            occurred_at: { format: "date-time", type: "string" },
            secret: { type: "string" },
            title: { type: "string" },
          },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
      {
        cursor_field: "updated_at",
        name: NOTES,
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            updated_at: { format: "date-time", type: ["string", "null"] },
          },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
      {
        cursor_field: "c",
        name: ITEMS,
        primary_key: ["n"],
        schema: {
          properties: {
            c: { format: "date-time", type: ["string", "null"] },
            n: { type: "integer" },
            v: { type: "string" },
          },
          required: ["n"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
      {
        cursor_field: "v",
        name: READINGS,
        primary_key: ["id"],
        schema: {
          properties: { id: { type: "string" }, note: { type: "string" }, v: { type: "number" } },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
      {
        cursor_field: "c",
        name: PAIRS,
        primary_key: ["tenant", "n"],
        schema: {
          properties: {
            c: { format: "date-time", type: ["string", "null"] },
            n: { type: "integer" },
            tenant: { type: "string" },
          },
          required: ["tenant", "n"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
      {
        cursor_field: "seq",
        name: COUNTERS,
        primary_key: ["id"],
        schema: {
          properties: { id: { type: "string" }, seq: { type: "integer" } },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  };
}

const STREAM_FIELDS: Record<string, string[]> = {
  [COUNTERS]: ["id", "seq"],
  [EVENTS]: ["id", "occurred_at", "title", "secret"],
  [ITEMS]: ["n", "c", "v"],
  [NOTES]: ["id", "title", "updated_at"],
  [READINGS]: ["id", "v", "note"],
  [PAIRS]: ["tenant", "n", "c"],
};

let caseCounter = 0;

interface Fixture {
  bindings: Binding[];
  connectorId: string;
  grant: (
    stream: string,
    opts?: { fields?: string[]; filterFields?: Record<string, unknown>; instances?: string[]; keyOrder?: boolean }
  ) => Json;
  ingest: (instanceId: string, stream: string, data: Json, opts?: { emittedAt?: string; op?: string }) => Promise<void>;
  instance: (label: string) => string;
  manifest: ReturnType<typeof manifestFor>;
}

// One connector per case keeps cases independent inside one database.
async function fixture(backend: Backend, labels: string[]): Promise<Fixture> {
  caseCounter += 1;
  const connectorId = `fanin-core-${backend.name}-${caseCounter}`;
  const manifest = manifestFor(connectorId);
  await registerConnector(manifest);
  const instance = (label: string) => `cin_${connectorId.replaceAll("-", "_")}_${label}`;
  const bindings: Binding[] = [];
  for (const label of labels) {
    const instanceId = instance(label);
    await backend.seedInstance(connectorId, instanceId, `Account ${label}`);
    bindings.push({ connectorId, connectorInstanceId: instanceId, displayName: `Account ${label}` });
  }
  return {
    bindings,
    connectorId,
    grant: (stream, opts = {}) => ({
      streams: [
        {
          fields: opts.fields ?? STREAM_FIELDS[stream],
          ...(opts.filterFields ? { filter_fields: opts.filterFields } : {}),
          instance_ids: opts.instances ?? bindings.map((b) => b.connectorInstanceId),
          ...(!opts.keyOrder && { sort_field: manifest.streams.find((entry) => entry.name === stream)?.cursor_field }),
          name: stream,
        },
      ],
    }),
    ingest: async (instanceId, stream, data, opts = {}) => {
      await ingestRecord({ connector_id: connectorId, connector_instance_id: instanceId }, {
        data: opts.op === "delete" ? null : data,
        emitted_at: opts.emittedAt ?? "2026-10-01T00:00:00.000Z",
        key: stream === PAIRS ? [data.tenant, data.n] : String(data.id ?? data.n),
        ...(opts.op ? { op: opts.op } : {}),
        stream,
      } as never);
    },
    instance,
    manifest,
  };
}

// The authenticated caller a fan-in token is bound to (the route passes the
// token's subject, client and grant).
function authorityFor(f: Fixture, client = "client-a"): Json {
  return { client_id: client, grant_id: `grant-${f.connectorId}`, subject_id: "owner", token_kind: "client" };
}

function fanIn(
  f: Fixture,
  bindings: Binding[],
  stream: string,
  grant: Json,
  params: Json,
  authority: Json = authorityFor(f)
): Promise<ListPage> {
  return queryRecordsAcrossBindings(bindings as never, stream, grant as never, params as never, f.manifest as never, {
    cursorAuthority: authority,
  } as never) as unknown as Promise<ListPage>;
}

// A public fan-in token is an opaque server-held handle: nothing in it decodes
// to record values, connection ids or positions.
function assertOpaqueToken(token: unknown, forbidden: string[], label: string): void {
  assert.equal(typeof token, "string", `${label}: token present`);
  assert.match(String(token), /^pdc_[A-Za-z0-9_-]+$/, `${label}: opaque handle`);
  const decoded = Buffer.from(String(token).slice(4), "base64url").toString("latin1");
  for (const value of forbidden) {
    assert.ok(!decoded.includes(value), `${label}: token must not disclose ${value}`);
    assert.ok(!String(token).includes(value), `${label}: token must not disclose ${value}`);
  }
}

function single(f: Fixture, instanceId: string, stream: string, params: Json): Promise<ListPage> {
  return queryRecords(
    { connector_id: f.connectorId, connector_instance_id: instanceId },
    stream,
    f.grant(stream, { instances: [instanceId] }) as never,
    params as never,
    f.manifest as never
  ) as unknown as Promise<ListPage>;
}

async function traverse(
  read: (params: Json) => Promise<ListPage>,
  params: Json,
  { maxPages = 50, between }: { maxPages?: number; between?: (pageIndex: number) => Promise<void> } = {}
): Promise<ListPage[]> {
  const pages: ListPage[] = [];
  let next: Json = params;
  for (let i = 0; i < maxPages; i += 1) {
    const page = await read(next);
    pages.push(page);
    if (!page.has_more) {
      assert.equal(page.next_cursor ?? undefined, undefined, "a final page must not carry next_cursor");
      return pages;
    }
    assert.equal(typeof page.next_cursor, "string", "has_more=true must carry next_cursor (Core §4, §8)");
    if (between) {
      await between(i);
    }
    next = { ...next, cursor: page.next_cursor };
    delete next.changes_since;
  }
  assert.fail(`pagination did not terminate within ${maxPages} pages`);
}

// `connection_id` + record id is the record identity under fan-in.
function identities(pages: ListPage[]): string[] {
  return pages.flatMap((page) => page.data.map((r) => `${String(r.connection_id)}/${String(r.id)}`));
}

function ids(pages: ListPage[]): string[] {
  return pages.flatMap((page) => page.data.map((r) => String(r.id)));
}

function assertNoDuplicates(values: string[], message: string): void {
  assert.equal(new Set(values).size, values.length, `${message}: ${JSON.stringify(values)}`);
}

function iso(minute: number): string {
  return new Date(Date.UTC(2026, 9, 1, 0, minute)).toISOString();
}

async function expectCode(promise: Promise<unknown>, code: string, message: string): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.equal((err as { code?: string }).code, code, `${message}: ${String((err as Error).message)}`);
    return true;
  });
}

// Store `rows` under a third connection and read them through the
// single-binding path: that is the backend's own (cursor_field, primary_key)
// order, which the fan-in merge must reproduce.
async function singleBindingOracle(
  backend: Backend,
  f: Fixture,
  stream: string,
  rows: Json[],
  order: "asc" | "desc"
): Promise<string[]> {
  const oracleInstance = f.instance(`oracle_${order}`);
  await backend.seedInstance(f.connectorId, oracleInstance, "Oracle");
  for (const row of rows) {
    await f.ingest(oracleInstance, stream, row);
  }
  const pages = await traverse((p) => single(f, oracleInstance, stream, p), { limit: 100, order });
  return ids(pages);
}

type Case = (backend: Backend) => Promise<void>;

const CASES: Array<[string, Case]> = [];
function fanInCase(name: string, run: Case): void {
  CASES.push([name, run]);
}

// ─── D2/D3/D4: records list ─────────────────────────────────────────────────

fanInCase("client without a sort field orders by connection and record key", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const [a, b] = f.bindings.map((binding) => binding.connectorInstanceId) as [string, string];
  for (const [instance, id, minute] of [
    [a, "9", 1], [a, "10", 5], [a, "\u{10000}", 2], [a, "\uE000", 4],
    [b, "z", 0], [b, "aa", 3],
  ] as const) {
    await f.ingest(instance, EVENTS, { id, occurred_at: iso(minute), title: id });
  }
  const grant = f.grant(EVENTS, { keyOrder: true });
  const read = (params: Json) => fanIn(f, f.bindings, EVENTS, grant, params);
  const asc = ["10", "9", "\uE000", "\u{10000}", "aa", "z"];
  assert.deepEqual(ids(await traverse(read, { limit: 2, order: "asc" })), asc);
  assert.deepEqual(ids(await traverse(read, { limit: 2, order: "desc" })), [...asc].reverse());
  assert.deepEqual(ids(await traverse(read, { limit: 2 })), [...asc].reverse());
  const one = (params: Json) =>
    fanIn(f, [f.bindings[0]!], EVENTS, f.grant(EVENTS, { keyOrder: true, instances: [a] }), params);
  assert.deepEqual(ids(await traverse(one, { limit: 2, order: "asc" })), asc.slice(0, 4));
});

fanInCase("D3/D4 interleaved connections page in global order with a selector-free next_cursor", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const [a, b] = f.bindings.map((x) => x.connectorInstanceId) as [string, string];
  const rows: Array<[string, Json]> = [
    [a, { id: "a1", occurred_at: iso(1), title: "a1" }],
    [b, { id: "b2", occurred_at: iso(2), title: "b2" }],
    [a, { id: "a3", occurred_at: iso(3), title: "a3" }],
    [b, { id: "b4", occurred_at: iso(4), title: "b4" }],
    [a, { id: "a5", occurred_at: iso(5), title: "a5" }],
    [b, { id: "b6", occurred_at: iso(6), title: "b6" }],
  ];
  for (const [instanceId, data] of rows) {
    await f.ingest(instanceId, EVENTS, data);
  }
  const grant = f.grant(EVENTS);
  for (const order of ["asc", "desc"] as const) {
    const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, grant, p), { limit: 2, order });
    const expected =
      order === "asc" ? ["a1", "b2", "a3", "b4", "a5", "b6"] : ["b6", "a5", "b4", "a3", "b2", "a1"];
    assert.deepEqual(ids(pages), expected, `${order} fan-in order`);
    assert.deepEqual(
      pages.map((p) => p.data.length),
      [2, 2, 2],
      `${order}: every page holds exactly limit records`
    );
    // Resolver order and completion order must not change the traversal.
    const reversed = await traverse((p) => fanIn(f, [...f.bindings].reverse(), EVENTS, grant, p), {
      limit: 2,
      order,
    });
    assert.deepEqual(ids(reversed), expected, `${order}: binding enumeration order must not matter`);
    assert.deepEqual(
      ids(pages),
      await singleBindingOracle(
        backend,
        f,
        EVENTS,
        rows.map(([, data]) => data),
        order
      ),
      `${order}: fan-in order equals the backend's single-binding order`
    );
  }
});

fanInCase("D2/D4 two exhausted 80-record connections page as 100 then 60 at limit=100", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (const binding of f.bindings) {
    for (let i = 0; i < 80; i += 1) {
      await f.ingest(binding.connectorInstanceId, EVENTS, {
        id: `${binding.connectorInstanceId.slice(-1)}${String(i).padStart(3, "0")}`,
        occurred_at: iso(i),
        title: "t",
      });
    }
  }
  const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p), { limit: 100 });
  assert.deepEqual(
    pages.map((p) => p.data.length),
    [100, 60]
  );
  assert.equal(pages[0]?.has_more, true, "both local pages were exhausted, but 60 records remain globally");
  const all = identities(pages);
  assert.equal(all.length, 160);
  assertNoDuplicates(all, "no record may repeat");
  for (const page of pages) {
    const warnings = (page.meta?.warnings ?? []).map((w) => w.code);
    assert.ok(!warnings.includes("partial_results"), "exhaustive continuation needs no partial_results warning");
  }
});

fanInCase("D2/D4 150+150 records traverse as three 100-record pages with every identity once", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (const binding of f.bindings) {
    for (let i = 0; i < 150; i += 1) {
      // Identical ids and cursor values across connections: identity is (connection, id).
      await f.ingest(binding.connectorInstanceId, EVENTS, { id: `r${String(i).padStart(3, "0")}`, occurred_at: iso(i) });
    }
  }
  const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p), {
    limit: 100,
    order: "asc",
  });
  assert.deepEqual(
    pages.map((p) => p.data.length),
    [100, 100, 100]
  );
  const all = identities(pages);
  assertNoDuplicates(all, "no identity may repeat");
  assert.equal(all.length, 300);
  // Ties on (cursor, pk) are broken by connection, so each pair is adjacent.
  const flat = pages.flatMap((p) => p.data);
  for (let i = 0; i < flat.length; i += 2) {
    assert.equal(flat[i]?.id, flat[i + 1]?.id, `tied records must be adjacent at ${i}`);
    assert.notEqual(flat[i]?.connection_id, flat[i + 1]?.connection_id);
  }
});

fanInCase("D2 default and clamped limits bound the combined page with one limit_clamped warning", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (const binding of f.bindings) {
    for (let i = 0; i < 70; i += 1) {
      await f.ingest(binding.connectorInstanceId, EVENTS, { id: `r${String(i).padStart(3, "0")}`, occurred_at: iso(i) });
    }
  }
  const grant = f.grant(EVENTS);
  const byDefault = await fanIn(f, f.bindings, EVENTS, grant, {});
  assert.equal(byDefault.data.length, 25, "omitted limit defaults to 25 records in total");
  assert.equal(byDefault.has_more, true);

  const clamped = await fanIn(f, f.bindings, EVENTS, grant, { limit: 500 });
  assert.equal(clamped.data.length, 100, "limit=500 is clamped to 100 records in total");
  const clampWarnings = (clamped.meta?.warnings ?? []).filter((w) => w.code === "limit_clamped");
  assert.equal(clampWarnings.length, 1, "exactly one limit_clamped warning");

  const exact = await fanIn(f, f.bindings, EVENTS, grant, { limit: 100 });
  assert.equal(exact.data.length, 100);
  assert.ok(!(exact.meta?.warnings ?? []).some((w) => w.code === "limit_clamped"), "limit=100 is not clamped");
});

const NULLABLE_ROWS: Array<[string, Json]> = [
  ["a", { id: "a_present_old", title: "x", updated_at: "2026-01-01T00:00:00.000Z" }],
  ["a", { id: "a_null", title: "x", updated_at: null }],
  ["a", { id: "a_missing", title: "x" }],
  ["b", { id: "b_present_new", title: "x", updated_at: "2026-03-01T00:00:00.000Z" }],
  ["b", { id: "b_null", title: "x", updated_at: null }],
  ["b", { id: "b_missing", title: "x" }],
  ["b", { id: "b_present_mid", title: "x", updated_at: "2026-02-01T00:00:00.000Z" }],
];

fanInCase("D3 missing cursor values sort after present values in both directions across connections", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (const [label, data] of NULLABLE_ROWS) {
    await f.ingest(f.instance(label), NOTES, data);
  }
  const grant = f.grant(NOTES);
  const expected = {
    asc: ["a_present_old", "b_present_mid", "b_present_new", "a_missing", "a_null", "b_missing", "b_null"],
    desc: ["b_present_new", "b_present_mid", "a_present_old", "b_null", "b_missing", "a_null", "a_missing"],
  };
  for (const order of ["asc", "desc"] as const) {
    for (const limit of [1, 2, 3]) {
      const pages = await traverse((p) => fanIn(f, f.bindings, NOTES, grant, p), { limit, order });
      assert.deepEqual(ids(pages), expected[order], `${order} limit=${limit}`);
      assert.ok(
        pages.every((p) => p.data.length <= limit),
        `${order} limit=${limit}: no page exceeds limit`
      );
    }
  }
});

fanInCase("extra: a single connection orders missing cursor values last in DESC", async (backend) => {
  const f = await fixture(backend, ["a"]);
  const [a] = f.bindings.map((x) => x.connectorInstanceId) as [string];
  for (const [, data] of NULLABLE_ROWS) {
    await f.ingest(a, NOTES, data);
  }
  for (const limit of [1, 2, 3, 10]) {
    const desc = await traverse((p) => single(f, a, NOTES, p), { limit, order: "desc" });
    assert.deepEqual(
      ids(desc),
      ["b_present_new", "b_present_mid", "a_present_old", "b_null", "b_missing", "a_null", "a_missing"],
      `desc limit=${limit}: present values first, then the missing bucket in descending key order`
    );
    const asc = await traverse((p) => single(f, a, NOTES, p), { limit, order: "asc" });
    assert.deepEqual(
      ids(asc),
      ["a_present_old", "b_present_mid", "b_present_new", "a_missing", "a_null", "b_missing", "b_null"],
      `asc limit=${limit}: present values first, then the missing bucket in ascending key order`
    );
  }
});

fanInCase("D3 numeric cursor fan-in reproduces the backend's single-binding order", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const rows: Array<[string, Json]> = [
    ["a", { id: "a9", seq: 9 }],
    ["b", { id: "b10", seq: 10 }],
    ["a", { id: "a100", seq: 100 }],
    ["b", { id: "b2", seq: 2 }],
    ["a", { id: "a20", seq: 20 }],
  ];
  for (const [label, data] of rows) {
    await f.ingest(f.instance(label), COUNTERS, data);
  }
  for (const order of ["asc", "desc"] as const) {
    const pages = await traverse((p) => fanIn(f, f.bindings, COUNTERS, f.grant(COUNTERS), p), { limit: 2, order });
    assert.deepEqual(
      ids(pages),
      await singleBindingOracle(
        backend,
        f,
        COUNTERS,
        rows.map(([, d]) => d),
        order
      ),
      `${order}: fan-in order equals the single-binding order`
    );
  }
});

fanInCase("D4 a connection that contributes nothing to early pages is still fully visited", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  // In ascending order every b record precedes every a record.
  for (let i = 0; i < 5; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, { id: `a${i}`, occurred_at: iso(100 + i) });
    await f.ingest(f.instance("b"), EVENTS, { id: `b${i}`, occurred_at: iso(i) });
  }
  const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p), { limit: 3, order: "asc" });
  assert.deepEqual(ids(pages), ["b0", "b1", "b2", "b3", "b4", "a0", "a1", "a2", "a3", "a4"]);
  assert.deepEqual(
    pages.map((p) => p.data.length),
    [3, 3, 3, 1]
  );
});

fanInCase("D3 ordering holds when the grant and request omit the cursor field", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const rows: Array<[string, Json]> = [
    ["a", { id: "z1", occurred_at: iso(1), secret: "s", title: "1" }],
    ["b", { id: "y2", occurred_at: iso(2), secret: "s", title: "2" }],
    ["a", { id: "x3", occurred_at: iso(3), secret: "s", title: "3" }],
    ["b", { id: "w4", occurred_at: iso(4), secret: "s", title: "4" }],
  ];
  for (const [label, data] of rows) {
    await f.ingest(f.instance(label), EVENTS, data);
  }
  const grant = f.grant(EVENTS, { fields: ["id", "title"] });
  const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, grant, p), { limit: 1, order: "asc" });
  assert.deepEqual(ids(pages), ["z1", "y2", "x3", "w4"]);
  for (const record of pages.flatMap((p) => p.data)) {
    assert.deepEqual(Object.keys(record.data as Json).sort(), ["id", "title"], "no ungranted field in data");
  }
});

fanInCase("D4 cursors are bound to the binding set, order and token space", async (backend) => {
  const f = await fixture(backend, ["a", "b", "c"]);
  for (const binding of f.bindings) {
    for (let i = 0; i < 3; i += 1) {
      await f.ingest(binding.connectorInstanceId, EVENTS, { id: `r${i}`, occurred_at: iso(i) });
    }
  }
  const grant = f.grant(EVENTS);
  const two = f.bindings.slice(0, 2);
  const page = await fanIn(f, two, EVENTS, grant, { limit: 2, order: "asc" });
  const fanInCursor = String(page.next_cursor);
  await expectCode(
    fanIn(f, f.bindings, EVENTS, grant, { cursor: fanInCursor, limit: 2, order: "asc" }),
    "invalid_cursor",
    "a cursor minted for two connections must not resume over three"
  );
  await expectCode(
    fanIn(f, two, EVENTS, grant, { cursor: fanInCursor, limit: 2, order: "desc" }),
    "invalid_cursor",
    "page cursors are direction-bound (Core §8)"
  );
  await expectCode(
    fanIn(f, two, EVENTS, grant, { cursor: "not-a-cursor", limit: 2 }),
    "invalid_cursor",
    "malformed cursor"
  );
  const singlePage = await single(f, f.bindings[0]?.connectorInstanceId ?? "", EVENTS, { limit: 1, order: "asc" });
  await expectCode(
    fanIn(f, two, EVENTS, grant, { cursor: singlePage.next_cursor, limit: 2, order: "asc" }),
    "invalid_cursor",
    "a single-connection cursor must not be replayed against every connection"
  );
  await expectCode(
    single(f, f.bindings[0]?.connectorInstanceId ?? "", EVENTS, { cursor: fanInCursor, limit: 2, order: "asc" }),
    "invalid_cursor",
    "a fan-in cursor must not be read as a single-connection cursor"
  );
  await expectCode(
    fanIn(f, two, EVENTS, grant, { changes_since: "beginning", cursor: fanInCursor }),
    "invalid_cursor",
    "a list page cursor is bound to its query context and must not resume a changes_since session (Core §8)"
  );
});

fanInCase("D4 fresh-identity inserts between pages never duplicate or reorder records", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (let i = 0; i < 4; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, { id: `a${i}`, occurred_at: iso(10 * i + 1) });
    await f.ingest(f.instance("b"), EVENTS, { id: `b${i}`, occurred_at: iso(10 * i + 2) });
  }
  const pages = await traverse(
    (p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p),
    { limit: 3, order: "asc" },
    {
      between: async (pageIndex) => {
        if (pageIndex !== 0) {
          return;
        }
        // After page 1 (a0,b0,a1 at minutes 1,2,11):
        // - behind the cursor in b's own range: not visited, like one connection;
        await f.ingest(f.instance("b"), EVENTS, { id: "b_behind", occurred_at: iso(5) });
        // - ahead of the cursor: visited once, in order.
        await f.ingest(f.instance("a"), EVENTS, { id: "a_ahead", occurred_at: iso(25) });
      },
    }
  );
  const seen = ids(pages);
  assertNoDuplicates(seen, "no record may repeat");
  assert.deepEqual(seen, ["a0", "b0", "a1", "b1", "a2", "b2", "a_ahead", "a3", "b3"]);
});

// ─── D5: changes_since across connections ───────────────────────────────────

function changes(f: Fixture, stream: string, params: Json, grant = f.grant(stream)): Promise<ListPage> {
  return fanIn(f, f.bindings, stream, grant, params);
}

async function syncSession(
  f: Fixture,
  stream: string,
  since: string,
  limit: number,
  between?: (pageIndex: number) => Promise<void>,
  maxPages = 50
): Promise<{ next: string; pages: ListPage[] }> {
  const pages = await traverse(
    (p) => changes(f, stream, p),
    { changes_since: since, limit },
    between ? { between, maxPages } : { maxPages }
  );
  for (const page of pages.slice(0, -1)) {
    assert.equal(page.next_changes_since, undefined, "a non-terminal page must not hand out a sync token");
    assert.ok(page.data.length <= limit, "no page exceeds limit");
  }
  const last = pages.at(-1);
  assert.equal(typeof last?.next_changes_since, "string", "the terminal page MUST carry next_changes_since");
  return { next: String(last?.next_changes_since), pages };
}

fanInCase("D5 changes_since=beginning pages across connections and ends with next_changes_since", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (let i = 0; i < 3; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, { id: `a${i}`, occurred_at: iso(i), title: "v1" });
    await f.ingest(f.instance("b"), EVENTS, { id: `b${i}`, occurred_at: iso(i), title: "v1" });
  }
  const { pages, next } = await syncSession(f, EVENTS, "beginning", 2);
  const seen = identities(pages);
  assertNoDuplicates(seen, "no change may repeat");
  assert.equal(seen.length, 6);
  assert.deepEqual(
    pages.map((p) => p.data.length),
    [2, 2, 2]
  );
  const empty = await changes(f, EVENTS, { changes_since: next, limit: 2 });
  assert.deepEqual(empty.data, [], "nothing changed since the terminal token");
  assert.equal(empty.has_more, false);
  assert.equal(typeof empty.next_changes_since, "string", "an empty terminal page still carries next_changes_since");
});

fanInCase("D5 pages stay anchored to the page-1 horizon; later writes surface next session", async (backend) => {
  const f = await fixture(backend, ["a", "b", "c"]);
  for (let i = 0; i < 2; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, { id: `a${i}`, occurred_at: iso(i), title: "v1" });
    await f.ingest(f.instance("b"), EVENTS, { id: `b${i}`, occurred_at: iso(i), title: "v1" });
  }
  // c is empty when the session starts.
  const { pages, next } = await syncSession(f, EVENTS, "beginning", 1, async (pageIndex) => {
    if (pageIndex !== 0) {
      return;
    }
    await f.ingest(f.instance("a"), EVENTS, { id: "a_late", occurred_at: iso(50), title: "late" });
    await f.ingest(f.instance("b"), EVENTS, { id: "b1", occurred_at: iso(1), title: "v2-after-horizon" });
    await f.ingest(f.instance("c"), EVENTS, { id: "c_late", occurred_at: iso(51), title: "late" });
  });
  const firstSession = pages.flatMap((p) => p.data);
  assert.deepEqual(firstSession.map((r) => r.id).sort(), ["a0", "a1", "b0", "b1"]);
  const b1 = firstSession.find((r) => r.id === "b1");
  assert.equal((b1?.data as Json | undefined)?.title, "v1", "a record updated after the horizon is served at its horizon state");

  const second = await syncSession(f, EVENTS, next, 10);
  const secondSession = second.pages.flatMap((p) => p.data);
  assert.deepEqual(secondSession.map((r) => r.id).sort(), ["a_late", "b1", "c_late"]);
  assert.equal((secondSession.find((r) => r.id === "b1")?.data as Json | undefined)?.title, "v2-after-horizon");
});

fanInCase("D5 a lagging connection keeps its own progress in next_changes_since", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  // a advances its version counter much further than b.
  for (let i = 0; i < 30; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, { id: "a_hot", occurred_at: iso(1), title: `v${i}` });
  }
  await f.ingest(f.instance("b"), EVENTS, { id: "b_cold", occurred_at: iso(1), title: "v0" });
  const first = await syncSession(f, EVENTS, "beginning", 10);
  assert.deepEqual(identities(first.pages).length, 2);

  await f.ingest(f.instance("b"), EVENTS, { id: "b_cold", occurred_at: iso(1), title: "v1" });
  await f.ingest(f.instance("a"), EVENTS, { id: "a_hot", occurred_at: iso(1), title: "v-final" });
  const second = await syncSession(f, EVENTS, first.next, 10);
  const titles = Object.fromEntries(second.pages.flatMap((p) => p.data).map((r) => [r.id, (r.data as Json).title]));
  assert.deepEqual(titles, { a_hot: "v-final", b_cold: "v1" }, "b's next change must not be filtered by a's counter");
});

fanInCase("D5 deletions surface as tombstones from every connection", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  await f.ingest(f.instance("a"), EVENTS, { id: "a_keep", occurred_at: iso(1) });
  await f.ingest(f.instance("b"), EVENTS, { id: "b_gone", occurred_at: iso(2) });
  const first = await syncSession(f, EVENTS, "beginning", 5);
  await f.ingest(f.instance("b"), EVENTS, { id: "b_gone" }, { op: "delete" });
  const second = await syncSession(f, EVENTS, first.next, 5);
  const [tombstone, ...rest] = second.pages.flatMap((p) => p.data);
  assert.deepEqual(rest, []);
  assert.equal(tombstone?.id, "b_gone");
  assert.equal(tombstone?.deleted, true);
  assert.equal(tombstone?.data, undefined, "no data on a tombstone");
  assert.equal(typeof tombstone?.deleted_at, "string");
  assert.equal(typeof tombstone?.emitted_at, "string");
});

fanInCase("D5 change eligibility uses the grant projection on every connection", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const grant = f.grant(EVENTS, { fields: ["id", "title"] });
  await f.ingest(f.instance("a"), EVENTS, { id: "a1", occurred_at: iso(1), secret: "s1", title: "t" });
  await f.ingest(f.instance("b"), EVENTS, { id: "b1", occurred_at: iso(1), secret: "s1", title: "t" });
  const first = await traverse((p) => changes(f, EVENTS, p, grant), { changes_since: "beginning", limit: 5 });
  const token = String(first.at(-1)?.next_changes_since);
  await f.ingest(f.instance("a"), EVENTS, { id: "a1", occurred_at: iso(1), secret: "s2", title: "t" });
  await f.ingest(f.instance("b"), EVENTS, { id: "b1", occurred_at: iso(1), secret: "s1", title: "t2" });
  const second = await traverse((p) => changes(f, EVENTS, p, grant), { changes_since: token, limit: 5 });
  assert.deepEqual(ids(second), ["b1"], "a hidden-only change must not appear");
});

fanInCase("D5 sync tokens are bound to their binding set and token space", async (backend) => {
  const f = await fixture(backend, ["a", "b", "c"]);
  for (const binding of f.bindings) {
    await f.ingest(binding.connectorInstanceId, EVENTS, { id: "r", occurred_at: iso(1) });
  }
  const grant = f.grant(EVENTS);
  const two = f.bindings.slice(0, 2);
  const session = await traverse((p) => fanIn(f, two, EVENTS, grant, p), { changes_since: "beginning", limit: 1 });
  const vector = String(session.at(-1)?.next_changes_since);
  await expectCode(
    fanIn(f, f.bindings, EVENTS, grant, { changes_since: vector }),
    "invalid_cursor",
    "a sync token for two connections must not seed three"
  );
  await expectCode(
    single(f, f.bindings[0]?.connectorInstanceId ?? "", EVENTS, { changes_since: vector }),
    "invalid_cursor",
    "a fan-in sync token must not be read as one connection's token"
  );
  const singleToken = (await single(f, f.bindings[0]?.connectorInstanceId ?? "", EVENTS, { changes_since: "beginning" }))
    .next_changes_since;
  await expectCode(
    fanIn(f, two, EVENTS, grant, { changes_since: singleToken }),
    "invalid_cursor",
    "one connection's sync token must not be copied to every connection"
  );
  await expectCode(
    fanIn(f, two, EVENTS, grant, { changes_since: String(session[0]?.next_cursor) }),
    "invalid_cursor",
    "a page cursor is not a sync token (Core §4 two cursor spaces)"
  );
  await expectCode(
    fanIn(f, two, EVENTS, grant, { cursor: vector }),
    "invalid_cursor",
    "a sync token is not a page cursor (Core §4 two cursor spaces)"
  );
});

fanInCase("D5 expired history on one connection fails the whole session with cursor_expired", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  await f.ingest(f.instance("a"), EVENTS, { id: "a1", occurred_at: iso(1) });
  await f.ingest(f.instance("b"), EVENTS, { id: "b1", occurred_at: iso(1), title: "v0" });
  const { next } = await syncSession(f, EVENTS, "beginning", 5);
  for (let i = 1; i < 4; i += 1) {
    await f.ingest(f.instance("b"), EVENTS, { id: "b1", occurred_at: iso(1), title: `v${i}` });
  }
  await backend.pruneChangesThrough(f.instance("b"), EVENTS, 3);
  await expectCode(
    changes(f, EVENTS, { changes_since: next, limit: 5 }),
    "cursor_expired",
    "a lagging connection whose history is gone must not be skipped"
  );
  // `beginning` needs no history and stays a valid recovery request.
  const recovered = await syncSession(f, EVENTS, "beginning", 5);
  assert.deepEqual(ids(recovered.pages).sort(), ["a1", "b1"]);
});

fanInCase("D5 a session or sync token that spans a stream reset on one connection is cursor_expired", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (const id of ["a1", "a2"]) {
    await f.ingest(f.instance("a"), EVENTS, { id, occurred_at: iso(1) });
  }
  for (const id of ["b1", "b2"]) {
    await f.ingest(f.instance("b"), EVENTS, { id, occurred_at: iso(2) });
  }
  const { next } = await syncSession(f, EVENTS, "beginning", 10);
  const first = await changes(f, EVENTS, { changes_since: "beginning", limit: 1 });
  assert.equal(typeof first.next_cursor, "string");
  // A bulk reset reissues b's versions from 1; writes carry them past the
  // versions the session and the token name.
  await deleteAllRecords({ connector_id: f.connectorId, connector_instance_id: f.instance("b") }, EVENTS);
  for (const id of ["b3", "b4", "b5", "b6"]) {
    await f.ingest(f.instance("b"), EVENTS, { id, occurred_at: iso(3) });
  }
  await expectCode(
    changes(f, EVENTS, { cursor: String(first.next_cursor), limit: 1 }),
    "cursor_expired",
    "a session page must not be replayed against a reset connection"
  );
  await expectCode(
    changes(f, EVENTS, { changes_since: next, limit: 10 }),
    "cursor_expired",
    "a sync token must not be replayed against a reset connection"
  );
});

fanInCase("D5 history pruned past a session's horizon between pages is cursor_expired", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  await f.ingest(f.instance("a"), EVENTS, { id: "a1", occurred_at: iso(1) });
  await f.ingest(f.instance("b"), EVENTS, { id: "b1", occurred_at: iso(2) });
  await f.ingest(f.instance("b"), EVENTS, { id: "b2", occurred_at: iso(3) });
  const first = await changes(f, EVENTS, { changes_since: "beginning", limit: 1 });
  assert.equal(first.has_more, true);
  for (let i = 0; i < 3; i += 1) {
    await f.ingest(f.instance("b"), EVENTS, { id: "b2", occurred_at: iso(3), title: `v${i}` });
  }
  // b's horizon is version 2; its history is now pruned through version 4.
  await backend.pruneChangesThrough(f.instance("b"), EVENTS, 4);
  await expectCode(
    changes(f, EVENTS, { cursor: String(first.next_cursor), limit: 1 }),
    "cursor_expired",
    "a page must not be read from history that no longer reaches the horizon"
  );
});

fanInCase("D5 changes_since with a filter is rejected across connections as on one", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  await f.ingest(f.instance("a"), EVENTS, { id: "a1", occurred_at: iso(1), title: "x" });
  await f.ingest(f.instance("b"), EVENTS, { id: "b1", occurred_at: iso(2), title: "y" });
  await assert.rejects(changes(f, EVENTS, { changes_since: "beginning", filter: { title: "x" } }), {
    code: "invalid_request",
  });
});

fanInCase("D5 a record rewritten after the horizon keeps its sort key for numbers JavaScript prints differently", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const a = f.instance("a");
  // String(v) at ingest is "0.00001", "2000000000000000" and "5". PostgreSQL's
  // float8 text is "1e-05" and "2e+15" for the first two, so a key rebuilt
  // from a record's history row must not use it.
  const values: Record<string, number> = { r1: 0.00001, r2: 2e15, r3: 5 };
  for (const [id, v] of Object.entries(values)) {
    await f.ingest(a, READINGS, { id, note: "v1", v });
  }
  const grant = f.grant(READINGS);
  for (const order of ["asc", "desc"] as const) {
    const pages = await traverse((p) => fanIn(f, f.bindings, READINGS, grant, p), { changes_since: "beginning", limit: 1, order }, {
      between: async (pageIndex) => {
        if (pageIndex === 0) {
          // Rewritten after the horizon: every row now reads from its history.
          for (const [id, v] of Object.entries(values)) {
            await f.ingest(a, READINGS, { id, note: `after-${order}`, v });
          }
        }
      },
    });
    assert.deepEqual(ids(pages).sort(), ["r1", "r2", "r3"], `${order}: every change exactly once`);
  }
});

fanInCase("D5 a deletion is emitted once when the record returns between pages of a change session", async (backend) => {
  for (const order of ["asc", "desc"] as const) {
    const f = await fixture(backend, ["a", "b"]);
    const a = f.instance("a");
    await f.ingest(a, EVENTS, { id: "gone", occurred_at: iso(1), title: "v1" });
    await f.ingest(a, EVENTS, { id: "later", occurred_at: iso(10), title: "v1" });
    const since = (await syncSession(f, EVENTS, "beginning", 5)).next;
    // `gone` is deleted and `later` changes after the sync token: both are in
    // the next session's window. A tombstone keeps the cursor value it had, so
    // it sorts ahead of `later` in ASC while it is still the current row.
    await f.ingest(a, EVENTS, { id: "gone" }, { op: "delete" });
    await f.ingest(a, EVENTS, { id: "later", occurred_at: iso(10), title: "v2" });
    const pages = await traverse((p) => changes(f, EVENTS, p), { changes_since: since, limit: 1, order }, {
      between: async (pageIndex) => {
        if (pageIndex === 0) {
          // The record returns after the session horizon: its deletion is now
          // read from history, which must place it where the live row did.
          await f.ingest(a, EVENTS, { id: "gone", occurred_at: iso(50), title: "back" });
        }
      },
    });
    const emitted = pages.flatMap((page) => page.data);
    assertNoDuplicates(ids(pages), `${order}: each change exactly once in one session`);
    assert.deepEqual(ids(pages).toSorted(), ["gone", "later"], `${order}: every change is delivered`);
    const tombstone = emitted.find((record) => String(record.id) === "gone");
    assert.equal(tombstone?.deleted, true, `${order}: the record is reported as deleted at the session horizon`);
  }
});

fanInCase("D5 null and empty cursor values are one missing bucket ordered by primary key", async (backend) => {
  if (backend.name !== "sqlite") {
    return; // PostgreSQL stores '' as a present value; only SQLite folds it into the missing bucket.
  }
  const f = await fixture(backend, ["a", "b"]);
  // `z` has a null cursor and `a` an empty one: both are missing, so the
  // bucket orders them by primary key alone (a before z in ASC). A change
  // session resumes inside the bucket by primary key, so its SQL order must
  // not tell the two apart.
  await f.ingest(f.instance("a"), NOTES, { id: "z", title: "x", updated_at: null });
  await f.ingest(f.instance("a"), NOTES, { id: "a", title: "x", updated_at: "" });
  const grant = f.grant(NOTES);
  const expected = { asc: ["a", "z"], desc: ["z", "a"] };
  for (const order of ["asc", "desc"] as const) {
    const session = await traverse((p) => fanIn(f, f.bindings, NOTES, grant, p), {
      changes_since: "beginning",
      limit: 1,
      order,
    });
    assert.deepEqual(ids(session), expected[order], `${order}: a change session must not skip the empty-cursor record`);
  }
});

// biome-ignore-start lint/performance/noAwaitInLoops: these stateful pagination scenarios require ordered writes and reads.
fanInCase("F1 ordinary missing bucket visits null and empty values exactly once", async (backend) => {
  if (backend.name !== "sqlite") {
    return;
  }
  const f = await fixture(backend, ["a", "b"]);
  await f.ingest(f.instance("a"), NOTES, { id: "z", updated_at: null });
  await f.ingest(f.instance("a"), NOTES, { id: "a", updated_at: "" });
  for (const order of ["asc", "desc"] as const) {
    for (const limit of [1, 2]) {
      const pages = await traverse((p) => fanIn(f, f.bindings, NOTES, f.grant(NOTES), p), { limit, order });
      assert.deepEqual(ids(pages), order === "asc" ? ["a", "z"] : ["z", "a"], `${order} limit=${limit}`);
    }
  }
});

fanInCase("F2 sparse request filters scan to the match without a raw scan budget", async (backend) => {
  for (const order of ["asc", "desc"] as const) {
    const f = await fixture(backend, ["a", "b"]);
    const minute = (n: number) => (order === "asc" ? n : 400 - n);
    for (let i = 0; i <= 200; i += 1) {
      await f.ingest(f.instance("a"), EVENTS, {
        id: `a${i}`,
        occurred_at: iso(minute(i)),
        title: i === 200 ? "match" : "skip",
      });
    }
    await f.ingest(f.instance("b"), EVENTS, { id: "b", occurred_at: iso(minute(300)), title: "match" });
    const read = (p: Json) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p);
    const params = { filter: { title: "match" }, limit: 1, order };
    const emptyPrefixes = await traverse(read, params);
    assert.deepEqual(ids(emptyPrefixes), ["a200", "b"], "an incomplete local prefix must hold back the later binding");
    // A filtered read has no scan budget on either backend, so a page never
    // comes back empty while claiming more.
    assert.ok(
      emptyPrefixes.every((page) => !(page.data.length === 0 && page.has_more)),
      "a filtered page is never an empty resumable prefix"
    );
    const local = await traverse((p) => single(f, f.instance("a"), EVENTS, p), params);
    assert.deepEqual(ids(local), ["a200"], "single-binding reads share the unbudgeted filtered scan contract");
    await f.ingest(f.instance("a"), EVENTS, { id: "a0", occurred_at: iso(minute(0)), title: "match" });
    for (const limit of [1, 2]) {
      const partialPrefixes = await traverse(read, { ...params, limit });
      assert.deepEqual(
        ids(partialPrefixes),
        ["a0", "a200", "b"],
        "only consumed visible rows permit advancing the examined frontier"
      );
    }
    const absent = await traverse(read, { ...params, filter: { title: "absent" } });
    assert.deepEqual(ids(absent), [], "a wholly rejected scan still reaches true exhaustion");
  }
});

fanInCase("F3 multipart numeric keys keep one order through change cursors and tombstones", async (backend) => {
  if (backend.name !== "sqlite") {
    return;
  }
  const f = await fixture(backend, ["a", "b"]);
  for (const label of ["a", "b"]) {
    for (const n of [2, 10]) {
      await f.ingest(f.instance(label), PAIRS, { tenant: "x", n, c: iso(1) });
    }
  }
  let since = "beginning";
  const byKeyString = {
    asc: [10, 2, 10, 2].map((n) => JSON.stringify(["x", n])),
    desc: [2, 10, 2, 10].map((n) => JSON.stringify(["x", n])),
  };
  for (const order of ["asc", "desc"] as const) {
    const ordinary = await traverse((p) => fanIn(f, f.bindings, PAIRS, f.grant(PAIRS), p), { limit: 1, order });
    assert.deepEqual(
      ids(ordinary),
      (order === "asc" ? [2, 10, 2, 10] : [10, 2, 10, 2]).map((n) => JSON.stringify(["x", n])),
      "equal sort values go connection by connection"
    );
    const pages = await traverse((p) => fanIn(f, f.bindings, PAIRS, f.grant(PAIRS), p), {
      changes_since: "beginning",
      limit: 1,
      order,
    });
    assert.deepEqual(ids(pages), byKeyString[order], `${order}: change pages follow the canonical key string`);
    since = String(pages.at(-1)?.next_changes_since);
  }
  for (const label of ["a", "b"]) {
    for (const n of [2, 10]) {
      await f.ingest(f.instance(label), PAIRS, { tenant: "x", n }, { op: "delete" });
    }
  }
  for (const order of ["asc", "desc"] as const) {
    const pages = await traverse((p) => fanIn(f, f.bindings, PAIRS, f.grant(PAIRS), p), {
      changes_since: since,
      limit: 1,
      order,
    });
    assert.ok(pages.flatMap((p) => p.data).every((r) => r.deleted === true));
    assert.deepEqual(ids(pages), byKeyString[order], `${order}: tombstones keep the same place`);
  }
});

fanInCase("F4 existing identity updates expose ordinary live-keyset semantics", async (backend) => {
  for (const order of ["asc", "desc"] as const) {
    const f = await fixture(backend, ["a", "b"]);
    const minute = (n: number) => (order === "asc" ? n : 10 - n);
    await f.ingest(f.instance("a"), EVENTS, { id: "a", occurred_at: iso(minute(1)) });
    await f.ingest(f.instance("b"), EVENTS, { id: "b", occurred_at: iso(minute(2)) });
    await f.ingest(f.instance("b"), EVENTS, { id: "c", occurred_at: iso(minute(4)) });
    const pages = await traverse(
      (p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p),
      { limit: 1, order },
      {
        between: async (index) => {
          if (index !== 0) {
            return;
          }
          await f.ingest(f.instance("a"), EVENTS, { id: "a", occurred_at: iso(minute(3)) });
          await f.ingest(f.instance("b"), EVENTS, { id: "b", occurred_at: iso(minute(0)) });
        },
      }
    );
    // Ordinary pages are a live keyset, not a frozen identity set: a moves
    // ahead and can reappear; unread b moves behind and is no longer eligible.
    assert.deepEqual(ids(pages), ["a", "a", "c"], `${order}: mutable identities follow their current positions`);
  }
});

fanInCase("F4 randomized existing-identity updates match a live-keyset model", async (backend) => {
  for (let trial = 0; trial < 16; trial += 1) {
    const rand = seededRandom(104_729 * (trial + 1));
    const f = await fixture(backend, ["a", "b"]);
    const order = trial % 2 === 0 ? "asc" : "desc";
    const direction = order === "asc" ? 1 : -1;
    const state = new Map<string, { label: string; id: string; minute: number }>();
    const put = async (label: string, id: string, minute: number) => {
      state.set(`${f.instance(label)}/${id}`, { label, id, minute });
      await f.ingest(f.instance(label), EVENTS, { id, occurred_at: iso(minute) });
    };
    for (const label of ["a", "b"]) {
      for (let i = 0; i < 4; i += 1) {
        await put(label, `${label}${i}`, i * 10 + (label === "b" ? 5 : 0));
      }
    }
    const key = (row: { label: string; id: string; minute: number }) => [
      iso(row.minute),
      row.id,
      f.instance(row.label),
    ];
    const compare = (left: string[], right: string[]) => {
      for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) {
          return ((left[i] as string) < (right[i] as string) ? -1 : 1) * direction;
        }
      }
      return 0;
    };
    let at: string[] | null = null;
    let pageIndex = 0;
    await traverse(
      async (params) => {
        const eligible = [...state.values()]
          .filter((row) => !at || compare(key(row), at) > 0)
          .sort((a, b) => compare(key(a), key(b)));
        const page = await fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), params);
        assert.deepEqual(
          page.data.map((r) => `${r.connection_id}/${r.id}`),
          eligible.slice(0, 1).map((r) => `${f.instance(r.label)}/${r.id}`),
          `trial=${trial} page=${pageIndex} order=${order}`
        );
        const [record] = page.data;
        if (record) {
          at = [String((record.data as Json).occurred_at), String(record.id), String(record.connection_id)];
        }
        pageIndex += 1;
        return page;
      },
      { limit: 1, order },
      {
        between: async (index) => {
          if (index >= 5) {
            return;
          }
          for (let i = 0; i < 3; i += 1) {
            const row = [...state.values()][Math.floor(rand() * state.size)];
            assert.ok(row);
            await put(row.label, row.id, Math.floor(rand() * 60) - 10);
          }
        },
      }
    );
  }
});

// biome-ignore-end lint/performance/noAwaitInLoops: stateful pagination scenarios.

// biome-ignore-start lint/performance/noAwaitInLoops: seed order and continuation are part of the regression.
fanInCase("review P3 omitted data primary keys use the full typed envelope key", async (backend) => {
  if (backend.name !== "sqlite") {
    return;
  }
  for (const { stream, singleArray } of [
    { stream: ITEMS, singleArray: false },
    { stream: ITEMS, singleArray: true },
    { stream: PAIRS, singleArray: false },
  ]) {
    const f = await fixture(backend, ["a", "b"]);
    const keyFor = (n: number) => {
      if (stream === PAIRS) {
        return ["x", n];
      }
      return singleArray ? [String(n)] : String(n);
    };
    for (const label of ["a", "b"]) {
      for (const n of [10, 2, 3]) {
        // Omitted data fields are accepted by assertPrimaryKeyIdentity; the
        // envelope key remains the record's complete identity.
        const data: Json = { c: iso(1) };
        if (n === 3) {
          data.n = n;
          if (stream === PAIRS) {
            data.tenant = "x";
          }
        }
        await ingestRecord({ connector_id: f.connectorId, connector_instance_id: f.instance(label) }, {
          data,
          emitted_at: iso(1),
          key: keyFor(n),
          stream,
        } as never);
      }
    }
    for (const order of ["asc", "desc"] as const) {
      const expected = (order === "asc" ? [2, 3, 10] : [10, 3, 2]).map((n) => {
        const key = keyFor(n);
        return Array.isArray(key) ? JSON.stringify(key) : key;
      });
      const local = await traverse((p) => single(f, f.instance("a"), stream, p), { limit: 1, order });
      assert.deepEqual(ids(local), expected, `${stream} array=${singleArray} ${order}: single-binding typed fallback`);
      const pages = await traverse((p) => fanIn(f, f.bindings, stream, f.grant(stream), p), { limit: 1, order });
      assert.deepEqual(
        ids(pages),
        [...expected, ...expected],
        `${stream} ${order}: fan-in typed fallback`
      );
    }
  }
});
// biome-ignore-end lint/performance/noAwaitInLoops: ordered regression.

// ─── Review findings on the first revision (dot review of #454) ─────────────

fanInCase("review P1-1 a write behind the cursor never hides a later record of another connection", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  await f.ingest(f.instance("a"), EVENTS, { id: "a10", occurred_at: iso(10) });
  await f.ingest(f.instance("a"), EVENTS, { id: "a30", occurred_at: iso(30) });
  await f.ingest(f.instance("b"), EVENTS, { id: "b20", occurred_at: iso(20) });
  const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p), { limit: 1, order: "asc" }, {
    between: async (pageIndex) => {
      if (pageIndex === 0) {
        // Behind the cursor (a10) but ahead of b's own checkpoint.
        await f.ingest(f.instance("b"), EVENTS, { id: "b5", occurred_at: iso(5) });
      }
    },
  });
  assert.deepEqual(ids(pages), ["a10", "b20", "a30"], "b20 must not be lost behind the passed-over b5");
});

fanInCase("review-2 P1 a refill that runs out of rounds never skips rows it has not inspected", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  await f.ingest(f.instance("a"), EVENTS, { id: "a102", occurred_at: iso(102) });
  await f.ingest(f.instance("a"), EVENTS, { id: "a104", occurred_at: iso(104) });
  for (const minute of [100, 101, 103]) {
    await f.ingest(f.instance("b"), EVENTS, { id: `b${minute}`, occurred_at: iso(minute) });
  }
  const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p), { limit: 2, order: "asc" }, {
    between: async (pageIndex) => {
      if (pageIndex === 0) {
        // Sixteen rows behind the cursor (b101), ahead of a's own checkpoint:
        // more than the refill rounds can pass over at limit 2.
        for (let i = 0; i < 16; i += 1) {
          await f.ingest(f.instance("a"), EVENTS, { id: `a${String(i).padStart(3, "0")}`, occurred_at: iso(i) });
        }
      }
    },
    maxPages: 30,
  });
  assert.deepEqual(ids(pages), ["b100", "b101", "a102", "b103", "a104"], "a102 must not be lost");
});

// Small deterministic PRNG so a failing trial can be replayed by seed.
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

fanInCase("review-2 property: unchanged initial rows arrive once under inserts of new IDs", async (backend) => {
  // A trial is cheap on SQLite; PostgreSQL pays a round trip per query.
  const trials = backend.name === "sqlite" ? 80 : 16;
  for (let trial = 0; trial < trials; trial += 1) {
    const seed = 7919 * (trial + 1);
    const rand = seededRandom(seed);
    const pick = (n: number) => Math.floor(rand() * n);
    const labels = trial % 2 === 0 ? ["a", "b", "c"] : ["a", "b"];
    const f = await fixture(backend, labels);
    const order = rand() < 0.5 ? "asc" : "desc";
    const limit = 1 + pick(3);
    const used = new Set<number>();
    let serial = 0;
    const put = async (label: string, minute: number) => {
      used.add(minute);
      serial += 1;
      const id = `${label}${String(minute).padStart(4, "0")}x${serial}`;
      await f.ingest(f.instance(label), EVENTS, { id, occurred_at: iso(minute) });
      return `${f.instance(label)}/${id}`;
    };
    // Initial rows live in minutes 1000..1400, so "behind" and "ahead" writes
    // are always on one side of the whole initial set.
    const initial = new Set<string>();
    for (const label of labels) {
      const count = 2 + pick(6);
      for (let i = 0; i < count; i += 1) {
        let minute = 1000 + pick(400);
        while (used.has(minute)) {
          minute = 1000 + pick(400);
        }
        initial.add(await put(label, minute));
      }
    }
    const emittedMinutes: number[] = [];
    const emittedBy = new Set<string>();
    const minuteOf = (record: Json) =>
      (Date.parse(String((record.data as Json).occurred_at)) - Date.UTC(2026, 9, 1)) / 60_000;
    const pages = await traverse(
      async (p) => {
        const page = await fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p);
        emittedMinutes.push(...page.data.map(minuteOf));
        for (const record of page.data) {
          emittedBy.add(String(record.connection_id));
        }
        return page;
      },
      { limit, order },
      {
        between: async (pageIndex) => {
          // Writes stop after a few pages, so every traversal must finish.
          if (pageIndex >= 6) {
            return;
          }
          const last = emittedMinutes.at(-1);
          const roll = rand();
          // Bursts around 8 x limit end inside the last refill round (8 rounds
          // per page), the edge where a refill runs out of rounds.
          const burst = roll < 0.4 ? 7 * limit + pick(2 * limit + 2) : roll < 0.7 ? 1 + pick(3) : 0;
          // Aim at a connection that has emitted nothing yet when there is one:
          // its checkpoint is below the burst, so the rows land in its buffer.
          const unread = labels.filter((label) => !emittedBy.has(f.instance(label)));
          const target = unread.length
            ? (unread[pick(unread.length)] as string)
            : (labels[pick(labels.length)] as string);
          for (let i = 0; i < burst; i += 1) {
            const label = rand() < 0.8 ? target : (labels[pick(labels.length)] as string);
            // Behind the cursor: before (asc) or after (desc) every row emitted so far.
            const behind = order === "asc" ? pick(900) : 1500 + pick(900);
            await put(label, behind);
          }
          if (rand() < 0.5 && last !== undefined) {
            // Ahead of the cursor, among the initial rows still to come.
            const span = order === "asc" ? 1400 - last : last - 1000;
            if (span > 1) {
              const ahead = order === "asc" ? last + 1 + pick(span - 1) : last - 1 - pick(span - 1);
              if (!used.has(ahead)) {
                await put(labels[pick(labels.length)] as string, ahead);
              }
            }
          }
        },
        maxPages: 400,
      }
    );
    const flat = pages.flatMap((page) => page.data);
    const emitted = identities(pages);
    const context = `seed=${seed} order=${order} limit=${limit} bindings=${labels.length}`;
    assertNoDuplicates(emitted, `${context}: no record twice`);
    for (const identity of initial) {
      assert.ok(emitted.includes(identity), `${context}: ${identity} present at the start was never emitted`);
    }
    const keys = flat.map((record) => [
      String((record.data as Json).occurred_at),
      String(record.id),
      String(record.connection_id),
    ]);
    for (let i = 1; i < keys.length; i += 1) {
      const previous = keys[i - 1] as string[];
      const current = keys[i] as string[];
      const cmp = previous[0] === current[0] ? 0 : (previous[0] as string) < (current[0] as string) ? -1 : 1;
      assert.ok(order === "asc" ? cmp <= 0 : cmp >= 0, `${context}: out of order at ${i}: ${previous} then ${current}`);
    }

    // The same writes during a change session: every change present when the
    // session starts arrives once; nothing written afterwards joins it.
    const atStart = new Set(
      identities(await traverse((p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p), { limit: 100 }))
    );
    const session = await traverse(
      (p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p),
      { changes_since: "beginning", limit, order },
      {
        between: async () => {
          for (let i = 0; i < pick(4); i += 1) {
            await put(labels[pick(labels.length)] as string, pick(2400));
          }
        },
        maxPages: 400,
      }
    );
    const changed = identities(session);
    assertNoDuplicates(changed, `${context}: no change twice`);
    assert.deepEqual([...changed].sort(), [...atStart].sort(), `${context}: exactly the changes present at the start`);
  }
});

fanInCase("review P1-2 fan-in tokens are opaque and bound to the caller and the query", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (let i = 0; i < 3; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, { id: `a${i}`, occurred_at: iso(i), secret: "s", title: "t" });
    await f.ingest(f.instance("b"), EVENTS, { id: `b${i}`, occurred_at: iso(i), secret: "s", title: "t" });
  }
  const grant = f.grant(EVENTS, { fields: ["id", "title"] });
  // Long, distinctive values only: a short string can occur in random bytes.
  const forbidden = ["2026-10-01T00:0", "occurred_at", f.instance("a"), f.instance("b")];
  const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, grant, p), { limit: 1, order: "asc" });
  for (const page of pages.slice(0, -1)) {
    assertOpaqueToken(page.next_cursor, forbidden, "records next_cursor");
  }
  const session = await traverse((p) => fanIn(f, f.bindings, EVENTS, grant, p), { changes_since: "beginning", limit: 1 });
  for (const page of session.slice(0, -1)) {
    assertOpaqueToken(page.next_cursor, forbidden, "changes next_cursor");
  }
  const syncToken = session.at(-1)?.next_changes_since;
  assertOpaqueToken(syncToken, forbidden, "next_changes_since");

  const first = await fanIn(f, f.bindings, EVENTS, grant, { limit: 1, order: "asc" });
  await expectCode(
    fanIn(f, f.bindings, EVENTS, grant, { cursor: first.next_cursor, limit: 1, order: "asc" }, authorityFor(f, "client-b")),
    "invalid_cursor",
    "another caller cannot resume this cursor"
  );
  await expectCode(
    fanIn(f, f.bindings, EVENTS, grant, { cursor: first.next_cursor, fields: ["id"], limit: 1, order: "asc" }),
    "invalid_cursor",
    "a cursor resumes only the query that produced it"
  );
  await expectCode(
    fanIn(f, f.bindings, EVENTS, grant, { changes_since: syncToken }, authorityFor(f, "client-b")),
    "invalid_cursor",
    "another caller cannot use this sync token"
  );
});

fanInCase("review P2 a tampered or hand-built token is rejected", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (const binding of f.bindings) {
    await f.ingest(binding.connectorInstanceId, EVENTS, { id: "r1", occurred_at: iso(1) });
    await f.ingest(binding.connectorInstanceId, EVENTS, { id: "r2", occurred_at: iso(2) });
  }
  const grant = f.grant(EVENTS);
  const page = await fanIn(f, f.bindings, EVENTS, grant, { changes_since: "beginning", limit: 1 });
  const token = String(page.next_cursor);
  const flipped = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
  await expectCode(fanIn(f, f.bindings, EVENTS, grant, { cursor: flipped, limit: 1 }), "invalid_cursor", "edited token");
  const forged = (k: string, entry: Json) =>
    Buffer.from(
      JSON.stringify({
        bindings: f.bindings.map((b) => ({ ...entry, id: b.connectorInstanceId })),
        k,
        order: "DESC",
      })
    ).toString("base64");
  await expectCode(
    fanIn(f, f.bindings, EVENTS, grant, { cursor: forged("fanin:changes", { after: null, max: 999_999, since: 0 }), limit: 1 }),
    "invalid_cursor",
    "a hand-built change cursor with a future horizon"
  );
  await expectCode(
    fanIn(f, f.bindings, EVENTS, grant, { changes_since: forged("fanin:changes_since", { since: 999_999 }) }),
    "invalid_cursor",
    "a hand-built sync token"
  );
  await expectCode(
    fanIn(f, f.bindings, EVENTS, grant, {
      cursor: forged("fanin:records", { after: null }).replace(/^/, ""),
      limit: 1,
    }),
    "invalid_cursor",
    "a hand-built records cursor"
  );
});

interface FanInReadObservation {
  binding: string;
  candidates: number;
  hydrated: number;
  phase: string;
}

fanInCase("review P1-3 a change page reads a bounded number of candidates per connection", async (backend) => {
  const setObserver = (recordsModule as Record<string, unknown>).__setFanInReadObserverForTest;
  assert.equal(typeof setObserver, "function", "fan-in reads must expose a bounded-work observer for tests");
  const f = await fixture(backend, ["a", "b"]);
  for (let i = 0; i < 300; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, { id: `a${String(i).padStart(3, "0")}`, occurred_at: iso(i), title: "v1" });
  }
  for (let i = 0; i < 3; i += 1) {
    await f.ingest(f.instance("b"), EVENTS, { id: `b${i}`, occurred_at: iso(i), title: "v1" });
  }
  const observations: FanInReadObservation[] = [];
  (setObserver as (fn: ((o: FanInReadObservation) => void) | null) => void)((o) => observations.push(o));
  try {
    const limit = 5;
    const bound = 64;
    const grant = f.grant(EVENTS, { fields: ["id", "occurred_at", "title"] });
    const firstPages = await traverse(
      (p) => changes(f, EVENTS, p, grant),
      { changes_since: "beginning", limit },
      { maxPages: 200 }
    );
    const first = { next: String(firstPages.at(-1)?.next_changes_since), pages: firstPages };
    assert.equal(identities(first.pages).length, 303, "every change once");
    assertNoDuplicates(identities(first.pages), "no change repeats");
    const changePages = observations.filter((o) => o.phase === "changes");
    assert.ok(changePages.length > 0, "observer saw change reads");
    for (const o of changePages) {
      assert.ok(o.candidates <= bound, `candidates per connection per page ${o.candidates} > ${bound}`);
      assert.ok(o.hydrated <= bound, `snapshots hydrated per connection per page ${o.hydrated} > ${bound}`);
    }
    // A window of hidden-only changes is skipped in bounded steps too.
    for (let i = 0; i < 300; i += 1) {
      await f.ingest(f.instance("a"), EVENTS, {
        id: `a${String(i).padStart(3, "0")}`,
        occurred_at: iso(i),
        secret: "hidden",
        title: "v1",
      });
    }
    observations.length = 0;
    const hidden = await traverse(
      (p) => changes(f, EVENTS, p, grant),
      { changes_since: first.next, limit },
      { maxPages: 200 }
    );
    assert.deepEqual(hidden.flatMap((p) => p.data), [], "hidden-only changes are not visible");
    assert.equal(typeof hidden.at(-1)?.next_changes_since, "string");
    for (const o of observations.filter((x) => x.phase === "changes")) {
      assert.ok(o.candidates <= bound && o.hydrated <= bound, `bounded hidden-only scan: ${JSON.stringify(o)}`);
    }
  } finally {
    (setObserver as (fn: null) => void)(null);
  }
});

fanInCase("review P1-3 a connection cut short by its scan budget holds back later rows of others", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const grant = f.grant(EVENTS, { fields: ["id", "occurred_at", "title"] });
  for (let i = 0; i < 100; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, { id: `a${String(i).padStart(3, "0")}`, occurred_at: iso(i), title: "v1" });
  }
  await f.ingest(f.instance("a"), EVENTS, { id: "a100", occurred_at: iso(100), title: "v1" });
  for (const minute of [150, 151, 152]) {
    await f.ingest(f.instance("b"), EVENTS, { id: `b${minute}`, occurred_at: iso(minute), title: "v1" });
  }
  const baseline = await traverse((p) => changes(f, EVENTS, p, grant), { changes_since: "beginning", limit: 100 }, {
    maxPages: 20,
  });
  // Ahead of a100, a's window holds more hidden-only changes than one page may examine.
  for (let i = 0; i < 100; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, {
      id: `a${String(i).padStart(3, "0")}`,
      occurred_at: iso(i),
      secret: "hidden",
      title: "v1",
    });
  }
  await f.ingest(f.instance("a"), EVENTS, { id: "a100", occurred_at: iso(100), title: "v2" });
  for (const minute of [150, 151, 152]) {
    await f.ingest(f.instance("b"), EVENTS, { id: `b${minute}`, occurred_at: iso(minute), title: "v2" });
  }
  const delta = await traverse(
    (p) => changes(f, EVENTS, p, grant),
    { changes_since: String(baseline.at(-1)?.next_changes_since), limit: 5, order: "asc" },
    { maxPages: 20 }
  );
  assert.deepEqual(ids(delta), ["a100", "b150", "b151", "b152"], "a100 must not be overtaken while a is unread");
});

fanInCase("review P1-4 tied sort keys never re-emit the boundary row", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  for (let i = 0; i < 30; i += 1) {
    // Every record shares one cursor value: order rests on the key alone.
    await f.ingest(f.instance("a"), EVENTS, { id: `k${String(i).padStart(2, "0")}`, occurred_at: iso(1), title: "v" });
    await f.ingest(f.instance("b"), EVENTS, { id: `k${String(i).padStart(2, "0")}`, occurred_at: iso(1), title: "v" });
  }
  for (const order of ["asc", "desc"] as const) {
    for (const limit of [1, 3]) {
      const list = await traverse((p) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), p), { limit, order }, {
        maxPages: 200,
      });
      assertNoDuplicates(identities(list), `records ${order} limit=${limit}`);
      assert.equal(identities(list).length, 60);
      const delta = await traverse((p) => changes(f, EVENTS, p), { changes_since: "beginning", limit, order }, {
        maxPages: 200,
      });
      assertNoDuplicates(identities(delta), `changes ${order} limit=${limit}`);
      assert.equal(identities(delta).length, 60);
    }
  }
});

fanInCase("review P1-5 numeric primary keys keep one order through tombstones and cursors", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  await f.ingest(f.instance("a"), ITEMS, { n: 1, v: "x" });
  await f.ingest(f.instance("b"), ITEMS, { n: 2, v: "x" });
  await f.ingest(f.instance("a"), ITEMS, { n: 3, v: "x" });
  const first = await syncSession(f, ITEMS, "beginning", 1);
  await f.ingest(f.instance("a"), ITEMS, { n: 1 }, { op: "delete" });
  await f.ingest(f.instance("b"), ITEMS, { n: 2, v: "y" });
  await f.ingest(f.instance("a"), ITEMS, { n: 3, v: "y" });
  for (const [order, expected] of [
    ["asc", ["1", "3", "2"]],
    ["desc", ["2", "3", "1"]],
  ] as const) {
    const delta = await traverse((p) => changes(f, ITEMS, p), { changes_since: first.next, limit: 1, order });
    assert.deepEqual(ids(delta), expected, `${order}: connection, then record key, tombstone or not`);
    assert.equal(delta.flatMap((p) => p.data).find((r) => r.id === "1")?.deleted, true);
  }
});

// ─── Change session order and mid-session deletions (Core §8) ───────────────

fanInCase("changes follow the handle the caller sees, then the record key, never the cursor field", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const [a, b] = [f.instance("a"), f.instance("b")];
  await f.ingest(a, EVENTS, { id: "k2", occurred_at: iso(1) });
  await f.ingest(a, EVENTS, { id: "k1", occurred_at: iso(9) });
  await f.ingest(b, EVENTS, { id: "k3", occurred_at: iso(5) });
  const read = (connectionHandles: Map<string, string>, order: string, limit = 1) =>
    traverse(
      (params) =>
        queryRecordsAcrossBindings(f.bindings as never, EVENTS, f.grant(EVENTS) as never, params as never, f.manifest as never, {
          connectionHandles,
          cursorAuthority: authorityFor(f),
        } as never) as unknown as Promise<ListPage>,
      { changes_since: "beginning", limit, order }
    );
  const swapped = new Map([
    [a, "inst_z"],
    [b, "inst_a"],
  ]);
  assert.deepEqual(ids(await read(swapped, "asc")), ["k3", "k1", "k2"]);
  assert.deepEqual(ids(await read(swapped, "desc")), ["k2", "k1", "k3"]);
  assert.deepEqual(ids(await read(new Map(), "asc")), ["k1", "k2", "k3"]);
  // The token names each connection's own point, whatever order the next session reads them in.
  const held = String((await read(swapped, "asc")).at(-1)?.next_changes_since);
  await f.ingest(b, EVENTS, { id: "k4", occurred_at: iso(2) });
  assert.deepEqual(ids([await fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), { changes_since: held })]), ["k4"]);
});

fanInCase("a record deleted after page 1 is held back and told in the next session", async (backend) => {
  for (const labels of [["a"], ["a", "b"]]) {
    for (const reinsert of [false, true]) {
      const f = await fixture(backend, labels);
      const last = f.instance(labels.at(-1) as string);
      for (const id of ["k1", "k2", "k3"]) {
        await f.ingest(last, EVENTS, { id, occurred_at: iso(1), title: "same" });
      }
      const read = (params: Json) => fanIn(f, f.bindings, EVENTS, f.grant(EVENTS), params);
      const pages = await traverse(
        read,
        { changes_since: "beginning", limit: 1, order: "asc" },
        {
          between: async (index) => {
            if (index === 0) {
              await f.ingest(last, EVENTS, { id: "k2" }, { op: "delete" });
              if (reinsert) {
                await f.ingest(last, EVENTS, { id: "k2", occurred_at: iso(1), title: "same" });
              }
            }
          },
        }
      );
      assert.deepEqual(ids(pages), ["k1", "k3"], "a deleted record is not served on a later page");
      const since = String(pages.at(-1)?.next_changes_since);
      const next = await read({ changes_since: since });
      assert.deepEqual(
        next.data.map((record) => [record.id, record.deleted === true]),
        [["k2", !reinsert]],
        "the next session tells its deletion, or its state when it is back, even with an equal projection"
      );
      const after = await read({ changes_since: String(next.next_changes_since) });
      assert.deepEqual(after.data, [], "told once");
    }
  }
});

fanInCase("one connection pages its changes at the requested limit", async (backend) => {
  const f = await fixture(backend, ["a"]);
  for (let i = 0; i < 5; i += 1) {
    await f.ingest(f.instance("a"), EVENTS, { id: `k${i}`, occurred_at: iso(9 - i) });
  }
  const pages = await traverse((p) => single(f, f.instance("a"), EVENTS, p), {
    changes_since: "beginning",
    limit: 2,
    order: "asc",
  });
  assert.deepEqual(
    pages.map((page) => ids([page])),
    [["k0", "k1"], ["k2", "k3"], ["k4"]]
  );
  assert.ok(pages.slice(0, -1).every((page) => page.next_changes_since === undefined));
});

// ─── Backends ───────────────────────────────────────────────────────────────

const sqliteBackend: Backend = {
  name: "sqlite",
  pruneChangesThrough(instanceId, stream, version) {
    // As history pruning does: drop the rows and raise the stream's floor.
    getDb()
      .prepare("DELETE FROM record_changes WHERE connector_instance_id = ? AND stream = ? AND version <= ?")
      .run(instanceId, stream, version);
    getDb()
      .prepare(
        "UPDATE version_counter SET changes_floor = MAX(changes_floor, ?) WHERE connector_instance_id = ? AND stream = ?"
      )
      .run(version + 1, instanceId, stream);
    return Promise.resolve();
  },
  async seedInstance(connectorId, instanceId, displayName) {
    await upsertInstance(createSqliteConnectorInstanceStore(), connectorId, instanceId, displayName);
  },
};

const postgresBackend: Backend = {
  name: "postgres",
  async pruneChangesThrough(instanceId, stream, version) {
    // As history pruning does: drop the rows and raise the stream's floor.
    await postgresQuery(
      "DELETE FROM record_changes WHERE connector_instance_id = $1 AND stream = $2 AND version <= $3",
      [instanceId, stream, version]
    );
    await postgresQuery(
      "UPDATE version_counter SET changes_floor = GREATEST(changes_floor, $3) WHERE connector_instance_id = $1 AND stream = $2",
      [instanceId, stream, version + 1]
    );
  },
  async seedInstance(connectorId, instanceId, displayName) {
    await upsertInstance(createPostgresConnectorInstanceStore(), connectorId, instanceId, displayName);
  },
};

async function upsertInstance(
  store: { upsert: (input: never) => unknown },
  connectorId: string,
  instanceId: string,
  displayName: string
): Promise<void> {
  const now = "2026-10-01T00:00:00.000Z";
  await store.upsert({
    connectorId,
    connectorInstanceId: instanceId,
    createdAt: now,
    displayName,
    ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    sourceBinding: { account: instanceId },
    sourceBindingKey: instanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  } as never);
}

// ─── Client filters (grant 0.2.0 frozen filter_fields) across connections ───

const TITLE_FILTER = { title: { range: [], type: "string" } } as const;
const filtered = (f: Fixture) => f.grant(EVENTS, { filterFields: TITLE_FILTER });

// The same rows under a third connection, read through the single-binding
// path with the same frozen filter: the backend's own filtered order.
async function filteredOracle(
  backend: Backend,
  f: Fixture,
  rows: Json[],
  params: Json
): Promise<string[]> {
  const oracleInstance = f.instance(`filtered_oracle_${String(params.order)}`);
  await backend.seedInstance(f.connectorId, oracleInstance, "Oracle");
  for (const row of rows) {
    await f.ingest(oracleInstance, EVENTS, row);
  }
  const grant = f.grant(EVENTS, { filterFields: TITLE_FILTER, instances: [oracleInstance] });
  const pages = await traverse(
    (p) =>
      queryRecords(
        { connector_id: f.connectorId, connector_instance_id: oracleInstance },
        EVENTS,
        grant as never,
        p as never,
        f.manifest as never
      ) as unknown as Promise<ListPage>,
    params
  );
  return ids(pages);
}

fanInCase("G1 a client filter pages across connections without loss or duplicates and binds the token", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const [a, b] = f.bindings.map((x) => x.connectorInstanceId) as [string, string];
  const rows: Array<[string, Json]> = [];
  for (let i = 1; i <= 12; i += 1) {
    rows.push([i % 2 ? a : b, { id: `r${String(i).padStart(2, "0")}`, occurred_at: iso(i), title: i % 3 ? "keep" : "drop" }]);
  }
  for (const [instanceId, data] of rows) {
    await f.ingest(instanceId, EVENTS, data);
  }
  const grant = filtered(f);
  for (const order of ["asc", "desc"] as const) {
    const params = { filter: { title: "keep" }, limit: 3, order };
    const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, grant, p), params);
    const expected = await filteredOracle(
      backend,
      f,
      rows.map(([, data]) => data),
      { ...params, limit: 100 }
    );
    assert.deepEqual(ids(pages), expected, `${order}: filtered fan-in equals the single-binding filtered order`);
    assert.equal(expected.length, 8);
    assertNoDuplicates(identities(pages), `${order} filtered fan-in`);
    for (const page of pages) {
      assert.ok(page.data.every((r) => (r.data as Json).title === "keep"));
    }
    const first = await fanIn(f, f.bindings, EVENTS, grant, params);
    assert.equal(first.has_more, true);
    await expectCode(
      fanIn(f, f.bindings, EVENTS, grant, { ...params, cursor: first.next_cursor, filter: { title: "drop" } }),
      "invalid_cursor",
      "a continuation token cannot move to another filter"
    );
    await expectCode(
      fanIn(f, f.bindings, EVENTS, grant, { cursor: first.next_cursor, limit: 3, order }),
      "invalid_cursor",
      "a continuation token cannot drop the filter"
    );
  }
});

fanInCase("G2 a record that leaves the time window is one removal without a time, and an unseen one is nothing", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const grant = f.grant(EVENTS);
  const [streamGrant] = grant.streams as Json[];
  assert.ok(streamGrant);
  streamGrant.time_constraint = { field: "occurred_at", since: iso(0), until: iso(10) };
  const feeds = [
    (p: Json) => fanIn(f, f.bindings, EVENTS, grant, p),
    (p: Json) =>
      queryRecords(
        { connector_id: f.connectorId, connector_instance_id: f.instance("a") },
        EVENTS,
        grant as never,
        p as never,
        f.manifest as never
      ) as unknown as Promise<ListPage>,
  ];
  await f.ingest(f.instance("a"), EVENTS, { id: "leaves", occurred_at: iso(1), title: "x" });
  await f.ingest(f.instance("a"), EVENTS, { id: "outside", occurred_at: iso(20), title: "x" });
  const starts = await Promise.all(feeds.map((feed) => traverse(feed, { changes_since: "beginning", limit: 10 })));
  const later = { emittedAt: "2026-10-02T00:00:00.000Z" };
  await f.ingest(f.instance("a"), EVENTS, { id: "leaves", occurred_at: iso(20), title: "x" }, later);
  await f.ingest(f.instance("a"), EVENTS, { id: "outside", occurred_at: iso(21), title: "x" }, later);
  await f.ingest(f.instance("a"), EVENTS, { id: "passes", occurred_at: iso(2), title: "x" }, later);
  await f.ingest(f.instance("a"), EVENTS, { id: "passes", occurred_at: iso(22), title: "x" }, later);
  for (const [index, feed] of feeds.entries()) {
    const pages = await traverse(feed, {
      changes_since: String(starts[index]?.at(-1)?.next_changes_since),
      limit: 10,
    });
    const records = pages.flatMap((page) => page.data);
    assert.deepEqual(records.map((record) => [record.id, record.deleted, record.removal]), [["leaves", true, "left_query"]]);
    for (const member of ["data", "deleted_at", "emitted_at"]) {
      assert.equal(member in (records[0] ?? {}), false, `the removal carries no ${member}`);
    }
  }
});

fanInCase("G2 a record that leaves a client filter is the single-connection tombstone in a fan-in session", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const oracleInstance = f.instance("tomb_oracle");
  await backend.seedInstance(f.connectorId, oracleInstance, "Oracle");
  const holders = [f.instance("a"), f.instance("b"), oracleInstance];
  const params = { filter: { title: "x" }, limit: 10 };
  const grant = filtered(f);
  const oracleGrant = f.grant(EVENTS, { filterFields: TITLE_FILTER, instances: [oracleInstance] });
  const oneFeed = (p: Json) =>
    queryRecords(
      { connector_id: f.connectorId, connector_instance_id: oracleInstance },
      EVENTS,
      oracleGrant as never,
      p as never,
      f.manifest as never
    ) as unknown as Promise<ListPage>;
  for (const holder of holders) {
    await f.ingest(holder, EVENTS, { id: "leaves", occurred_at: iso(1), title: "x" });
    await f.ingest(holder, EVENTS, { id: "stays", occurred_at: iso(2), title: "x" });
  }
  const fanStart = await traverse((p) => fanIn(f, f.bindings, EVENTS, grant, p), { ...params, changes_since: "beginning" });
  const oneStart = await traverse(oneFeed, { ...params, changes_since: "beginning" });
  for (const holder of holders) {
    await f.ingest(holder, EVENTS, { id: "leaves", occurred_at: iso(1), title: "y" }, { emittedAt: "2026-10-02T00:00:00.000Z" });
  }
  const fanNext = await traverse((p) => fanIn(f, f.bindings, EVENTS, grant, p), {
    ...params,
    changes_since: String(fanStart.at(-1)?.next_changes_since),
  });
  const oneNext = await traverse(oneFeed, { ...params, changes_since: String(oneStart.at(-1)?.next_changes_since) });
  const strip = (record: Json): Json => {
    const rest = { ...record };
    delete rest.connection_id;
    delete rest.connector_instance_id;
    delete rest.instance_id;
    delete rest.display_name;
    return rest;
  };
  const single = oneNext.flatMap((page) => page.data).map(strip);
  assert.equal(single.length, 1);
  assert.equal(single[0]?.deleted, true);
  const fan = fanNext.flatMap((page) => page.data);
  assert.equal(fan.length, 2, "one tombstone per connection that held the record");
  for (const record of fan) {
    assert.deepEqual(strip(record), single[0], "the same tombstone a single-connection feed gives");
  }
  assert.deepEqual(
    fan.map((r) => String(r.connection_id)).toSorted(),
    [f.instance("a"), f.instance("b")].toSorted()
  );
});

fanInCase("G3 a client-filtered scan longer than one batch keeps the fan-in order", async (backend) => {
  const f = await fixture(backend, ["a", "b"]);
  const [a, b] = f.bindings.map((x) => x.connectorInstanceId) as [string, string];
  const rows: Json[] = [];
  // 1,300 rejected rows ahead of the matches exceed PostgreSQL's 500-row
  // filter batch more than twice; matches are spread across both connections.
  for (let i = 0; i < 1300; i += 1) {
    rows.push({ id: `s${String(i).padStart(4, "0")}`, occurred_at: iso(i % 600), title: "skip" });
  }
  const matchAt = [10, 700, 1250, 1299];
  for (const i of matchAt) {
    rows[i] = { id: `m${String(i).padStart(4, "0")}`, occurred_at: iso(i % 600), title: "match" };
  }
  for (const [index, data] of rows.entries()) {
    await f.ingest(index % 2 ? a : b, EVENTS, data);
  }
  const grant = filtered(f);
  for (const order of ["asc", "desc"] as const) {
    const params = { filter: { title: "match" }, limit: 2, order };
    const pages = await traverse((p) => fanIn(f, f.bindings, EVENTS, grant, p), params);
    assertNoDuplicates(identities(pages), `${order} batched filtered fan-in`);
    assert.equal(ids(pages).length, matchAt.length);
    const expected = await filteredOracle(backend, f, rows, { ...params, limit: 100 });
    assert.deepEqual(ids(pages), expected, `${order}: batched filtered fan-in equals the single-binding order`);
  }
});

// One parent per backend runs every case; the property trials make it long.
const PARENT_TIMEOUT_MS = 600_000;

test("multi-binding fan-in conforms to PDPP Core on SQLite (memory-default)", { timeout: PARENT_TIMEOUT_MS }, async (t) => {
  initDb(":memory:");
  try {
    for (const [name, run] of CASES) {
      await t.test(name, () => run(sqliteBackend));
    }
  } finally {
    closeDb();
  }
});

const POSTGRES_URL = configuredPostgresTestUrl;
if (POSTGRES_URL) {
  test("multi-binding fan-in conforms to PDPP Core on PostgreSQL", { timeout: PARENT_TIMEOUT_MS }, async (t) => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: POSTGRES_URL,
        databaseName: `pdpp_test_fanin_core_${process.pid}_${Date.now().toString(36)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          for (const [name, run] of CASES) {
            await t.test(name, () => run(postgresBackend));
          }
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
} else {
  test("multi-binding fan-in conforms to PDPP Core on PostgreSQL", {
    skip: "PDPP_TEST_POSTGRES_URL is unset; run with PDPP_TEST_PROFILE=postgres to cover the PostgreSQL backend",
  }, () => {
    // skipped: no PostgreSQL test database in this profile
  });
}
