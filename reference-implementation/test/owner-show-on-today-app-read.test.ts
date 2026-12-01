// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import test from "node:test"
import { configureNativeManifest, registerConnector } from "../server/auth.ts"
import { closeDb } from "../server/db.ts"
import { startServer } from "../server/index.ts"
import { closePostgresStorage } from "../server/postgres-storage.ts"
import { ingestRecord } from "../server/records.ts"
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts"
import { createOwnerShowOnTodayStore } from "../server/stores/owner-show-on-today-store.ts"
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts"
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts"
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts"
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts"

interface TestServer {
  asPort: number
  asServer: import("node:http").Server
  rsPort: number
  rsServer: import("node:http").Server
}

interface Backend { databaseUrl?: string; name: "postgres" | "sqlite" }
interface JsonObject { [key: string]: any }

const POSTGRES_URL = configuredPostgresTestUrl
const OWNER_ID = "owner_local"
const CLIENT_ID = "concert_recommendation_app"

function manifest(connectorKey: string): JsonObject {
  return withFixtureSourceDeclaration({
    capabilities: { human_interaction: [] },
    connector_id: connectorKey,
    connector_key: connectorKey,
    display_name: "Today preference read test",
    manifest_uri: `https://implementations.example/connectors/${connectorKey}`,
    protocol_version: "0.1.0",
    streams: [{
      name: "items",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" }, label: { type: "string" } }, required: ["id"], type: "object" },
      selection: { fields: true, resources: true },
      semantics: "mutable_state",
    }],
    version: "1.0.0",
  }, { sourceId: `https://implementations.example/connectors/${connectorKey}` })
}

function fulfillment(sourceId: string, connectorKey: string): JsonObject {
  const connector = manifest(connectorKey)
  return {
    source_declaration: {
      declaration_version: "show-on-today-app-read-v1",
      display: { name: "Today preference read test" },
      extensions: {},
      protocol_version: "0.1.0",
      publisher: { id: "https://publishers.example/pdpp-test" },
      source: { id: sourceId, kind: "connector" },
      streams: connector.streams,
    },
    storage_binding: { connector_id: connectorKey },
    streams: connector.streams,
  }
}

async function fetchJson(url: string, options: RequestInit = {}): Promise<{ body: JsonObject; status: number }> {
  const response = await fetch(url, options)
  const text = await response.text()
  return { body: text ? JSON.parse(text) as JsonObject : {}, status: response.status }
}

async function closeServer(server: TestServer | null): Promise<void> {
  if (!server) return
  server.asServer.closeAllConnections()
  server.rsServer.closeAllConnections()
  await Promise.allSettled([
    new Promise<void>(resolve => server.asServer.close(() => resolve())),
    new Promise<void>(resolve => server.rsServer.close(() => resolve())),
  ])
}

async function readAfterHiding(backend: Backend): Promise<void> {
  const suffix = `${backend.name}_${randomBytes(4).toString("hex")}`
  const connectorKey = `show_today_${suffix}`
  const connectionId = `cin_${suffix}`
  const sourceId = `https://sources.example/${suffix}`
  const connectorManifest = manifest(connectorKey)
  let server: TestServer | null = null
  try {
    server = await startServer({
      asPort: 0,
      ...(backend.databaseUrl ? { databaseUrl: backend.databaseUrl, storageBackend: "postgres" as const } : {}),
      dbPath: ":memory:",
      nativeManifest: fulfillment(sourceId, connectorKey),
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      reconcilePolyfillManifests: false,
      rsPort: 0,
      startClientEventDeliveryWorker: false,
    }) as TestServer

    await registerConnector(connectorManifest)
    const now = new Date().toISOString()
    await createRequestConnectorInstanceStore().upsert({
      connectorId: connectorKey,
      connectorInstanceId: connectionId,
      createdAt: now,
      displayName: "Today preference read test",
      ownerSubjectId: OWNER_ID,
      sourceBinding: { fixture: suffix },
      sourceBindingKey: suffix,
      sourceKind: "manual",
      status: "active",
      updatedAt: now,
    })
    const record = { data: { id: `item-${suffix}`, label: "still readable" }, key: `item-${suffix}`, stream: "items" }
    await ingestRecord({ connector_id: connectorKey, connector_instance_id: connectionId }, record)
    const preferences = createOwnerShowOnTodayStore()
    await preferences.set(OWNER_ID, connectionId, "items", false)
    await preferences.set(`${OWNER_ID}-other`, connectionId, "items", false)
    await preferences.set(OWNER_ID, connectionId, "items", true)
    assert.deepEqual(await preferences.listHidden(OWNER_ID), [])
    assert.deepEqual(await preferences.listHidden(`${OWNER_ID}-other`), [{ connectionId, stream: "items" }])
    await preferences.set(OWNER_ID, connectionId, "items", false)
    assert.deepEqual(await preferences.listHidden(OWNER_ID), [{ connectionId, stream: "items" }])

    const asUrl = `http://localhost:${server.asPort}`
    const rsUrl = `http://localhost:${server.rsPort}`
    const initiated = await fetchJson(`${asUrl}/oauth/par`, {
      body: JSON.stringify({
        authorization_details: [{
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/show_on_today_read_test",
          source: { id: sourceId, kind: "connector" },
          streams: [{ fields: ["id", "label"], name: "items" }],
          type: "https://pdpp.dev/data-access",
        }],
        client_id: CLIENT_ID,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    })
    assert.equal(initiated.status, 201, JSON.stringify(initiated.body))
    const review = await fetchJson(`${asUrl}/consent/review`, {
      body: JSON.stringify({ request_uri: initiated.body.request_uri, subject_id: OWNER_ID }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    })
    assert.equal(review.status, 200, JSON.stringify(review.body))
    const approved = await fetchJson(`${asUrl}/consent/approve`, {
      body: JSON.stringify({ approval_review_revision: review.body.approval_review_revision, request_uri: initiated.body.request_uri }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    })
    assert.equal(approved.status, 200, JSON.stringify(approved.body))

    const records = await fetchJson(`${rsUrl}/v1/streams/items/records`, {
      headers: { Authorization: `Bearer ${approved.body.token}` },
    })
    assert.equal(records.status, 200, JSON.stringify(records.body))
    assert.deepEqual(records.body.data.map((row: JsonObject) => row.data), [{ id: `item-${suffix}`, label: "still readable" }])
  } finally {
    await closeServer(server)
    configureNativeManifest(null)
    await closePostgresStorage()
    closeDb()
  }
}

test("a kind hidden from Today remains readable through an app grant on SQLite", async () => {
  await readAfterHiding({ name: "sqlite" })
})

test("a kind hidden from Today remains readable through an app grant on Postgres", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(POSTGRES_URL)
  await withTemporaryPostgresDatabase({
    closeConnections: closePostgresStorage,
    connectionString: POSTGRES_URL,
    databaseName: `pdpp_test_showtoday_${randomBytes(4).toString("hex")}_1`,
  }, databaseUrl => readAfterHiding({ databaseUrl, name: "postgres" }))
})
