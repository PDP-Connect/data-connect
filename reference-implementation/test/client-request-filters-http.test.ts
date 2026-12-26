// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import test from "node:test";
// biome-ignore lint/correctness/noUndeclaredDependencies: This integration fixture uses the SDK declared by the vendored MCP workspace.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
// biome-ignore lint/correctness/noUndeclaredDependencies: This integration fixture uses the SDK declared by the vendored MCP workspace.
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { configureNativeManifest, registerConnector } from "../server/auth.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { deleteRecord, ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { buildReadRequest } from "../vendor/cli/src/read/commands.ts";
import { createPdppMcpServer } from "../vendor/mcp-server/src/server.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

interface Body {
  approval_review_revision: string;
  data: Array<{ id: string; deleted?: boolean; data: Record<string, unknown> }>;
  error: { code: string; param: string; message: string };
  field_capabilities: Record<string, unknown>;
  filter_fields: unknown;
  grant: { version: string; streams: Array<{ filter_fields?: unknown }> };
  has_more: boolean;
  meta?: { count?: unknown; warnings?: unknown[] };
  next_changes_since: string;
  next_cursor: string;
  request_uri: string;
  token: string;
  value: number;
}

const FETCHED_AT = "2026-02-02T00:00:00Z";

function origin(server: unknown): string {
  const address = (server as { address: () => AddressInfo }).address();
  return `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`;
}

