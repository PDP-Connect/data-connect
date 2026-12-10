// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The server's own resource address has one source: `server/trusted-resource.ts`,
 * fed by configuration and the bound loopback listener. These tests pin that the
 * three places that need it (the authorization server's `resource` check, the
 * protected-resource metadata, and the introspected `aud` check) take it from
 * there and never from the request's Host or X-Forwarded-* headers.
 */

import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";

interface JsonObject {
  [key: string]: unknown;
}

const REFERENCE_ORIGIN_REQUIRED = /PDPP_REFERENCE_ORIGIN/;

async function fetchJson(url: string, init: RequestInit = {}): Promise<{ status: number; body: JsonObject }> {
  const resp = await fetch(url, init);
  return { body: (await resp.json()) as JsonObject, status: resp.status };
}

// `fetch` forbids overriding Host, so spoofed Host values go through node:http.
function getWithHost(url: string, host: string): Promise<{ status: number; body: JsonObject }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        headers: { host },
        hostname: target.hostname,
        method: "GET",
        path: `${target.pathname}${target.search}`,
        port: target.port,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({ body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject, status: res.statusCode ?? 0 });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

const SPOOFED = { "x-forwarded-host": "laptop-dev.example", "x-forwarded-proto": "https" };

async function issueOwnerToken(asUrl: string): Promise<string> {
  const { body: device } = await fetchJson(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: "pdpp_cli" }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const approve = await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ user_code: String(device.user_code) }).toString(),
    headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(approve.status, 200);
  const { body } = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: "pdpp_cli",
      device_code: String(device.device_code),
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  return String(body.access_token);
}

test("a configured loopback resource is not rebased by a trusted forwarded host", async () => {
  const configured = "http://localhost:3000";
  const server = await startServer({
    asPort: 0,
    asPublicUrl: configured,
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: true,
    quiet: true,
    referenceMode: "composed",
    referenceOrigin: configured,
    rsPort: 0,
    rsPublicUrl: configured,
    trustedMetadataHosts: "laptop-dev.example",
    trustedProxies: "127.0.0.1",
  });
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const rs = await fetchJson(`${rsUrl}/.well-known/oauth-protected-resource`, { headers: SPOOFED });
    assert.equal(rs.status, 200);
    assert.equal(rs.body.resource, configured);

    const mcp = await fetchJson(`${rsUrl}/.well-known/oauth-protected-resource/mcp`, { headers: SPOOFED });
    assert.equal(mcp.status, 200);
    assert.equal(mcp.body.resource, `${configured}/mcp`);
  } finally {
    await closeTestServer(server);
  }
});

test("with no configured URL the published resource is the bound loopback address, whatever Host says", async () => {
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: true,
    quiet: true,
    rsPort: 0,
  });
  const rsUrl = `http://localhost:${server.rsPort}`;
  const expected = rsUrl;
  try {
    const plain = await fetchJson(`${rsUrl}/.well-known/oauth-protected-resource`);
    assert.equal(plain.body.resource, expected);

    // A private-LAN Host passes the host-allowlist guard. With no configured public address there is no
    // authorization server address to publish for it, so discovery answers 503 and the Host never becomes the resource.
    const lanHost = `192.168.1.50:${server.rsPort}`;
    const lan = await getWithHost(`${rsUrl}/.well-known/oauth-protected-resource`, lanHost);
    assert.equal(lan.status, 503);
    assert.equal(lan.body.resource, undefined);
    const lanMcp = await getWithHost(`${rsUrl}/.well-known/oauth-protected-resource/mcp`, lanHost);
    assert.equal(lanMcp.status, 503);
    assert.equal(lanMcp.body.resource, undefined);
  } finally {
    await closeTestServer(server);
  }
});

