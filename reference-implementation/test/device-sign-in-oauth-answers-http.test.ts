// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Device sign-in answers an app as the other ways to sign in do: with the OAuth error for a malformed request, and
 * with the complete grant beside the token.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { buildPendingConsentRequestUri } from "../server/auth.ts";
import {
  closeServer,
  fetchJson,
  hostedMcpAuthorizationDetails,
  registerAuthCodeClient,
  registerAuthorizedGithub,
  registerAuthorizedSpotify,
  startOpenTestServer,
  stringField,
} from "./hosted-mcp-oauth.fixture.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const postForm = (url: string, body: Record<string, string>) =>
  fetchJson(url, {
    body: new URLSearchParams(body).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
const postJson = (url: string, body: Record<string, unknown>) =>
  fetchJson(url, {
    body: JSON.stringify(body),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });

async function scenario(postgresUrl?: string) {
  const server = await startOpenTestServer(postgresUrl);
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const spotify = hostedMcpAuthorizationDetails(await registerAuthorizedSpotify(asUrl));
    const github = hostedMcpAuthorizationDetails(await registerAuthorizedGithub(asUrl));
    const { client_id } = await registerAuthCodeClient(asUrl);
    const start = (details: unknown[]) =>
      postForm(`${asUrl}/oauth/device_authorization`, {
        authorization_details: JSON.stringify(details),
        client_id,
        resource: `http://localhost:${server.rsPort}/mcp`,
      });

    const [detail] = spotify;
    for (const malformed of [
      { ...detail, processing_permissions: ["https://pdpp.dev/processing/ai_training"] },
      { ...detail, retention: { max_duration: "P3M", on_expiry: "delete" } },
      { ...detail, streams: [{ fields: ["id"], instance_ids: ["a", "b"], name: "top_artists", resources: ["r1"] }] },
      { ...detail, type: "https://types.example/other" },
    ]) {
      const refused = await start([malformed]);
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error, "invalid_authorization_details", JSON.stringify(refused.body));
    }

    // One grant, then a token that covers one grant for each of two sources.
    for (const details of [spotify, [...spotify, ...github]]) {
      const device_code = stringField((await start(details)).body, "device_code");
      const request_uri = buildPendingConsentRequestUri(device_code);
      const review = await postJson(`${asUrl}/consent/review`, {
        request_uri,
        subject_id: "owner_local",
        ...(details.length > 1 ? { approved_source_indexes: [0, 1] } : {}),
      });
      assert.equal(review.status, 200, JSON.stringify(review.body));
      const approved = await postJson(`${asUrl}/consent/approve`, {
        approval_review_revision: review.body.approval_review_revision,
        confirm_reviewed_decision: "1",
        request_uri,
      });
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      const token = await postForm(`${asUrl}/oauth/token`, {
        client_id,
        device_code,
        grant_type: DEVICE_GRANT,
      });
      assert.equal(token.status, 200, JSON.stringify(token.body));
      const elements = token.body.authorization_details as { grant: Record<string, any>; type: string }[]; // eslint-disable-line @typescript-eslint/no-explicit-any
      assert.deepEqual(
        elements.map(({ grant, type }) => [type, grant.source.id]).sort(),
        details.map(({ source, type }) => [type, (source as { id: string }).id]).sort()
      );
      if (details.length === 1) assert.equal(elements[0]?.grant.grant_id, token.body.grant_id);
      for (const { grant } of elements) {
        assert.equal(grant.client.client_id, client_id);
        for (const stream of grant.streams) {
          assert.ok(stream.fields.length > 0, "the fields as granted, not the request's `*`");
          assert.ok(stream.instance_ids.every((id: string) => id.startsWith("inst_v1_")), "the app's own identifiers");
        }
      }
    }
  } finally {
    await closeServer(server);
  }
}

