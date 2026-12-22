// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { approvalNarrowNote, approvalNeedsType, approvalReviewNote } from "@pdpp/display";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

type Json = Record<string, unknown>;

async function post(url: string, body: Json): Promise<{ body: Json; status: number }> {
  const response = await fetch(url, {
    body: JSON.stringify(body),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  return { body: (await response.json()) as Json, status: response.status };
}

const fieldsOf = (stream: string) => `narrow_fields_0__${Buffer.from(stream, "utf8").toString("base64url")}`;
const inputs = (html: string, name: string) => [...html.matchAll(/<input[^>]*>/g)].map(([tag]) => tag).filter((tag) => tag.includes(`name="${name}"`));

test("the page for a request from one source lets the owner share less", async (t) => {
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
    connectorInstanceId: "cin_single_narrowing",
    createdAt: at,
    displayName: "Single narrowing",
    ownerSubjectId: "owner_local",
    sourceBinding: { account_hint: "narrowing@example.com" },
    sourceBindingKey: "narrowing@example.com",
    sourceKind: "account",
    status: "active",
    updatedAt: at,
  });

  const staged = async (streams: Json[]) => {
    const result = await post(`${as}/oauth/par`, {
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: "Single narrowing",
          source: { id: manifest.connector_id, kind: "connector" },
          streams,
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: "concert_recommendation_app",
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return String(result.body.request_uri);
  };
  const page = async (requestUri: string) =>
    (await fetch(`${as}/consent?request_uri=${encodeURIComponent(requestUri)}`, { headers: { Accept: "text/html" } })).text();
  const reviewed = (body: Json) => (body.approval_review as { resolved_streams: { fields?: string[]; name: string }[] }).resolved_streams;

  await t.test("an optional type can be unticked and a needed one cannot", async () => {
    const requestUri = await staged([{ name: "top_artists", necessity: "required", view: "full" }, { name: "saved_tracks", view: "full" }]);
    const html = await page(requestUri);
    assert.ok(html.includes(approvalNarrowNote));
    assert.ok(!html.includes(approvalReviewNote), "the page no longer says the request cannot be changed");
    const [needed, hidden, optional, ...rest] = inputs(html, "narrow_streams_0");
    assert.equal(rest.length, 0);
    assert.match(needed ?? "", /value="top_artists" checked disabled/);
    assert.match(hidden ?? "", /type="hidden".*value="top_artists"/);
    assert.match(optional ?? "", /value="saved_tracks" checked form="hosted-ui-request-allow"/);

    const review = await post(`${as}/consent/review`, {
      narrow_choice_0: "1",
      narrow_streams_0: ["top_artists"],
      [fieldsOf("top_artists")]: ["id", "name"],
      request_uri: requestUri,
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.deepEqual(reviewed(review.body).map((stream) => stream.name), ["top_artists"]);
    const after = await page(requestUri);
    assert.equal(inputs(after, "narrow_streams_0").length, 0, "a reviewed request offers no choices");
  });

  await t.test("a later choice keeps what the owner chose earlier and does not mention", async () => {
    const requestUri = await staged([{ name: "top_artists", view: "full" }, { name: "saved_tracks", view: "full" }]);
    const end = new Date(Date.now() + 86_400_000).toISOString();
    const review = async (body: Json) => (await post(`${as}/consent/review`, { request_uri: requestUri, ...body })).body.approval_review as {
      expires_at: string | null;
      resolved_streams: { name: string }[];
    };
    assert.equal((await review({ expires_at: end, source_narrowing: {} })).expires_at, end);
    const less = { source_narrowing: { 0: { declined_streams: ["saved_tracks"] } } };
    for (const body of [less, {}, { source_narrowing: {} }]) {
      const read = await review(body);
      assert.equal(read.expires_at, end);
      assert.deepEqual(read.resolved_streams.map((stream) => stream.name), ["top_artists"]);
    }
    const sooner = new Date(Date.now() + 3_600_000).toISOString();
    const ended = await review({ expires_at: sooner });
    assert.equal(ended.expires_at, sooner);
    assert.deepEqual(ended.resolved_streams.map((stream) => stream.name), ["top_artists"]);
  });

  await t.test("a later review with a smaller choice replaces the earlier review", async () => {
    const requestUri = await staged([{ name: "top_artists", view: "full" }, { name: "saved_tracks", necessity: "optional", view: "full" }]);
    const whole = await post(`${as}/consent/review`, { request_uri: requestUri });
    assert.deepEqual(reviewed(whole.body).map((stream) => stream.name), ["top_artists", "saved_tracks"]);
    const less = await post(`${as}/consent/review`, {
      request_uri: requestUri,
      source_narrowing: { 0: { declined_streams: ["saved_tracks"], fields: { top_artists: ["id", "name"] } } },
    });
    assert.equal(less.status, 200, JSON.stringify(less.body));
    assert.deepEqual(reviewed(less.body).map((stream) => stream.name), ["top_artists"]);
    assert.notEqual(less.body.approval_review_revision, whole.body.approval_review_revision);

    const again = await post(`${as}/consent/review`, { request_uri: requestUri });
    assert.equal(again.body.approval_review_revision, less.body.approval_review_revision, "a call with no choice reads the review as it stands");

    const approve = (revision: unknown) =>
      post(`${as}/consent/approve`, { approval_review_revision: revision, confirm_reviewed_decision: "true", request_uri: requestUri });
    const stale = await approve(whole.body.approval_review_revision);
    assert.ok(stale.status >= 400, "the review the owner replaced cannot be approved");
    const approved = await approve(less.body.approval_review_revision);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.deepEqual((approved.body.grant as { streams: { name: string }[] }).streams.map((stream) => stream.name), ["top_artists"]);
  });

  await t.test("nothing ticked is refused, never read as everything asked for", async () => {
    const requestUri = await staged([
      { name: "top_artists", necessity: "optional", view: "full" },
      { name: "saved_tracks", necessity: "optional", view: "full" },
    ]);
    const review = await post(`${as}/consent/review`, { narrow_choice_0: "1", request_uri: requestUri });
    assert.equal(review.status, 400);
    assert.ok(JSON.stringify(review.body).includes(approvalNeedsType));
  });
});
