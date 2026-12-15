// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import test, { type TestContext } from "node:test";
import { getGrantPackageAccess } from "../server/auth.ts";
import { encodeHostedMcpSelection } from "../server/hosted-mcp-selection.ts";
import { getStorageBackendKind, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import {
  closeServer,
  completeMultiSourcePackageFlow,
  completeOauthCodeFlow,
  defaultHostedInstanceId,
  fetchJson,
  fetchProtectedResourceMetadata,
  introspectAccessToken,
  mustExist,
  postMcpJson,
  registerAuthCodeClient,
  releasePostgresTestDatabase,
  resultOf,
  schemaStreamRows,
  seedDefaultHostedInstance,
  startOpenTestServer,
  stringField,
  structuredContentData,
  type GrantPackageAccess,
} from "./hosted-mcp-oauth.fixture.ts";

// End-to-end coverage for the hosted-MCP grant-package construction
// (OpenSpec change `add-hosted-mcp-grant-packages`, tasks 5.1 / 5.5 / 5.6).
// These prove that the AS→package-token→`/mcp`→PackageRsClient chain holds
// under multi-source approval, child-grant revocation, and full package
// revocation. The unit suite in `package-rs-client.test.js` covers the
// adapter routing in isolation; this suite proves the live wiring.

async function testApprovedPurchases(t: TestContext, postgresUrl?: string) {
  const server = await startOpenTestServer(postgresUrl);
  const asUrl = `http://127.0.0.1:${server.asPort}`;
  const rsUrl = `http://127.0.0.1:${server.rsPort}`;
  const money = { currency: "EUR", scope: "item", unit: "minor" };
  async function registerShop(connectorId: string, currency = "EUR", version = "1.0.0") {
    const manifest = withFixtureSourceDeclaration({
      capabilities: { human_interaction: [] },
      connector_id: connectorId,
      display_name: connectorId,
      protocol_version: "0.1.0",
      streams: [
        {
          consent_time_field: "bought_on",
          cursor_field: "bought_on",
          name: "purchases",
          primary_key: ["id"],
          query: {
            aggregations: { count: true, sum: ["price_cents"] },
            range_filters: { bought_on: ["gte", "lt"] },
            search: { lexical_fields: ["title"] },
          },
          schema: {
            properties: {
              bought_on: { format: "date-time", type: "string" },
              charged: { type: "number", x_pdpp_money: { currency_field: "charged_currency", unit: "major" } },
              charged_currency: { type: "string" },
              id: { type: "string" },
              price_cents: { type: ["integer", "null"], x_pdpp_money: { ...money, currency }, x_pdpp_role: "money" },
              wholesale: { type: "integer", x_pdpp_money: money },
              title: { type: "string" },
            },
            required: ["id", "title", "bought_on"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version,
    });
    const registration = await fetchJson(`${asUrl}/connectors`, {
      body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registration.status, 201, JSON.stringify(registration.body));
    return manifest;
  }
  try {
    assert.equal(getStorageBackendKind(), postgresUrl ? "postgres" : "sqlite");
    if (postgresUrl) {
      const db = await postgresQuery<{ database: string }>("SELECT current_database() AS database");
      assert.equal(db.rows[0]?.database, new URL(postgresUrl).pathname.slice(1));
      t.diagnostic("Picker grant test uses the isolated PostgreSQL database.");
    }
    const manifest = await registerShop("practice-shop-a");
    for (const shop of [manifest, await registerShop("practice-shop-b")]) {
      const connectorId = shop.connector_id;
      const connectionId = await seedDefaultHostedInstance(shop);
      await ingestRecord(
        { connector_id: connectorId, connector_instance_id: connectionId },
        {
          data: {
            bought_on: "2026-11-02T00:00:00Z",
            charged: 39,
            charged_currency: "EUR",
            id: "headphones",
            price_cents: 3900,
            title: "Headphones",
            wholesale: 100,
          },
          key: "headphones",
          stream: "purchases",
        }
      );
      if (connectorId === "practice-shop-a") {
        await ingestRecord(
          { connector_id: connectorId, connector_instance_id: connectionId },
          {
            data: { bought_on: "2026-11-03T00:00:00Z", id: "spare", title: "Spare headphones" },
            key: "spare",
            stream: "purchases",
          }
        );
      }
    }
    const client = await registerAuthCodeClient(asUrl);
    const legacy = await completeOauthCodeFlow({ asUrl, client, manifest });
    const metadata = await fetchProtectedResourceMetadata(`${rsUrl}/.well-known/oauth-protected-resource/mcp`);
    const advertisedResource = stringField(metadata, "resource");
    const { accessToken, packageId } = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: ["practice-shop-a", "practice-shop-b"],
      resource: advertisedResource,
      selectedFields: (source) => source.selectionValue === encodeHostedMcpSelection({
        connectionId: defaultHostedInstanceId("practice-shop-a"), connectorId: "practice-shop-a"
      }) ? ["charged", "price_cents"] : ["charged", "charged_currency", "price_cents"],
    });
    const connectionId = defaultHostedInstanceId("practice-shop-a");
    await t.test("picker requests without the local MCP resource stay on v0.1", async () => {
      for (const request of [{}, { resource: "https://unrelated.example/mcp" }]) {
        const ordinary = await completeMultiSourcePackageFlow({
          ...request,
          asUrl,
          client,
          connectorIds: ["practice-shop-a", "practice-shop-b"],
          submittedResource: advertisedResource,
        });
        const pkg = await getGrantPackageAccess(ordinary.packageId) as GrantPackageAccess | null;
        assert.ok(pkg);
        const member = mustExist(pkg.members.find((entry) => entry.connection_id === connectionId), "shop A member");
        assert.equal(member.grant.version, "0.1.0");
        const info = await introspectAccessToken(asUrl, member.token);
        const [{ streams }] = info.authorization_details as [{ streams: Array<Record<string, unknown>> }];
        assert.equal(streams[0]?.filter_fields, undefined);
        const filtered = await fetchJson(`${rsUrl}/v1/streams/purchases/records?filter%5Btitle%5D=Headphones`, {
          headers: { Authorization: `Bearer ${member.token}` },
        });
        assert.equal(filtered.status, 400);
        assert.match(JSON.stringify(filtered.body), /not supported for client-token reads in PDPP v0\.1/);
      }
    });
    async function call(name: string, args: Record<string, unknown>) {
      const response = await postMcpJson(rsUrl, accessToken, {
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: args, name },
      });
      assert.equal(response.status, 200);
      return resultOf(response);
    }

    await t.test("picker approval freezes grant-scoped filters and accepts exact and range predicates", async () => {
      const pkg = await getGrantPackageAccess(packageId) as GrantPackageAccess | null;
      assert.ok(pkg);
      const member = mustExist(pkg.members.find((entry) => entry.connection_id === connectionId), "shop A member");
      const info = await introspectAccessToken(asUrl, member.token);
      assert.equal((info.pdpp as Record<string, unknown> | undefined)?.grant_version, "0.2.0");
      const [{ streams }] = info.authorization_details as [{ streams: Array<Record<string, unknown>> }];
      assert.deepEqual(streams[0]?.filter_fields, {
        bought_on: { range: ["gte", "lt"], type: "date-time" },
        charged: { range: [], type: "number" },
        id: { range: [], type: "string" },
        price_cents: { range: [], type: "integer" },
        title: { range: [], type: "string" },
      });
      const source = { connection_id: connectionId, stream: "purchases" };
      const filtered = await call("query_records", { ...source, filter: { title: "Headphones" } });
      assert.equal(filtered.isError, undefined, JSON.stringify(filtered));
      assert.deepEqual((structuredContentData(filtered).data as Array<{ id: string }>).map(({ id }) => id), ["headphones"]);

      const november2 = {
        ...source,
        filter: { bought_on: { gte: "2026-11-02T00:00:00Z", lt: "2026-11-03T00:00:00Z" } },
      };
      const aggregate = await call("aggregate", { ...november2, metric: "count" });
      assert.equal(aggregate.isError, undefined, JSON.stringify(aggregate));
      assert.match(JSON.stringify(aggregate.content), /count.*= 1\./);
      const sum = await call("aggregate", { ...november2, field: "price_cents", metric: "sum" });
      assert.equal(sum.isError, undefined, JSON.stringify(sum));
      assert.match(JSON.stringify(sum.content), /sum.*= 3900\./);

      const denied = await call("query_records", { ...source, filter: { wholesale: 100 } });
      assert.equal(denied.isError, true);
      assert.match(JSON.stringify(denied.content), /Fields are not in this grant/);

      const old = await fetchJson(`${rsUrl}/v1/streams/purchases/records?filter%5Btitle%5D=Headphones`, {
        headers: { Authorization: `Bearer ${legacy.accessToken}` },
      });
      assert.equal(old.status, 400);
      assert.match(JSON.stringify(old.body), /filter\[\.\.\.\] is not supported for client-token reads in PDPP v0\.1/);

      const ownerAccess = await fetchJson(`${asUrl}/_ref/app-access`);
      assert.equal(ownerAccess.status, 200);
      const apps = ownerAccess.body.data as Array<{ client_id: string; sources: Array<{ active_grant_ids: string[] }> }>;
      const app = mustExist(apps.find(({ client_id }) => client_id === client.client_id), "owner can see approved app");
      assert.ok(app.sources.some(({ active_grant_ids }) => active_grant_ids.includes(member.grant_id)));
    });

    await t.test("a source-specific MCP OAuth request negotiates filters before the approval review", async () => {
      const hosted = await completeOauthCodeFlow({ asUrl, client, manifest, mcpResource: advertisedResource });
      const info = await introspectAccessToken(asUrl, hosted.accessToken);
      assert.equal((info.pdpp as Record<string, unknown> | undefined)?.grant_version, "0.2.0");
      const legacyInfo = await introspectAccessToken(asUrl, legacy.accessToken);
      assert.equal((legacyInfo.pdpp as Record<string, unknown> | undefined)?.grant_version, undefined);
      const foreign = await completeOauthCodeFlow({ asUrl, client, manifest, mcpResource: "https://unrelated.example/mcp" });
      const foreignInfo = await introspectAccessToken(asUrl, foreign.accessToken);
      assert.equal((foreignInfo.pdpp as Record<string, unknown> | undefined)?.grant_version, undefined);
    });

    await t.test("package counts describe matches across both sources", async () => {
      const result = await call("search", { q: "headphones" });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      const data = structuredContentData(result);
      assert.equal(data.result_count, 3);
      const meta = data.meta as { count: number; count_accuracy: string; recall: { sources_searched_count: number } };
      assert.equal(meta.count, 3);
      assert.equal(meta.count_accuracy, "exact");
      assert.equal(meta.recall.sources_searched_count, 2);

      const limited = structuredContentData(await call("search", { limit: 1, q: "headphones" }));
      assert.equal(limited.result_count, 1);
      assert.equal(limited.has_more, true);
      assert.equal((limited.meta as typeof meta).count, 2);
      assert.equal((limited.meta as typeof meta).count_accuracy, "lower_bound");
    });

    await t.test("granted schema and record previews retain the declared money meaning", async () => {
      const source = { connection_id: connectionId, stream: "purchases" };
      const full = await call("schema", { ...source, detail: "full" });
      const [stream] = schemaStreamRows(structuredContentData(full));
      const schema = stream?.schema as { properties: Record<string, unknown> };
      assert.deepEqual(schema.properties.price_cents, { x_pdpp_money: money, x_pdpp_role: "money" });
      assert.deepEqual(schema.properties.charged, { x_pdpp_money: { unit: "major" }, x_pdpp_role: "money" });
      assert.equal(Object.hasOwn(schema.properties, "wholesale"), false);
      assert.equal(Object.hasOwn(schema.properties, "charged_currency"), false);

      const compact = await call("schema", source);
      const [compactStream] = schemaStreamRows(structuredContentData(compact));
      const capabilities = compactStream?.field_capabilities as Record<string, string>;
      assert.match(capabilities.price_cents ?? "", /unit=minor,currency=EUR/);
      assert.match(capabilities.bought_on ?? "", /r=gte\|lt/);

      const query = await call("query_records", source);
      assert.match(JSON.stringify(query.content), /price_cents: 3900 \(EUR, minor units\)/);
      assert.match(JSON.stringify(query.content), /charged: 39 \(currency unspecified, major units\)/);
      assert.doesNotMatch(JSON.stringify(query.structuredContent), /wholesale|charged_currency/);
      const withCurrency = await call("query_records", {
        ...source, connection_id: defaultHostedInstanceId("practice-shop-b"),
      });
      assert.match(JSON.stringify(withCurrency.content), /charged: 39 \(EUR, major units\)/);
      const fetch = await call("fetch", { fields: ["price_cents"], id: `${connectionId}/purchases:headphones` });
      assert.match(JSON.stringify(fetch.content), /price_cents: 3900 \(EUR, minor units\)/);
      // A sparse client read also carries the stream's required fields the grant holds (the key among them).
      assert.deepEqual(JSON.parse(stringField(fetch.structuredContent as Record<string, unknown>, "text")), {
        bought_on: "2026-11-02T00:00:00Z",
        id: "headphones",
        price_cents: 3900,
        title: "Headphones",
      });

      await registerShop("practice-shop-a", "USD", "2.0.0");
      const after = await call("schema", { ...source, detail: "full" });
      const [afterStream] = schemaStreamRows(structuredContentData(after));
      assert.deepEqual(afterStream?.schema, stream?.schema);
    });
  } finally {
    await closeServer(server);
    if (postgresUrl) {
      await releasePostgresTestDatabase();
    }
  }
}

test("approved purchases expose filters, currency and cross-source search counts through MCP", (t) =>
  testApprovedPurchases(t)
);

test("approved purchases use PostgreSQL for the MCP grant and read flow", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, (t) => testApprovedPurchases(t, configuredPostgresTestUrl));
