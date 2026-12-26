// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An app gets one answer for a request this server can meet and for one it cannot, until the owner has answered. Core
 * "Authorization privacy boundary": "the AS MUST use equivalent pre-authentication status, response structure,
 * redirects, headers, and transaction-state behavior", and the refusal is that of an owner declining.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { buildPendingConsentRequestUri } from "../server/auth.ts";
import {
  closeServer,
  fetchJson,
  hostedMcpAuthorizationDetails,
  type JsonResponse,
  registerAuthCodeClient,
  registerAuthorizedSpotify,
  startOpenTestServer,
  stringField,
} from "./hosted-mcp-oauth.fixture.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Detail = Record<string, unknown>;

const post = (url: string, body: Record<string, unknown>) =>
  fetchJson(url, { body: JSON.stringify(body), headers: { "Content-Type": "application/json" }, method: "POST" });
const postForm = (url: string, body: Record<string, string>) =>
  fetchJson(url, {
    body: new URLSearchParams(body).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
const SAME_FOR_EACH_REQUEST = new Set(["expires_in", "interval", "object", "status", "token_type", "verification_uri"]);
/** What an app can compare: everything but the values that are new for each request. */
const answer = ({ body, status }: JsonResponse) => {
  const fixed = structuredClone(body);
  const error = fixed.error as Record<string, unknown> | string | undefined;
  delete (typeof error === "object" ? error : fixed).request_id;
  if (error !== undefined) return { fixed, status };
  // Of a member that is new for each request, only that it is there.
  const shown = Object.entries(fixed).map(([name, value]) => [name, SAME_FOR_EACH_REQUEST.has(name) ? value : "(new)"]);
  return { fixed: Object.fromEntries(shown) as Record<string, unknown>, status };
};

async function scenario(postgresUrl?: string) {
  const server = await startOpenTestServer(postgresUrl);
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const { client_id } = await registerAuthCodeClient(asUrl);
    const [known] = hostedMcpAuthorizationDetails(manifest) as [Detail];
    const details: Record<string, Detail> = {
      known,
      "unknown source": { ...known, source: { id: "https://sources.example/not-here", kind: "connector" } },
      "unknown stream": { ...known, streams: [{ fields: ["*"], name: "not_here" }] },
    };
    const deny = async (request_uri: string) => {
      const denied = await fetch(`${asUrl}/consent/deny`, {
        body: JSON.stringify({ request_uri }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        redirect: "manual",
      });
      const page = await denied.text();
      assert.ok(denied.status < 400, page);
    };
    const same = async (label: string, ask: (detail: Detail) => Promise<unknown>) => {
      const expected = await ask(known);
      for (const [name, detail] of Object.entries(details)) assert.deepEqual(await ask(detail), expected, `${label}: ${name}`);
      return expected as { fixed: Record<string, unknown>; status: number }[];
    };

    // Device sign-in: pending until the owner answers, then declined.
    const device = await same("device sign-in", async (detail) => {
      const started = await postForm(`${asUrl}/oauth/device_authorization`, {
        authorization_details: JSON.stringify([detail]),
        client_id,
        resource: `http://localhost:${server.rsPort}/mcp`,
      });
      const device_code = stringField(started.body, "device_code");
      const poll = () =>
        postForm(`${asUrl}/oauth/token`, { client_id, device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
      const answers = [answer(started), answer(await poll()), answer(await poll())];
      await deny(buildPendingConsentRequestUri(device_code));
      return [...answers, answer(await poll())];
    });
    assert.deepEqual(device.slice(1).map(({ fixed }) => fixed.error), ["authorization_pending", "slow_down", "access_denied"]);

    // A pushed request that names a package the app cannot add to, and one whose package name is malformed.
    const push = (detail: Detail, extra: Record<string, unknown> = {}) =>
      post(`${asUrl}/oauth/par`, { authorization_details: [detail], client_id, ...extra });
    const connect = async (pushed: JsonResponse) => {
      const request_uri = stringField(pushed.body, "request_uri");
      const registered = await post(`${asUrl}/agent-connect`, { client_id, request_uri });
      return { registered, request_uri };
    };
    const [linked] = await same("parent package", async (detail) => {
      const pushed = await push(detail, { parent_package_id: "gpkg_not_here" });
      return [answer(pushed), answer((await connect(pushed)).registered)];
    });
    assert.equal(linked?.status, 201);
    const [malformed] = await same("malformed parent package", async (detail) => [
      answer(await push(detail, { parent_package_id: "  " })),
    ]);
    assert.equal(malformed?.status, 400);

    // A request that names an account of the owner's, and one that names none.
    const [, named] = await same("named account", async (detail) => {
      const streams = (detail.streams as Detail[]).map((stream) => ({ ...stream, instance_ids: ["inst_not_here"] }));
      const pushed = await push({ ...detail, streams });
      return [answer(pushed), answer((await connect(pushed)).registered)];
    });
    assert.equal(named?.status, 400);
    const [, waiting, declined] = await same("no account named", async (detail) => {
      const pushed = await push(detail);
      const { registered, request_uri } = await connect(pushed);
      const poll = () => post(stringField(registered.body, "token_url"), { polling_code: registered.body.polling_code });
      const pending = answer(await poll());
      await deny(request_uri);
      return [answer(registered), pending, answer(await poll())];
    });
    assert.deepEqual([waiting?.status, declined?.status], [202, 403]);
  } finally {
    await closeServer(server);
  }
}

test("an app learns nothing of what the server holds before the owner answers, SQLite", () => scenario());
test("an app learns nothing of what the server holds before the owner answers, PostgreSQL", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, () => scenario(configuredPostgresTestUrl));
