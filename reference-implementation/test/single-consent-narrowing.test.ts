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
    const requestUri = await staged([{ name: "top_artists", view: "full" }, { name: "saved_tracks", necessity: "optional", view: "full" }]);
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
