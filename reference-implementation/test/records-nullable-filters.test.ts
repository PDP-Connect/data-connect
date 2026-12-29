// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Regression coverage for filter validation/coercion on nullable scalar
 * schemas (`["string","null"]`, `["integer","null"]`, `["number","null"]`,
 * `["boolean","null"]`).
 *
 * Context: after the cursor-field parity fix for nullable types, the same
 * bug still lived in filter validation — `isScalarFieldSchema`,
 * `isRangeQueryableSchema`, and `coerceComparableValue` all branched on
 * `fieldSchema.type` with bare-string equality, so exact and range filters
 * were rejected on any nullable scalar even when the underlying non-null
 * type was supported.
 *
 * These tests model real manifest shapes (see
 * `packages/polyfill-connectors/manifests/*.json`) and exercise:
 *   - exact filters on nullable string / integer / boolean fields
 *   - range filters on nullable date-time and nullable integer fields
 *   - continued rejection of plain nullable strings (no date format) for
 *     range filters
 *   - null record values never satisfy range comparisons
 */

import assert from "node:assert/strict";
import test from "node:test";
import { executeExploreRecordBuckets } from "../operations/rs-explore-record-buckets/index.ts";
import { buildExploreRecordBucketsDeps } from "../server/explore-timeline-substrate.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import type { DashboardDataSource } from "../vendor/operator-ui/src/lib/data-source.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { startServer } from "../server/index.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

const TEST_DCR_INITIAL_ACCESS_TOKEN = "pdpp-reference-test-initial-access-token";

// startServer is imported from checkJs:false JS; TS infers its return's
// asServer/rsServer structurally to a union including an http2-secure
// listener variant genuinely missing closeAllConnections, even though
// these opts never request TLS. Overriding just those two members on the
// real inferred return type keeps enough structural overlap for a legal
// single-hop cast.
interface CloseableServer {
  close: (callback?: (err?: Error) => void) => unknown;
  closeAllConnections: () => void;
}

type StartedServer = Awaited<ReturnType<typeof startServer>> & {
  asServer: CloseableServer;
  rsServer: CloseableServer;
};

interface Harness {
  asUrl: string;
  rsUrl: string;
  server: StartedServer;
}

interface NullableFiltersManifest {
  connector_id: string;
}

interface RecordListResponse {
  data: Array<{ id: string }>;
  error?: { code: string };
}

async function closeServer(server: StartedServer): Promise<void> {
  server.asServer.closeAllConnections();
  server.rsServer.closeAllConnections();
  await Promise.allSettled([
    new Promise((r) => server.asServer.close(r)),
    new Promise((r) => server.rsServer.close(r)),
  ]);
}

async function fetchJson(url: string, opts: RequestInit = {}): Promise<{ body: unknown; status: number }> {
  const resp = await fetch(url, opts);
  const text = await resp.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { body, status: resp.status };
}

async function issueOwnerToken(asUrl: string, subjectId = "owner_local"): Promise<string> {
  const clientId = "pdpp_cli";
  const { body: deviceBody } = await fetchJson(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: clientId }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const device = deviceBody as { device_code: string; user_code: string };
  await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ subject_id: subjectId, user_code: device.user_code }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: clientId,
      device_code: device.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  return (tokenBody as { access_token: string }).access_token;
}

async function registerManifest(asUrl: string, manifest: NullableFiltersManifest): Promise<void> {
  const resp = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(resp.status, 201, `register ${manifest.connector_id}: ${await resp.text()}`);
}

async function seedStream(
  rsUrl: string,
  ownerToken: string,
  connectorId: string,
  stream: string,
  records: Record<string, unknown>[],
  emittedAtKey: string
): Promise<void> {
  const lines = records
    .map((record) =>
      JSON.stringify({
        data: record,
        emitted_at: record[emittedAtKey] || record.emitted_at || new Date().toISOString(),
        key: record.id,
      })
    )
    .join("\n");
  const resp = await fetch(
    `${rsUrl}/v1/ingest/${encodeURIComponent(stream)}?connector_id=${encodeURIComponent(connectorId)}`,
    {
      body: lines,
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/x-ndjson",
      },
      method: "POST",
    }
  );
  assert.equal(resp.status, 200, `ingest ${stream}`);
}

async function withHarness(fn: (harness: Harness) => Promise<void>, databaseUrl?: string | null): Promise<void> {
  // opts here never requests TLS, so app.listen() always returns a plain
  // http.Server at runtime; see the StartedServer comment above.
  const server = (await startServer({
    asPort: 0,
    ...(databaseUrl && { databaseUrl, storageBackend: "postgres" as const }),
    dbPath: ":memory:",
    dynamicClientRegistrationInitialAccessTokens: [TEST_DCR_INITIAL_ACCESS_TOKEN],
    quiet: true,
    rsPort: 0,
  })) as StartedServer;
  try {
    await fn({
      asUrl: `http://localhost:${server.asPort}`,
      rsUrl: `http://localhost:${server.rsPort}`,
      server,
    });
  } finally {
    await closeServer(server);
  }
}