for (const backend of ["sqlite", "postgres"] as const) {
  test(`client filters over HTTP: issuance, errors, pages, metadata, aggregates and changes (${backend})`, {
    skip: backend === "postgres" && !configuredPostgresTestUrl ? "PDPP_TEST_POSTGRES_URL unset" : false,
  }, async () => {
    const native = JSON.parse(
      readFileSync(new URL("../fixtures/seed-manifests/northstar-hr.json", import.meta.url), "utf8")
    );
    const runtime = JSON.parse(
      readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")
    );
    const stream = {
      consent_time_field: "time",
      name: "filter_items",
      primary_key: ["id"],
      query: { aggregations: { count: true }, range_filters: { amount: ["gte", "lt"], time: ["gte", "lt"] } },
      schema: {
        properties: {
          amount: { type: "number" },
          fetched_at: { format: "date-time", type: "string" },
          id: { type: "string" },
          opaque: { items: { type: "string" }, type: "array" },
          secret: { type: "string" },
          status: { type: ["string", "null"] },
          time: { format: "date-time", type: "string" },
        },
        required: ["id"],
        type: "object",
      },
      selection: { fields: true, resources: true },
      semantics: "mutable_state",
    };
    runtime.connector_id = runtime.connector_key;
    runtime.streams = [stream];
    Reflect.deleteProperty(runtime, "source_declaration");
    Reflect.deleteProperty(runtime, "selection_presets");
    Reflect.deleteProperty(runtime, "profiles");
    Reflect.deleteProperty(native.source_declaration, "selection_presets");
    native.storage_binding.connector_id = runtime.connector_id;
    native.streams = [stream];
    native.source_declaration.streams = [stream];
    const instance = `cin_client_filters_${backend}`;
    const server = await startServer({
      asPort: 0,
      dbPath: ":memory:",
      nativeManifest: native,
      rsPort: 0,
      ...(backend === "postgres"
        ? { databaseUrl: configuredPostgresTestUrl ?? "", storageBackend: "postgres" as const }
        : {}),
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      reconcilePolyfillManifests: false,
      startClientEventDeliveryWorker: false,
    });
    try {
      await registerConnector(runtime);
      const now = new Date().toISOString();
      await createRequestConnectorInstanceStore().upsert({
        connectorId: runtime.connector_id,
        connectorInstanceId: instance,
        createdAt: now,
        displayName: "Filter fixture",
        ownerSubjectId: "owner_local",
        sourceBinding: { fixture: instance },
        sourceBindingKey: instance,
        sourceKind: "manual",
        status: "active",
        updatedAt: now,
      });
      const asUrl = origin(server.asServer);
      const rsUrl = origin(server.rsServer);
      async function request(url: string, token?: string, payload?: unknown) {
        const response = await fetch(url, {
          ...(payload ? { body: JSON.stringify(payload), method: "POST" } : {}),
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        });
        return { body: (await response.json()) as Body, status: response.status };
      }
      async function issue(version?: string) {
        const client = TEST_PRE_REGISTERED_PUBLIC_CLIENTS.at(-1);
        assert.ok(client);
        const initiated = await request(`${asUrl}/oauth/par`, undefined, {
          authorization_details: [
            {
              type: "https://pdpp.dev/data-access",
              ...(version ? { grant_version: version } : {}),
              access_mode: "continuous",
              purpose_code: "https://pdpp.dev/purpose/personalization",
              source: { id: native.source_declaration.source.id },
              streams: [
                {
                  fields: ["id", "status", "amount", "time", "opaque", "fetched_at"],
                  instance_ids: [instance],
                  name: stream.name,
                  time_range: { since: "2026-01-01T00:00:00Z" },
                },
              ],
            },
          ],
          client_id: client.client_id,
        });
        assert.equal(initiated.status, 201, JSON.stringify(initiated.body));
        const review = await request(`${asUrl}/consent/review`, undefined, {
          request_uri: initiated.body.request_uri,
          subject_id: "owner_local",
        });
        assert.equal(review.status, 200, JSON.stringify(review.body));
        const approved = await request(`${asUrl}/consent/approve`, undefined, {
          approval_review_revision: review.body.approval_review_revision,
          confirm_reviewed_decision: "1", request_uri: initiated.body.request_uri,
        });
        assert.equal(approved.status, 200, JSON.stringify(approved.body));
        return approved.body;
      }
      const legacy = await issue();
      const modern = await issue("0.2.0");
      assert.equal(legacy.grant.version, "0.1.0");
      assert.equal(modern.grant.version, "0.2.0");
      const base = `${rsUrl}/v1/streams/${stream.name}`;
      const legacyRead = await request(`${base}/records?filter[secret]=x`, legacy.token);
      assert.equal(legacyRead.status, 400);
      assert.equal(legacyRead.body.error.code, "invalid_request");
      const fieldsDenied = await request(`${base}/records?fields=secret&filter[absent]=x`, modern.token);
      assert.equal(fieldsDenied.status, 403, JSON.stringify(fieldsDenied.body));
      assert.equal(fieldsDenied.body.error.param, "fields");
      // Core: the refusal names exactly the requested fields the grant lacks, so it never describes the stream.
      assert.equal(fieldsDenied.body.error.message, "Fields are not in this grant: secret.");
      const legacyDenied = await request(`${base}/records?fields=secret`, legacy.token);
      assert.equal(legacyDenied.body.error.code, "field_not_granted", JSON.stringify(legacyDenied.body));
      assert.equal(legacyDenied.body.error.message, "Fields are not in this grant: secret.");
      // A well-formed name outside the grant is refused as not granted, whether or not the stream has it.
      const unknownField = await request(`${base}/records?fields=sort%3F,expand%3F`, legacy.token);
      assert.equal(unknownField.status, 403, JSON.stringify(unknownField.body));
      assert.equal(unknownField.body.error.code, "field_not_granted", JSON.stringify(unknownField.body));
      assert.equal(unknownField.body.error.message, "Fields are not in this grant: sort?, expand?.");
      const denied = await request(
        `${base}/records?filter[amount]=bad&filter[secret]=x&filter[absent]=x`,
        modern.token
      );
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error.param, "filter");
      assert.equal(denied.body.error.message, "Fields are not in this grant.");
      assert.ok(!JSON.stringify(denied.body.error).includes("secret"));
      const invalid = await request(
        `${base}/records?filter[amount][gte]=10&filter[status]=x&filter[amount][gte]=11`,
        modern.token
      );
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error.param, "filter[amount][gte]");
      const target = { connector_id: runtime.connector_id, connector_instance_id: instance };
      async function write(id: string, status: string, amount = 10, time = "2026-02-01T00:00:00Z") {
        await ingestRecord(target, { data: { amount, fetched_at: FETCHED_AT, id, status, time }, key: id, stream: stream.name });
      }
      await write("a", "active");
      await write("b", "active", 11);
      await write("c", "inactive", 12);
      await write("old", "active", 10, "2025-01-01T00:00:00Z");
      const filters = "filter[status]=active&filter[amount][gte]=10";
      const first = await request(`${base}/records?fields=id&limit=1&${filters}`, modern.token);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.has_more, true);
      assert.equal(first.body.data.length, 1);
      const [firstRecord] = first.body.data;
      assert.ok(firstRecord);
      assert.deepEqual(Object.keys(firstRecord.data), ["id"]);
      const second = await request(
        `${base}/records?fields=id&limit=1&filter[amount][gte]=10&filter[status]=active&cursor=${encodeURIComponent(first.body.next_cursor)}`,
        modern.token
      );
      assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.equal(second.body.has_more, false);
      const [secondRecord] = second.body.data;
      assert.ok(secondRecord);
      assert.notEqual(secondRecord.id, firstRecord.id);
      const rebound = await request(
        `${base}/records?fields=id&limit=1&filter[amount][gte]=1e1&filter[status]=active&cursor=${encodeURIComponent(first.body.next_cursor)}`,
        modern.token
      );
      assert.equal(rebound.status, 400);
      assert.equal(rebound.body.error.code, "invalid_cursor");
      const feed = await request(`${base}/records?fields=id&${filters}&changes_since=beginning`, modern.token);
      assert.equal(feed.status, 200, JSON.stringify(feed.body));
      assert.ok(feed.body.next_changes_since);
      const reboundChanges = await request(
        `${base}/records?fields=id&filter[status]=active&filter[amount][gte]=1e1&changes_since=${encodeURIComponent(feed.body.next_changes_since)}`,
        modern.token
      );
      assert.equal(reboundChanges.status, 400);
      assert.equal(reboundChanges.body.error.code, "invalid_cursor");
      await write("a", "inactive");
      await write("c", "active", 12);
      const delta = await request(
        `${base}/records?fields=id&filter[amount][gte]=10&filter[status]=active&changes_since=${encodeURIComponent(feed.body.next_changes_since)}`,
        modern.token
      );
      assert.equal(delta.status, 200, JSON.stringify(delta.body));
      assert.equal(delta.body.data.find((record) => record.id === "a")?.deleted, true);
      assert.deepEqual(Object.keys(delta.body.data.find((record) => record.id === "a") ?? {}).sort(), [
        "deleted",
        "id",
        "instance_id",
        "object",
        "stream",
      ]);
      assert.equal(delta.body.data.find((record) => record.id === "c")?.deleted, undefined);
      assert.ok(
        delta.body.data.some((record) => record.id === "c"),
        "entry with unchanged projection is visible"
      );
      const cliRequest = buildReadRequest(
        "query-records",
        [stream.name],
        { "filter-json": '{"status":"active","amount":{"gte":"10"}}' },
        rsUrl
      );
      const cliRead = await request(cliRequest.url, modern.token);
      assert.equal(cliRead.status, 200, JSON.stringify(cliRead.body));
      assert.deepEqual(cliRead.body.data.map((record) => record.id).sort(), ["b", "c"]);
      const metadata = await request(base, modern.token);
      assert.equal(metadata.status, 200, JSON.stringify(metadata.body));
      // The answer holds the grant's own facts only (Core 8, "Get stream metadata"); /v1/schema names the filters.
      assert.equal(metadata.body.field_capabilities, undefined);
      const { server: mcpServer } = createPdppMcpServer({ accessToken: modern.token, providerUrl: rsUrl });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "filter-fixture", version: "0.0.0" });
      try {
        await Promise.all([mcpClient.connect(clientTransport), mcpServer.connect(serverTransport)]);
        const mcpRead = await mcpClient.callTool({
          arguments: { filter: { amount: { gte: "10" }, status: "active" }, stream: stream.name },
          name: "query_records",
        });
        assert.notEqual(mcpRead.isError, true, JSON.stringify(mcpRead));
        const mcpSchema = await mcpClient.callTool({ arguments: { stream: stream.name }, name: "schema" });
        assert.notEqual(mcpSchema.isError, true, JSON.stringify(mcpSchema));
        assert.ok(JSON.stringify(mcpSchema).includes("t=number"));
      } finally {
        await mcpClient.close();
        await mcpServer.close();
      }
      const aggregate = await request(`${base}/aggregate?metric=count&${filters}`, modern.token);
      assert.equal(aggregate.status, 200, JSON.stringify(aggregate.body));
      assert.equal(aggregate.body.value, 2);
      const aggregateDenied = await request(`${base}/aggregate?metric=count&filter[secret]=x`, modern.token);
      assert.equal(aggregateDenied.status, 403);
      assert.equal(aggregateDenied.body.error.param, "filter");
      assert.ok(!JSON.stringify(aggregateDenied.body.error).includes("secret"));
      const aggregateLegacy = await request(`${base}/aggregate?metric=count&filter[status]=active`, legacy.token);
      assert.equal(aggregateLegacy.status, 400);
      // Freeze the request capability across a current declaration replacement:
      // what the source changes, adds or drops after approval does not move it.
      const replacement = structuredClone(native);
      const replacedStream = replacement.source_declaration.streams[0];
      replacedStream.schema.properties.amount = { type: "string" };
      replacedStream.schema.properties.opaque = { type: "string" };
      replacedStream.schema.properties.region = { type: "string" };
      Reflect.deleteProperty(replacedStream.schema.properties, "fetched_at");
      replacedStream.query.range_filters = { time: ["gt"] };
      replacement.streams = replacement.source_declaration.streams;
      Object.assign(native, replacement);
      configureNativeManifest(replacement);
      const after = await request(`${base}/records?${filters}`, modern.token);
      assert.equal(after.status, 200, JSON.stringify(after.body));
      assert.equal(after.body.data.length, 2);
      // The approved 0.2.0 grant persists `fetched_at`; reads must omit it with a warning
      // after the stream drops it.
      const droppedField = await request(`${base}/records?fields=id,fetched_at`, modern.token);
      assert.equal(droppedField.status, 200, JSON.stringify(droppedField.body));
      assert.deepEqual(Object.keys(droppedField.body.data[0]?.data ?? {}), ["id"]);
      assert.ok(JSON.stringify(droppedField.body.meta?.warnings).includes("fetched_at"));
      const droppedOnlyField = await request(`${base}/records?fields=fetched_at`, modern.token);
      assert.equal(droppedOnlyField.status, 200, JSON.stringify(droppedOnlyField.body));
      assert.deepEqual(droppedOnlyField.body.data[0]?.data, { id: "c" }, "only the required key member remains");
      assert.ok(JSON.stringify(droppedOnlyField.body.meta?.warnings).includes("fetched_at"));
      const defaultFields = await request(`${base}/records`, modern.token);
      assert.equal(defaultFields.status, 200, JSON.stringify(defaultFields.body));
      assert.ok(!Object.hasOwn(defaultFields.body.data[0]?.data ?? {}, "fetched_at"));
      assert.ok(JSON.stringify(defaultFields.body.meta?.warnings).includes("fetched_at"));
      // A 0.1.0 grant is enforced as issued: the field it holds is still served, by name and by default, in a list and
      // in one record, and a field it never held stays refused.
      for (const query of ["?fields=id,fetched_at", ""]) {
        // biome-ignore lint/performance/noAwaitInLoops: two reads of one server, in order.
        const kept = await request(`${base}/records${query}`, legacy.token);
        assert.equal(kept.status, 200, JSON.stringify(kept.body));
        assert.equal(kept.body.data.find(({ id }) => id === "c")?.data.fetched_at, FETCHED_AT, query);
      }
      const keptRecord = await request(`${base}/records/c?fields=id,fetched_at`, legacy.token);
      assert.equal(keptRecord.status, 200, JSON.stringify(keptRecord.body));
      assert.equal((keptRecord.body.data as unknown as Record<string, unknown>).fetched_at, FETCHED_AT);
      const neverGranted = await request(`${base}/records?fields=region`, legacy.token);
      assert.equal(neverGranted.body.error.code, "field_not_granted", JSON.stringify(neverGranted.body));
      const ungrantedField = await request(`${base}/records?fields=secret`, modern.token);
      assert.equal(ungrantedField.status, 403, JSON.stringify(ungrantedField.body));
      assert.equal(ungrantedField.body.error.code, "field_not_granted");
      const addedField = await request(`${base}/records?filter[region]=north`, modern.token);
      assert.equal(addedField.status, 403, JSON.stringify(addedField.body));
      assert.equal(addedField.body.error.code, "field_not_granted");
      const nowScalar = await request(`${base}/records?filter[opaque]=x`, modern.token);
      assert.equal(nowScalar.status, 400, JSON.stringify(nowScalar.body));
      assert.equal(nowScalar.body.error.param, "filter[opaque]");
      const addedOperator = await request(`${base}/records?filter[time][gt]=2026-01-01T00:00:00Z`, modern.token);
      assert.equal(addedOperator.status, 400, JSON.stringify(addedOperator.body));
      assert.equal(addedOperator.body.error.param, "filter[time][gt]");
      const afterMetadata = await request(base, modern.token);
      assert.deepEqual(afterMetadata.body, metadata.body);
      // Seed raw numeric JSON so both backends must avoid rounding during reads.
      const raw = '{"id":"precise","status":"active","amount":0.100000000000000001,"time":"2026-02-01T00:00:00Z"}';
      await write("precise", "active", 0.1);
      if (backend === "sqlite") {
        getDb()
          .prepare("UPDATE records SET record_json = ? WHERE connector_instance_id = ? AND record_key = ?")
          .run(raw, instance, "precise");
      } else {
        await postgresQuery(
          "UPDATE records SET record_json = $1::jsonb WHERE connector_instance_id = $2 AND record_key = $3",
          [raw, instance, "precise"]
        );
      }
      const precise = await request(`${base}/records?filter[amount]=0.100000000000000001`, modern.token);
      assert.equal(precise.status, 200, JSON.stringify(precise.body));
      assert.deepEqual(
        precise.body.data.map((record) => record.id),
        ["precise"]
      );
      const rounded = await request(`${base}/records?filter[amount]=0.1`, modern.token);
      assert.equal(rounded.status, 200);
      assert.equal(rounded.body.data.length, 0);
      const preciseAggregate = await request(
        `${base}/aggregate?metric=count&filter[amount]=0.100000000000000001`,
        modern.token
      );
      assert.equal(preciseAggregate.status, 200, JSON.stringify(preciseAggregate.body));
      assert.equal(preciseAggregate.body.value, 1);
      // Integers past 2^53 compare exactly; a float comparison would match both.
      const bigRaw = '{"id":"big","status":"active","amount":9007199254740993,"time":"2026-02-01T00:00:00Z"}';
      await write("big", "active", 0);
      if (backend === "sqlite") {
        getDb()
          .prepare("UPDATE records SET record_json = ? WHERE connector_instance_id = ? AND record_key = ?")
          .run(bigRaw, instance, "big");
      } else {
        await postgresQuery(
          "UPDATE records SET record_json = $1::jsonb WHERE connector_instance_id = $2 AND record_key = $3",
          [bigRaw, instance, "big"]
        );
      }
      const big = await request(`${base}/records?filter[amount]=9007199254740993`, modern.token);
      assert.equal(big.status, 200, JSON.stringify(big.body));
      assert.deepEqual(
        big.body.data.map((record) => record.id),
        ["big"]
      );
      const bigNeighbour = await request(`${base}/records?filter[amount]=9007199254740992`, modern.token);
      assert.equal(bigNeighbour.status, 200, JSON.stringify(bigNeighbour.body));
      assert.equal(bigNeighbour.body.data.length, 0);
      // Date-time filters compare instants: an offset spelling of the same
      // instant matches, and a sub-millisecond difference is kept.
      await write("fraction", "active", 10, "2026-02-01T00:00:00.0000001Z");
      const instants = await request(
        `${base}/records?filter[time][gte]=${encodeURIComponent("2026-02-01T01:00:00.0000001+01:00")}&filter[time][lt]=2026-02-01T00:00:00.0000002Z`,
        modern.token
      );
      assert.equal(instants.status, 200, JSON.stringify(instants.body));
      assert.deepEqual(
        instants.body.data.map((record) => record.id),
        ["fraction"]
      );
      // A selective filter must find a match that sorts past any internal read batch.
      // The second match sorts past 500 rows, so a filtered read that works in
      // batches must carry its position across a batch boundary.
      for (let index = 0; index < 600; index += 1) {
        const id = `m${String(index).padStart(3, "0")}`;
        // biome-ignore lint/performance/noAwaitInLoops: Fixture writes are sequential.
        await write(id, index === 150 || index === 550 ? "rare" : "bulk");
      }
      // Give every bulk row one sort value, so the order inside the tie, and the
      // seek past a batch boundary inside it, rest on the primary key alone.
      const tiedAt = "2026-03-01T00:00:00.000Z";
      if (backend === "sqlite") {
        getDb()
          .prepare("UPDATE records SET emitted_at = ? WHERE connector_instance_id = ? AND record_key LIKE 'm%'")
          .run(tiedAt, instance);
      } else {
        await postgresQuery(
          "UPDATE records SET emitted_at = $1 WHERE connector_instance_id = $2 AND record_key LIKE 'm%'",
          [tiedAt, instance]
        );
      }
      const selective = await request(
        `${base}/records?fields=id&limit=1&order=asc&count=exact&filter[status]=rare`,
        modern.token
      );
      assert.equal(selective.status, 200, JSON.stringify(selective.body));
      assert.deepEqual(
        selective.body.data.map((record) => record.id),
        ["m150"]
      );
      assert.equal(selective.body.has_more, true);
      assert.deepEqual(selective.body.meta?.count, { kind: "exact", value: 2 });
      const selectiveNext = await request(
        `${base}/records?fields=id&limit=1&order=asc&count=exact&filter[status]=rare&cursor=${encodeURIComponent(selective.body.next_cursor)}`,
        modern.token
      );
      assert.equal(selectiveNext.status, 200, JSON.stringify(selectiveNext.body));
      assert.deepEqual(
        selectiveNext.body.data.map((record) => record.id),
        ["m550"]
      );
      assert.equal(selectiveNext.body.has_more, false);
      // Descending order walks the same tie from the other end.
      const descending = await request(
        `${base}/records?fields=id&limit=1&order=desc&count=exact&filter[status]=rare`,
        modern.token
      );
      assert.equal(descending.status, 200, JSON.stringify(descending.body));
      assert.deepEqual(
        descending.body.data.map((record) => record.id),
        ["m550"]
      );
      assert.equal(descending.body.has_more, true);
      assert.deepEqual(descending.body.meta?.count, { kind: "exact", value: 2 });
      const descendingNext = await request(
        `${base}/records?fields=id&limit=1&order=desc&count=exact&filter[status]=rare&cursor=${encodeURIComponent(descending.body.next_cursor)}`,
        modern.token
      );
      assert.equal(descendingNext.status, 200, JSON.stringify(descendingNext.body));
      assert.deepEqual(
        descendingNext.body.data.map((record) => record.id),
        ["m150"]
      );
      assert.equal(descendingNext.body.has_more, false);
      // A source's deletion in a filtered feed is the same bare tombstone as a filter
      // exit, and deleting a record the filter never matched reports nothing.
      const beforeDeletes = await request(`${base}/records?fields=id&${filters}&changes_since=beginning`, modern.token);
      assert.equal(beforeDeletes.status, 200, JSON.stringify(beforeDeletes.body));
      assert.ok(beforeDeletes.body.data.some((record) => record.id === "b"));
      assert.ok(!beforeDeletes.body.data.some((record) => record.id === "a"));
      for (const id of ["b", "a"]) {
        await ingestRecord(target, { data: { id }, key: id, op: "delete", stream: stream.name });
      }
      const deletions = await request(
        `${base}/records?fields=id&${filters}&changes_since=${encodeURIComponent(beforeDeletes.body.next_changes_since)}`,
        modern.token
      );
      assert.equal(deletions.status, 200, JSON.stringify(deletions.body));
      assert.deepEqual(
        deletions.body.data.map((record) => record.id),
        ["b"]
      );
      assert.deepEqual(Object.keys(deletions.body.data[0] ?? {}).sort(), [
        "deleted",
        "id",
        "instance_id",
        "object",
        "stream",
      ]);
      assert.equal(deletions.body.data[0]?.deleted, true);
      // The owner's deletion erases the record's values, so a feed whose filter names one of them can no longer say
      // whether it held the record: its token has expired, and it starts again without the record.
      await write("b", "active", 11);
      const beforeErasure = await request(`${base}/records?fields=id&${filters}&changes_since=beginning`, modern.token);
      assert.ok(beforeErasure.body.data.some((record) => record.id === "b"));
      await deleteRecord(target, stream.name, "b");
      const expired = await request(
        `${base}/records?fields=id&${filters}&changes_since=${encodeURIComponent(beforeErasure.body.next_changes_since)}`,
        modern.token
      );
      assert.equal(expired.status, 410, JSON.stringify(expired.body));
      assert.equal(expired.body.error.code, "cursor_expired");
      const restarted = await request(`${base}/records?fields=id&${filters}&changes_since=beginning`, modern.token);
      assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
      assert.ok(!restarted.body.data.some((record) => record.id === "b"));
    } finally {
      await closeTestServer(server);
      closeDb();
      await closePostgresStorage();
    }
  });
}
