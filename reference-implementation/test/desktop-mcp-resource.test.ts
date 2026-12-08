// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";

test("desktop console proxies the configured MCP resource address", async () => {
  const routePath = "../../apps/console/src/app/well-known/oauth-protected-resource/[[...path]]/route.ts";
  const { GET } = await import(routePath);
  const saved = { ...process.env };
  try {
    const endpointPath = "../../apps/console/src/app/(console)/connect/remote-access.ts";
    const { mcpEndpoint } = await import(endpointPath);
    for (const [consoleUrl, publicOrigin] of [
      ["http://127.0.0.1:7664", undefined],
      ["http://127.0.0.1:7664/", undefined],
      ["http://127.0.0.1:7664/app", undefined],
      ["http://127.0.0.1:7664", "http://127.0.0.1:7665"],
      ["http://127.0.0.1:7664", "https://example.test"],
    ] as const) {
      process.env.CONSOLE_PUBLIC_URL = consoleUrl;
      if (publicOrigin) process.env.PDPP_REFERENCE_ORIGIN = publicOrigin;
      else delete process.env.PDPP_REFERENCE_ORIGIN;
      const server = await startServer({ asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true, ignoreAmbientPublicUrls: false, ...TEST_INTROSPECTION_SERVER_OPTS });
      try {
        process.env.PDPP_RS_URL = `http://127.0.0.1:${server.rsPort}`;
        const shownOrigin = new URL(publicOrigin ?? consoleUrl).origin;
        const response = await GET(new Request(`${shownOrigin}/.well-known/oauth-protected-resource/mcp`), { params: Promise.resolve({ path: ["mcp"] }) });
        assert.equal(response.status, 200);
        const metadata = await response.json() as { resource: string; authorization_servers: string[] };
        assert.equal(metadata.resource, mcpEndpoint(publicOrigin ?? consoleUrl));
        assert.deepEqual(metadata.authorization_servers, [shownOrigin]);
        if (!publicOrigin || new URL(publicOrigin).protocol === "http:") {
          const diagnosticsResponse = await fetch(`http://127.0.0.1:${server.asPort}/_ref/deployment`);
          assert.equal(diagnosticsResponse.status, 200);
          const diagnostics = await diagnosticsResponse.json() as { mcp_resource: string | null };
          assert.equal(diagnostics.mcp_resource, metadata.resource);
        }
      } finally {
        await closeTestServer(server);
      }
    }
  } finally {
    for (const name of ["CONSOLE_PUBLIC_URL", "PDPP_REFERENCE_ORIGIN", "PDPP_RS_URL"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test("a configured authorization server wins over the desktop console URL", async () => {
  const saved = { ...process.env };
  process.env.CONSOLE_PUBLIC_URL = "http://127.0.0.1:7664";
  process.env.AS_PUBLIC_URL = "https://auth.example.com";
  delete process.env.PDPP_REFERENCE_ORIGIN;
  const server = await startServer({ asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true, ignoreAmbientPublicUrls: false, ...TEST_INTROSPECTION_SERVER_OPTS });
  try {
    const response = await fetch(`http://127.0.0.1:${server.asPort}/.well-known/oauth-authorization-server`);
    assert.equal(response.status, 200);
    const metadata = await response.json() as { issuer: string };
    assert.equal(metadata.issuer, "https://auth.example.com");
  } finally {
    await closeTestServer(server);
    for (const name of ["CONSOLE_PUBLIC_URL", "PDPP_REFERENCE_ORIGIN", "AS_PUBLIC_URL"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

// Remote access on a desktop install: the relay delivers each request to the
// console, which forwards it to the reference server from loopback with the
// public host. The active address lives in the reachability service the host
// injects, never in the startup environment, so this stands in for a service
// holding a route at RELAY_ORIGIN and nothing else.
const RELAY_ORIGIN = "https://relay.example";
const RESOURCE_METADATA_PARAM_RE = /resource_metadata="([^"]+)"/;
type ServerOptions = NonNullable<Parameters<typeof startServer>[0]>;

function relayReachability(activeOrigin: string): NonNullable<ServerOptions["reachability"]> {
  const activeHost = new URL(activeOrigin).host;
  const service = {
    approvesChallengeAuthority: (authority: string) => authority === activeHost,
    reconcileAfterRestart: async () => ({ confirmed: [], unconfirmed: [] }),
  };
  return { service } as unknown as NonNullable<ServerOptions["reachability"]>;
}

type DiscoveryResult = { label: string; status: number; body: string; challenge: string | null };

async function readDiscoveryThroughConsole(publicOrigin: string): Promise<DiscoveryResult[]> {
  const resourceRoute = "../../apps/console/src/app/well-known/oauth-protected-resource/[[...path]]/route.ts";
  const authorizationRoute = "../../apps/console/src/app/well-known/oauth-authorization-server/route.ts";
  const mcpRoute = "../../apps/console/src/app/mcp/route.ts";
  const { GET: resourceGet } = await import(resourceRoute);
  const { GET: authorizationGet } = await import(authorizationRoute);
  const { POST: mcpPost } = await import(mcpRoute);
  const read = async (label: string, response: Response): Promise<DiscoveryResult> => ({
    label,
    status: response.status,
    body: await response.text(),
    challenge: response.headers.get("www-authenticate"),
  });
  return [
    await read("protected resource", await resourceGet(
      new Request(`${publicOrigin}/.well-known/oauth-protected-resource`),
      { params: Promise.resolve({ path: [] }) }
    )),
    await read("MCP protected resource", await resourceGet(
      new Request(`${publicOrigin}/.well-known/oauth-protected-resource/mcp`),
      { params: Promise.resolve({ path: ["mcp"] }) }
    )),
    await read("authorization server", await authorizationGet(
      new Request(`${publicOrigin}/.well-known/oauth-authorization-server`)
    )),
    await read("MCP without a token", await mcpPost(new Request(`${publicOrigin}/mcp`, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "initialize", params: {} }),
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      method: "POST",
    }))),
  ];
}

async function withRemoteAccessDesktop(run: () => Promise<void>): Promise<void> {
  const names = ["CONSOLE_PUBLIC_URL", "PDPP_REFERENCE_ORIGIN", "PDPP_TRUSTED_HOSTS", "AS_PUBLIC_URL", "PDPP_AS_URL", "PDPP_RS_URL"];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  // What the desktop app starts the server with: the console's loopback
  // address, and no published origin.
  process.env.CONSOLE_PUBLIC_URL = "http://127.0.0.1:7664";
  for (const name of ["PDPP_REFERENCE_ORIGIN", "PDPP_TRUSTED_HOSTS", "AS_PUBLIC_URL"]) delete process.env[name];
  const server = await startServer({
    asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true, ignoreAmbientPublicUrls: false,
    ...TEST_INTROSPECTION_SERVER_OPTS,
    reachability: relayReachability(RELAY_ORIGIN),
  });
  try {
    process.env.PDPP_AS_URL = `http://127.0.0.1:${server.asPort}`;
    process.env.PDPP_RS_URL = `http://127.0.0.1:${server.rsPort}`;
    await run();
  } finally {
    await closeTestServer(server);
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

test("with remote access on, discovery and the MCP challenge name the active address", async () => {
  await withRemoteAccessDesktop(async () => {
    const [resource, mcpResource, authorization, mcp] = await readDiscoveryThroughConsole(RELAY_ORIGIN);
    const origins: string[] = [];
    for (const doc of [resource, mcpResource]) {
      assert.equal(doc?.status, 200, `${doc?.label}: ${doc?.body}`);
      const metadata = JSON.parse(doc?.body ?? "{}") as { resource: string; authorization_servers: string[] };
      origins.push(metadata.resource, ...metadata.authorization_servers);
    }
    assert.equal(authorization?.status, 200, `${authorization?.label}: ${authorization?.body}`);
    const asMetadata = JSON.parse(authorization?.body ?? "{}") as Record<string, unknown>;
    origins.push(String(asMetadata.issuer));
    for (const [key, value] of Object.entries(asMetadata)) {
      if (key.endsWith("_endpoint") && typeof value === "string") origins.push(value);
    }
    assert.equal(mcp?.status, 401, `${mcp?.label}: ${mcp?.body}`);
    const metadataUrl = RESOURCE_METADATA_PARAM_RE.exec(mcp?.challenge ?? "")?.[1];
    assert.ok(metadataUrl, `the MCP challenge names its metadata document: ${mcp?.challenge}`);
    origins.push(metadataUrl);
    for (const url of origins) {
      assert.equal(new URL(url).origin, RELAY_ORIGIN, `${url} is not the active address`);
    }
  });
});

test("with remote access on, a host that is not the active address is never echoed back", async () => {
  await withRemoteAccessDesktop(async () => {
    for (const result of await readDiscoveryThroughConsole("https://chosen-by-caller.example")) {
      assert.ok(!result.body.includes("chosen-by-caller.example"), `${result.label} body echoes the caller's host`);
      assert.ok(!(result.challenge ?? "").includes("chosen-by-caller.example"), `${result.label} challenge echoes the caller's host`);
    }
  });
});
