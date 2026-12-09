// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer, type RequestListener } from "node:http"
import test from "node:test"
import express from "express"
import { introspect, revokeGrant, requirePersistedGrantState } from "../server/auth.ts"
import { closeDb, getDb, initDb } from "../server/db.ts"
import {
  bootstrapPostgresSchema,
  closePostgresStorage,
  initPostgresStorage,
  postgresQuery,
} from "../server/postgres-storage.ts"
import {
  buildApplyGrantRevokeSideEffects,
  mountAsGrantRevoke,
} from "../server/routes/as-grant-revoke.ts"
import { getDefaultClientEventSubscriptionStore } from "../server/stores/client-event-subscription-store.ts"
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts"

for (const sourcePresent of [true, false])
  test(`legacy grant revocation ends access (source present: ${sourcePresent})`, async () => {
    const pg = configuredPostgresTestUrl
    initDb(":memory:")
    if (pg) {
      await initPostgresStorage({ backend: "postgres", databaseUrl: pg })
      await bootstrapPostgresSchema()
    }
    const id = `legacy_revoke_${crypto.randomUUID()}`
    const grant = JSON.parse(
      readFileSync(
        new URL(
          "./seam-spike/fixtures/pr89/legacy-grant-v01.bytes",
          import.meta.url
        ),
        "utf8"
      )
    )
    grant.grant_id = id
    const ownerToken = `owner_${crypto.randomUUID()}`
    if (!sourcePresent) delete grant.source
    const execute = async (sql: string, params: unknown[] = []) =>
      pg
        ? (
            await postgresQuery(
              sql.replaceAll(
                "?",
                (_, offset) => `$${sql.slice(0, offset).split("?").length}`
              ),
              params
            )
          ).rows
        : getDb()
            .prepare(sql)
            .all(...params)
    const write = async (sql: string, params: unknown[] = []) =>
      pg
        ? postgresQuery(
            sql.replaceAll(
              "?",
              (_, offset) => `$${sql.slice(0, offset).split("?").length}`
            ),
            params
          )
        : getDb()
            .prepare(sql)
            .run(...params)
    try {
      await write(
        "INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at) VALUES (?, 'owner', 'client', ?, 'continuous', '2026-01-01')",
        [id, JSON.stringify(grant)]
      )
      await write(
        "INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind) VALUES (?, ?, 'owner', 'client', 'client')",
        [id, id]
      )
      await write(
        "INSERT INTO tokens(token_id, subject_id, token_kind) VALUES (?, 'owner', 'owner')",
        [ownerToken]
      )
      await write(
        "INSERT INTO oauth_refresh_tokens(refresh_token_hash, family_id, generation, client_id, grant_id, subject_id, created_at) VALUES (?, ?, 0, 'client', ?, 'owner', '2026-01-01')",
        [id, id, id]
      )
      const store = getDefaultClientEventSubscriptionStore()
      await store.insertSubscription({
        authority_kind: "client_grant",
        callback_url: "https://example.invalid/hook",
        client_id: "client",
        created_at: "2026-01-01",
        disabled_at: null,
        disabled_reason: null,
        grant_id: id,
        scope_json: "{}",
        secret_hash: "hash",
        secret_text: "secret",
        status: "pending_verification",
        subject_id: "owner",
        subscription_id: id,
        updated_at: "2026-01-01",
        verification_challenge: null,
      })
      assert.throws(() =>
        requirePersistedGrantState({ grant_json: JSON.stringify(grant) })
      )
      const app = express()
      const routeApp = {
        post: (path: string, _contract: unknown, ...handlers: unknown[]) => {
          ;(app.post as (...args: unknown[]) => unknown)(path, ...handlers)
          return routeApp
        },
      }
      mountAsGrantRevoke(routeApp as Parameters<typeof mountAsGrantRevoke>[0], {
        applyGrantRevokeSideEffects: buildApplyGrantRevokeSideEffects({
          getStore: () => store,
          getDeliveryWorker: () => ({ tick: async () => {} }),
        }),
        ensureRequestId: () => "test-request",
        handleError: (res, err) => {
          ;(res as { status: (status: number) => { json: (body: unknown) => void } }).status(500).json({ error: String(err) })
        },
        // Real introspection; only its nullable grant_id becomes the route's optional one.
        introspect: async token => {
          const { grant_id: grantId, ...info } = await introspect(token)
          return grantId == null ? info : { ...info, grant_id: grantId }
        },
        pdppError: (res, status, code, message) =>
          (res as { status: (status: number) => { json: (body: unknown) => void } }).status(status).json({ code, message }),
        revokeGrant,
        setReferenceTraceId: () => {},
      })
      const server = createServer(app as unknown as RequestListener).listen(0, "127.0.0.1")
      try {
        await new Promise<void>(resolve => server.once("listening", resolve))
        const address = server.address()
        assert.ok(address && typeof address !== "string")
        const response = await fetch(
          `http://127.0.0.1:${address.port}/grants/${id}/revoke`,
          { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } }
        )
        assert.equal(response.status, 200, await response.text())
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close(error => (error ? reject(error) : resolve()))
        )
      }
      assert.equal(
        (await store.getSubscriptionById(id))?.status,
        "disabled_revoked"
      )
      assert.equal(
        (await execute("SELECT status FROM grants WHERE grant_id = ?", [id]))[0]
          ?.status,
        "revoked"
      )
      assert.ok(
        (
          await execute("SELECT revoked FROM tokens WHERE token_id = ?", [id])
        )[0]?.revoked
      )
      assert.equal(
        (
          await execute(
            "SELECT status FROM oauth_refresh_tokens WHERE grant_id = ?",
            [id]
          )
        )[0]?.status,
        "revoked"
      )
      const events = await execute(
        "SELECT event_type, data_json FROM spine_events WHERE grant_id = ?",
        [id]
      )
      assert.equal(events.length, 1)
      assert.equal(events[0]?.event_type, "grant.revoked")
      const data =
        typeof events[0]?.data_json === "string"
          ? JSON.parse(events[0].data_json)
          : events[0]?.data_json
      assert.deepEqual(data.source, grant.source ?? null)
    } finally {
      if (pg) {
        await postgresQuery(
          "DELETE FROM client_event_subscriptions WHERE grant_id = $1",
          [id]
        )
        await postgresQuery("DELETE FROM spine_events WHERE grant_id = $1", [
          id,
        ])
        await postgresQuery(
          "DELETE FROM oauth_refresh_tokens WHERE grant_id = $1",
          [id]
        )
        await postgresQuery("DELETE FROM tokens WHERE grant_id = $1", [id])
        await postgresQuery("DELETE FROM grants WHERE grant_id = $1", [id])
        await closePostgresStorage()
      }
      closeDb()
    }
  })