// One manifest covers every filter case — all scalar shapes + a non-null
// cursor field so pagination itself never blocks these filter tests.
function nullableFiltersManifest() {
  return withFixtureSourceDeclaration(
    {
      connector_id: "nullable-filters",
      display_name: "Nullable Filters",
      manifest_uri: "https://sources.example/nullable-filters",
      protocol_version: "0.1.0",
      runtime_requirements: { bindings: { network: { required: true } } },
      streams: [
        {
          cursor_field: "created_at",
          name: "items",
          primary_key: ["id"],
          query: {
            range_filters: {
              rating: ["gte", "lte"],
              score: ["gte", "gt", "lte", "lt"],
              updated_at: ["gte", "lt"],
              // `label` deliberately NOT declared: confirms plain nullable
              // string range filters are rejected below.
            },
          },
          schema: {
            properties: {
              // Nullable boolean — exact only.
              archived: { type: ["boolean", "null"] },
              // Ordering basis — non-null so pagination parity is trivial.
              created_at: { format: "date-time", type: "string" },
              id: { type: "string" },
              // Nullable string — used for exact filters.
              label: { type: ["string", "null"] },
              // Nullable number — exact + range.
              rating: { type: ["number", "null"] },
              // Nullable integer — exact + range.
              score: { type: ["integer", "null"] },
              // Nullable date-time — range.
              updated_at: { format: "date-time", type: ["string", "null"] },
            },
            required: ["id", "created_at"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "1.0.0",
    },
    { sourceId: "https://sources.example/nullable-filters" }
  );
}

async function seedItems(rsUrl: string, token: string, connectorId: string): Promise<void> {
  await seedStream(
    rsUrl,
    token,
    connectorId,
    "items",
    [
      {
        archived: false,
        created_at: "2026-01-01T00:00:00Z",
        id: "i1",
        label: "alpha",
        rating: 1.5,
        score: 1,
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        archived: true,
        created_at: "2026-02-01T00:00:00Z",
        id: "i2",
        label: "beta",
        rating: 4.2,
        score: 5,
        updated_at: "2026-02-01T00:00:00Z",
      },
      {
        archived: null,
        created_at: "2026-03-01T00:00:00Z",
        id: "i3",
        label: null,
        rating: null,
        score: null,
        updated_at: null,
      },
    ],
    "created_at"
  );
}

test("exact filter works on nullable string field", async () => {
  await withHarness(async ({ asUrl, rsUrl }) => {
    const manifest = nullableFiltersManifest();
    await registerManifest(asUrl, manifest);
    const token = await issueOwnerToken(asUrl);
    await seedItems(rsUrl, token, manifest.connector_id);

    const { status, body: rawBody } = await fetchJson(
      `${rsUrl}/v1/streams/items/records` +
        `?connector_id=${encodeURIComponent(manifest.connector_id)}` +
        "&filter[label]=beta",
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const body = rawBody as RecordListResponse;
    assert.equal(status, 200);
    assert.deepEqual(
      body.data.map((r) => r.id),
      ["i2"]
    );
  });
});

test("exact filter works on nullable integer and boolean fields", async () => {
  await withHarness(async ({ asUrl, rsUrl }) => {
    const manifest = nullableFiltersManifest();
    await registerManifest(asUrl, manifest);
    const token = await issueOwnerToken(asUrl);
    await seedItems(rsUrl, token, manifest.connector_id);

    const intResp = await fetchJson(
      `${rsUrl}/v1/streams/items/records` +
        `?connector_id=${encodeURIComponent(manifest.connector_id)}` +
        "&filter[score]=5",
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const intBody = intResp.body as RecordListResponse;
    assert.equal(intResp.status, 200);
    assert.deepEqual(
      intBody.data.map((r) => r.id),
      ["i2"]
    );

    const boolResp = await fetchJson(
      `${rsUrl}/v1/streams/items/records` +
        `?connector_id=${encodeURIComponent(manifest.connector_id)}` +
        "&filter[archived]=true",
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const boolBody = boolResp.body as RecordListResponse;
    assert.equal(boolResp.status, 200);
    assert.deepEqual(
      boolBody.data.map((r) => r.id),
      ["i2"]
    );
  });
});

test("range filter works on nullable date-time field", async () => {
  await withHarness(async ({ asUrl, rsUrl }) => {
    const manifest = nullableFiltersManifest();
    await registerManifest(asUrl, manifest);
    const token = await issueOwnerToken(asUrl);
    await seedItems(rsUrl, token, manifest.connector_id);

    const { status, body: rawBody } = await fetchJson(
      `${rsUrl}/v1/streams/items/records` +
        `?connector_id=${encodeURIComponent(manifest.connector_id)}` +
        "&filter[updated_at][gte]=2026-02-01T00:00:00Z",
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const body = rawBody as RecordListResponse;
    assert.equal(status, 200);
    // i2 matches; i1 is earlier; i3 has null updated_at and must not match.
    // biome-ignore lint/suspicious/useArraySortCompare: the test relies on the platform default lexical sort behavior.
    assert.deepEqual(body.data.map((r) => r.id).sort(), ["i2"]);
  });
});

test("range filter works on nullable integer field", async () => {
  await withHarness(async ({ asUrl, rsUrl }) => {
    const manifest = nullableFiltersManifest();
    await registerManifest(asUrl, manifest);
    const token = await issueOwnerToken(asUrl);
    await seedItems(rsUrl, token, manifest.connector_id);

    const { status, body: rawBody } = await fetchJson(
      `${rsUrl}/v1/streams/items/records` +
        `?connector_id=${encodeURIComponent(manifest.connector_id)}` +
        "&filter[score][gte]=2",
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const body = rawBody as RecordListResponse;
    assert.equal(status, 200);
    // i2 (score=5) matches; i1 (score=1) excluded; i3 (null) excluded.
    // biome-ignore lint/suspicious/useArraySortCompare: the test relies on the platform default lexical sort behavior.
    assert.deepEqual(body.data.map((r) => r.id).sort(), ["i2"]);
  });
});

test("range filter on plain nullable string (no date format) is rejected", async () => {
  await withHarness(async ({ asUrl, rsUrl }) => {
    const manifest = nullableFiltersManifest();
    await registerManifest(asUrl, manifest);
    const token = await issueOwnerToken(asUrl);
    await seedItems(rsUrl, token, manifest.connector_id);

    // `label` is `["string","null"]` with no format — range must be refused
    // even though the stream's other fields happily accept range filters.
    const { status, body: rawBody } = await fetchJson(
      `${rsUrl}/v1/streams/items/records` +
        `?connector_id=${encodeURIComponent(manifest.connector_id)}` +
        "&filter[label][gte]=alpha",
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const body = rawBody as RecordListResponse;
    assert.equal(status, 400);
    assert.ok(body.error, "expected an error envelope");
    assert.equal(body.error.code, "invalid_request");
  });
});

test("null record values never satisfy range comparisons", async () => {
  await withHarness(async ({ asUrl, rsUrl }) => {
    const manifest = nullableFiltersManifest();
    await registerManifest(asUrl, manifest);
    const token = await issueOwnerToken(asUrl);
    await seedItems(rsUrl, token, manifest.connector_id);

    // Very wide range — would sweep everything if nulls were coerced to 0 or
    // to an empty string. i3 has null `score` and must still be excluded.
    const { status, body: rawBody } = await fetchJson(
      `${rsUrl}/v1/streams/items/records` +
        `?connector_id=${encodeURIComponent(manifest.connector_id)}` +
        "&filter[score][gte]=-1000000" +
        "&filter[score][lte]=1000000",
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const body = rawBody as RecordListResponse;
    assert.equal(status, 200);
    // biome-ignore lint/suspicious/useArraySortCompare: the test relies on the platform default lexical sort behavior.
    assert.deepEqual(body.data.map((r) => r.id).sort(), ["i1", "i2"]);
  });
});

test("Explore reads calendar and instant fields through the records route with either or both bounds", async () => {
  await withHarness(async ({ asUrl, rsUrl }) => {
    // Load the actual console modules across the Node / Next TypeScript project boundary.
    const { recordFilterParams } = await import(new URL("../../apps/console/src/app/(console)/lib/record-filter-params.ts", import.meta.url).href);
    const { assembleExplorerData } = await import(new URL("../vendor/operator-ui/src/explore/explore-data-assembler.ts", import.meta.url).href) as {
      assembleExplorerData(params: object, source: DashboardDataSource, url: string, format: undefined, zone: string): Promise<{
        warnings: unknown[];
        feed: { stream: string; displayAt: string }[];
        bucketRequest: { streams: string[]; since: string; until: string; defaultRange: boolean } | null;
      }>;
    };
    const fixture = nullableFiltersManifest();
    const kinds = [
      { name: "days", field: { type: "string", format: "date" } },
      { name: "nullable", field: { type: ["string", "null"], format: "date" } },
      { name: "union", field: { anyOf: [{ type: "null" }, { type: "string", format: "date" }] } },
      { name: "times", field: { type: "string", format: "date-time" } },
    ];
    const manifest = withFixtureSourceDeclaration({
      ...fixture,
      streams: kinds.map(({ name, field }) => ({
        ...fixture.streams[0],
        name,
        consent_time_field: "observed",
        query: { range_filters: { observed: ["gte", "lt"] } },
        schema: {
          type: "object",
          properties: { created_at: { type: "string", format: "date-time" }, id: { type: "string" }, observed: field },
          required: ["id", "created_at"],
        },
      })),
    });
    await registerManifest(asUrl, manifest);
    const token = await issueOwnerToken(asUrl);
    const days = ["2026-03-07", "2026-03-08", "2026-03-09"];
    const instants = ["2026-03-08T05:30:00.000Z", "2026-03-08T06:00:00Z", "2026-03-09T05:00:00Z"];
    // More records of March 8 in Chicago: its first moment in other spellings, and its last second.
    const sameDay = ["2026-03-08T06:00:00+00:00", "2026-03-08T06:00:00.000+00:00", "2026-03-09T04:59:59Z", "2026-03-09T04:59:59.999Z",
      // Written clocks that sort outside the day, but name a moment inside it.
      "2026-03-07T23:00:00-07:00", "2026-03-09T09:59:59.000+05:00", "2026-03-08t12:00:00+00:00", "2026-03-08T12:00:00-0500", "2026-03-09T09:30:00+0530", "2026-03-07T23:00:00.000-0700"];
    // The first moment of March 9, in other spellings.
    const nextDay = ["2026-03-09T05:00:00+00:00", "2026-03-09T05:00:00.000+00:00", "2026-03-09T00:00:00-05:00", "2026-03-08T22:00:00.000-07:00", "2026-03-09T10:30:00+0530", "2026-03-08T22:00:00-0700"];
    for (const { name } of kinds) {
      await seedStream(rsUrl, token, manifest.connector_id, name, days.map((day, i) => ({
        id: String(i), created_at: instants[i], observed: name === "times" ? instants[i] : day,
      })), "created_at");
    }
    await seedStream(rsUrl, token, manifest.connector_id, "times", [...sameDay, ...nextDay].map((observed, i) => ({
      id: "edge-" + i, created_at: observed, observed,
    })), "created_at");
    const calls = new Map<string, Record<string, string>>();
    const source = {
      listConnectorManifests: async () => [manifest],
      listConnectorSummaries: async () => ({ object: "list", has_more: false, data: [{
        connection_id: "local", connector_instance_id: "local", connector_id: manifest.connector_id,
        connector_display_name: "Calendar", display_name: "Calendar", streams: kinds.map(k => k.name),
      }] }),
      getStreamMetadata: async (_: string, name: string) => ({ name, object: "stream_metadata" }),
      queryRecords: async (connector_id: string, stream: string, opts: Parameters<DashboardDataSource["queryRecords"]>[2]) => {
        const params = recordFilterParams(opts ?? {});
        calls.set(stream, params);
        const url = new URL("/v1/streams/" + stream + "/records", rsUrl);
        url.search = new URLSearchParams({ connector_id, ...params }).toString();
        const response = await fetch(url, { headers: { Authorization: "Bearer " + token } });
        if (!response.ok) throw new Error("read failed (" + response.status + "): " + await response.text());
        return response.json();
      },
    } as unknown as DashboardDataSource;
    const start = "2026-03-08T06:00:00.000Z";
    const end = "2026-03-09T05:00:00.000Z";
    for (const [since, until, expected] of [[start, end, [1]], [start, "", [1, 2]], ["", end, [0, 1]], [days[1]!, days[1]!, [1]]] as const) {
      calls.clear();
      const result = await assembleExplorerData({ connection: "local", since, until }, source, rsUrl, undefined, "America/Chicago");
      assert.deepEqual(result.warnings, []);
      const req = result.bucketRequest;
      assert.ok(req);
      const bars = await executeExploreRecordBuckets({
        granularity: "day", streams: req.streams, timeZone: "America/Chicago",
        since: req.since, until: req.until || null,
      }, buildExploreRecordBucketsDeps(personScopeFromOwnerToken({ tokenInfo: { subject_id: "owner_local" } })));
      assert.equal(bars.extent.count, result.feed.length);
      assert.deepEqual(bars.buckets.map(bar => bar.count), expected.map(i => kinds.length + [0, sameDay.length, nextDay.length][i]!));
      for (const { name } of kinds) {
        const timed = name === "times";
        assert.deepEqual(calls.get(name), {
          ...(since && { "filter[observed][gte]": timed ? start : days[1] }),
          ...(until && { "filter[observed][lt]": timed ? end : days[2] }),
        }, name);
        assert.deepEqual(result.feed.filter(row => row.stream === name).map(row => row.displayAt).sort(),
          timed
            ? expected.flatMap(i => [instants[i]!, ...[[], sameDay, nextDay][i]!]).map(value => new Date(value).toISOString()).sort()
            : expected.map(i => days[i]), name);
      }
    }
  }, configuredPostgresTestUrl);
});
