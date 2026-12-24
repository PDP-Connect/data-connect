// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { resolveExactGrantExpiry } from "../server/hosted-mcp-grant-expiry.ts";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const HOUR_MS = 60 * 60 * 1000;

test("an exact end keeps its instant and never gains time", () => {
  assert.deepEqual(resolveExactGrantExpiry("2026-02-01T02:30:00+02:00", NOW), { expiresAt: "2026-02-01T00:30:00.000Z" });
  assert.deepEqual(resolveExactGrantExpiry("2026-02-01T00:00:00.9999Z", NOW), { expiresAt: "2026-02-01T00:00:00.999Z" });
});

test("an exact end that is past, too far away, or not an instant is refused", () => {
  for (const value of [
    undefined,
    null,
    42,
    "",
    "90d",
    "2026-02-01",
    "2026-02-30T00:00:00Z",
    "2025-12-31T23:59:59Z",
    "2026-01-01T00:00:00Z",
    "2035-01-01T00:00:00Z",
    "2026-02-01T00:00:00",
    "2026-02-01T24:00:00Z",
    "2026-02-01T00:00:00+24:00",
  ]) {
    assert.ok("error" in resolveExactGrantExpiry(value, NOW), String(value));
  }
});

type Json = Record<string, unknown>;

async function post(url: string, body: Json): Promise<{ body: Json; status: number }> {
  const response = await fetch(url, {
    body: JSON.stringify(body),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  return { body: (await response.json()) as Json, status: response.status };
}

test("the owner's end is on the review, the grant and nothing later", async (t) => {
  const manifest = JSON.parse(
    readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")
  ) as Json & { connector_id: string };
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  });
  t.after(async () => {
    server.asServer.closeAllConnections?.();
    server.rsServer.closeAllConnections?.();
    await Promise.all([server.asServer, server.rsServer].map((each) => new Promise((resolve) => each.close(resolve))));
  });
  const as = `http://localhost:${server.asPort}`;
  assert.equal((await post(`${as}/connectors`, manifest)).status, 201);
  const at = new Date().toISOString();
  await createSqliteConnectorInstanceStore().upsert({
    connectorId: String(canonicalConnectorKey(manifest.connector_id)),
    connectorInstanceId: "cin_owner_chosen_end",
    createdAt: at,
    displayName: "Owner chosen end",
    ownerSubjectId: "owner_local",
    sourceBinding: { account_hint: "owner-end@example.com" },
    sourceBindingKey: "owner-end@example.com",
    sourceKind: "account",
    status: "active",
    updatedAt: at,
  });

  const staged = async (accessMode: string) => {
    const result = await post(`${as}/oauth/par`, {
      authorization_details: [
        {
          access_mode: accessMode,
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: "Owner chosen end",
          source: { id: manifest.connector_id, kind: "connector" },
          streams: [{ name: "top_artists", view: "basic" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: "concert_recommendation_app",
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return { request_uri: result.body.request_uri, subject_id: "owner_local" };
  };
  const inHours = (hours: number) => new Date(Date.now() + hours * HOUR_MS).toISOString();
  const reviewedEnd = (body: Json) => (body.approval_review as Json).expires_at;

  await t.test("a continuous grant ends when the owner said", async () => {
    const request = await staged("continuous");
    const first = await post(`${as}/consent/review`, { ...request, expires_at: inHours(72) });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const end = inHours(48);
    const review = await post(`${as}/consent/review`, { ...request, expires_at: end });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.equal(reviewedEnd(review.body), end);
    const stale = await post(`${as}/consent/approve`, {
      approval_review_revision: first.body.approval_review_revision,
      confirm_reviewed_decision: "1",
      request_uri: request.request_uri,
    });
    assert.ok(stale.status >= 400, "the review the owner replaced cannot be approved");
    const approved = await post(`${as}/consent/approve`, {
      approval_review_revision: review.body.approval_review_revision,
      confirm_reviewed_decision: "1",
      request_uri: request.request_uri,
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal((approved.body.grant as Json).expires_at, end);
  });

  await t.test("a single-use grant can end sooner than its fixed end, not later", async () => {
    const sooner = inHours(1);
    const early = await post(`${as}/consent/review`, { ...(await staged("single_use")), expires_at: sooner });
    assert.equal(reviewedEnd(early.body), sooner);
    const late = await post(`${as}/consent/review`, { ...(await staged("single_use")), expires_at: inHours(200) });
    assert.ok(String(reviewedEnd(late.body)) <= inHours(24));
  });

  await t.test("an end that is not usable is refused and nothing is reviewed", async () => {
    const request = await staged("continuous");
    const refused = await post(`${as}/consent/review`, { ...request, expires_at: "2020-01-01T00:00:00Z" });
    assert.equal(refused.status, 400);
    const review = await post(`${as}/consent/review`, request);
    assert.equal(reviewedEnd(review.body), null);
  });
});