test("the authorization server accepts only the trusted MCP resource, not any /mcp URL", async () => {
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: true,
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  const post = (resource: string, headers: Record<string, string> = {}) =>
    fetchJson(`${asUrl}/oauth/device_authorization`, {
      body: new URLSearchParams({
        authorization_details: "[]",
        client_id: "unregistered-client",
        resource,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      method: "POST",
    });
  try {
    const hostile = ["https://evil.example/mcp", `${rsUrl}/other/mcp`, "https://laptop-dev.example/mcp"];
    const rejected = await Promise.all(hostile.map((resource) => post(resource, SPOOFED)));
    for (const [i, result] of rejected.entries()) {
      assert.equal(result.status, 400, String(hostile[i]));
      assert.equal(result.body.error, "invalid_target", String(hostile[i]));
    }
    // The trusted resource passes this check (it fails later, on the unknown client).
    const trusted = await post(`${rsUrl}/mcp`, SPOOFED);
    assert.notEqual(trusted.body.error, "invalid_target");
  } finally {
    await closeTestServer(server);
  }
});

test("a non-loopback listener with no configured public URL does not start", async () => {
  await assert.rejects(
    startServer({
      asPort: 0,
      bindHost: "0.0.0.0",
      dbPath: ":memory:",
      ignoreAmbientPublicUrls: true,
      quiet: true,
      rsPort: 0,
    }),
    REFERENCE_ORIGIN_REQUIRED
  );
});

test("a non-loopback listener whose configured URL is not routable rejects instead of guessing", async () => {
  // Plain http to a non-loopback host is not a trustworthy resource address.
  const configured = "http://192.168.1.5:7663";
  const server = await startServer({
    asPort: 0,
    asPublicUrl: configured,
    bindHost: "0.0.0.0",
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: true,
    quiet: true,
    referenceMode: "composed",
    referenceOrigin: configured,
    rsPort: 0,
    rsPublicUrl: configured,
  });
  const asUrl = `http://127.0.0.1:${server.asPort}`;
  const rsUrl = `http://127.0.0.1:${server.rsPort}`;
  try {
    const rs = await fetchJson(`${rsUrl}/.well-known/oauth-protected-resource`);
    assert.equal(rs.status, 503);
    const mcp = await fetchJson(`${rsUrl}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(mcp.status, 503);

    const device = await fetchJson(`${asUrl}/oauth/device_authorization`, {
      body: new URLSearchParams({
        authorization_details: "[]",
        client_id: "unregistered-client",
        resource: `${configured}/mcp`,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(device.body.error, "invalid_target");
  } finally {
    await closeTestServer(server);
  }
});

test("a non-loopback listener with a configured https URL publishes that URL only", async () => {
  const published = "https://rs.example.test";
  const server = await startServer({
    asPort: 0,
    asPublicUrl: "https://as.example.test",
    bindHost: "0.0.0.0",
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: true,
    quiet: true,
    referenceMode: "composed",
    referenceOrigin: published,
    rsPort: 0,
    rsPublicUrl: published,
    trustedMetadataHosts: "",
  });
  const rsUrl = `http://127.0.0.1:${server.rsPort}`;
  try {
    const rs = await fetchJson(`${rsUrl}/.well-known/oauth-protected-resource`);
    assert.equal(rs.status, 200);
    assert.equal(rs.body.resource, published);
    const mcp = await fetchJson(`${rsUrl}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(mcp.body.resource, `${published}/mcp`);
  } finally {
    await closeTestServer(server);
  }
});

async function streamsStatus(rsUrl: string, token: string): Promise<number> {
  const resp = await fetch(`${rsUrl}/v1/streams`, { headers: { Authorization: `Bearer ${token}` } });
  return resp.status;
}

test("the RS accepts a token only when its introspected aud is the trusted resource", async () => {
  // Rewrite the AS's introspection answer so `aud` is whatever a spoofed Host would have produced.
  let audOverride: string | null = null;
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: true,
    introspectionFetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const resp = await fetch(input, init);
      if (audOverride === null) {
        return resp;
      }
      const body = (await resp.json()) as JsonObject;
      return new Response(JSON.stringify({ ...body, aud: audOverride }), {
        headers: { "content-type": "application/json" },
        status: resp.status,
      });
    },
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const token = await issueOwnerToken(asUrl);
    assert.equal(await streamsStatus(rsUrl, token), 200);

    audOverride = `http://192.168.1.50:${server.rsPort}`;
    assert.equal(await streamsStatus(rsUrl, token), 401);
    audOverride = "https://laptop-dev.example";
    assert.equal(await streamsStatus(rsUrl, token), 401);
  } finally {
    await closeTestServer(server);
  }
});

test("with an unusable configured resource URL the AS stamps no audience and the RS accepts no token", async () => {
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ignoreAmbientPublicUrls: true,
    quiet: true,
    rsPort: 0,
    rsPublicUrl: "http://192.168.1.5:7663",
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const token = await issueOwnerToken(asUrl);
    assert.ok(token.length > 0 && token !== "undefined", "the AS should still issue a token");
    assert.equal(await streamsStatus(rsUrl, token), 401);
  } finally {
    await closeTestServer(server);
  }
});