/** Core "Recovery": "A client whose tokens are disabled for lifecycle use MUST be able to recover lifecycle access". */
async function recoveryScenario(postgresUrl?: string) {
  const server = await startOpenTestServer(postgresUrl);
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const details = hostedMcpAuthorizationDetails(await registerAuthorizedSpotify(asUrl));
    const registered = await postJson(`${asUrl}/oauth/register`, {
      client_name: "Device-only app",
      grant_types: [DEVICE_GRANT],
      token_endpoint_auth_method: "none",
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const client_id = stringField(registered.body, "client_id");
    const start = async (authorization_details: unknown[]) => {
      const started = await postForm(`${asUrl}/oauth/device_authorization`, {
        authorization_details: JSON.stringify(authorization_details),
        client_id,
        resource: `http://localhost:${server.rsPort}/mcp`,
      });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      const device_code = stringField(started.body, "device_code");
      return {
        poll: (client = client_id) => postForm(`${asUrl}/oauth/token`, { client_id: client, device_code, grant_type: DEVICE_GRANT }),
        request_uri: buildPendingConsentRequestUri(device_code),
        user_code: stringField(started.body, "user_code"),
      };
    };
    const page = async (path: string, body?: Record<string, string>) => {
      const answer = await fetch(`${asUrl}${path}`, {
        headers: { Accept: "text/html" },
        redirect: "manual",
        ...(body ? { body: new URLSearchParams(body), method: "POST" } : {}),
      });
      const text = await answer.text();
      assert.equal(answer.status, 200, text);
      return text;
    };

    const signIn = await start(details);
    const review = await postJson(`${asUrl}/consent/review`, { request_uri: signIn.request_uri, subject_id: "owner_local" });
    const allowed = { approval_review_revision: review.body.approval_review_revision, confirm_reviewed_decision: "1" };
    assert.equal((await postJson(`${asUrl}/consent/approve`, { ...allowed, request_uri: signIn.request_uri })).status, 200);
    const { body: token } = await signIn.poll();
    const grant_id = stringField(token, "grant_id");
    const history = (held: unknown) => postForm(`${asUrl}/oauth/grant-lifecycle`, { grant_id, token: String(held) });
    assert.equal((await history(token.access_token)).status, 200);
    const disabled = await fetch(`${asUrl}/_ref/grants/lifecycle-token/disable`, {
      body: JSON.stringify({ client_id, grant_id }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(disabled.status, 204);
    assert.equal((await history(token.access_token)).status, 401);

    // The owner sees the grant and the device's code; Allow gives the device, once, a token for grant history only.
    const recovery = [{ grant_ids: [grant_id], type: "https://pdpp.dev/grant-lifecycle" }];
    const asked = await start(recovery);
    assert.equal((await asked.poll()).body.error, "authorization_pending");
    const shown = await page(`/consent?request_uri=${encodeURIComponent(asked.request_uri)}`);
    assert.ok(shown.includes(grant_id) && shown.includes(`shows this code: <bdi class="hosted-ui-code">${asked.user_code}</bdi>`), shown);
    assert.match(
      await page("/consent/approve", { confirm_reviewed_decision: "1", request_uri: asked.request_uri }),
      /Access to grant history restored/
    );
    const other = await registerAuthCodeClient(asUrl);
    assert.equal((await asked.poll(other.client_id)).body.error, "invalid_client");
    const recovered = await asked.poll();
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.deepEqual(Object.keys(recovered.body).sort(), ["access_token", "authorization_details", "token_type"]);
    assert.deepEqual(recovered.body.authorization_details, recovery);
    assert.equal((await asked.poll()).body.error, "invalid_grant");
    assert.equal((await history(recovered.body.access_token)).status, 200);
    const read = await fetch(`http://localhost:${server.rsPort}/v1/streams`, {
      headers: { Authorization: `Bearer ${String(recovered.body.access_token)}` },
    });
    assert.equal(read.status, 401);

    // The owner declines; and a request for a grant that is not this app's, which the owner can only decline.
    for (const [grant_ids, error] of [
      [[grant_id], "access_denied"],
      [[grant_id, "grant_unknown"], "invalid_authorization_details"],
    ] as const) {
      const refused = await start([{ ...recovery[0], grant_ids }]);
      assert.equal((await refused.poll()).body.error, "authorization_pending");
      if (error !== "access_denied") {
        const approved = await postJson(`${asUrl}/consent/approve`, { confirm_reviewed_decision: "1", request_uri: refused.request_uri });
        assert.equal(approved.status, 400);
      }
      await page("/consent/deny", { request_uri: refused.request_uri });
      const answer = await refused.poll();
      assert.deepEqual([answer.status, answer.body.error], [400, error]);
    }
  } finally {
    await closeServer(server);
  }
}

test("a device-only app gets its grant history back, SQLite", () => recoveryScenario());
test("a device-only app gets its grant history back, PostgreSQL", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, () => recoveryScenario(configuredPostgresTestUrl));
test("device sign-in gives OAuth errors and the grant, SQLite", () => scenario());
test("device sign-in gives OAuth errors and the grant, PostgreSQL", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, () => scenario(configuredPostgresTestUrl));
