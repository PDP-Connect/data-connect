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

// Remote access on a desktop install through a route the server holds itself:
// "Temporary address" (localhost.run) and "Tailscale · public address" (Funnel).
// Neither restarts the server, so its startup configuration still names only the
// console's loopback address. Each request travels relay -> Gozar gate -> console
// -> reference server. The gate keeps the Host it received, removes any
// X-Forwarded-Host and passes X-Forwarded-Proto on (gozar 0.5.11 gate.mjs). The
// console forwards that Host as x-forwarded-host from loopback.
// - localhost.run delivers `Host: <id>.app.lhr.life` and no X-Forwarded-Proto
//   (observed through a live nokey tunnel on 2026-12-08), so the console sees http.
// - Tailscale Serve/Funnel sets the outgoing Host to the client's Host, which for
//   Funnel's 8443 listener carries the port, and sets X-Forwarded-Proto: https
//   (tailscale ipn/ipnlocal/serve.go: `r.Out.Host = r.In.Host`, addProxyForwardedHeaders).
const RESOURCE_METADATA_PARAM_RE = /resource_metadata="([^"]+)"/;
type ServerOptions = NonNullable<Parameters<typeof startServer>[0]>;

interface RelayShape {
  readonly name: string;
  /** The route's published origin. */
  readonly origin: string;
  /** The URL the console's route handler sees for the request. */
  readonly consoleBase: string;
  readonly headers: Readonly<Record<string, string>>;
}
const LOCALHOST_RUN: RelayShape = {
  name: "localhost.run",
  origin: "https://fixture.app.lhr.life",
  consoleBase: "http://fixture.app.lhr.life",
  headers: {},
};
const TAILSCALE_FUNNEL: RelayShape = {
  name: "tailscale-funnel",
  origin: "https://fixture.tail0000.ts.net:8443",
  consoleBase: "http://fixture.tail0000.ts.net:8443",
  headers: { "x-forwarded-proto": "https" },
};

type DiscoveryResult = { label: string; status: number; body: string; challenge: string | null };

async function readDiscoveryThroughConsole(
  consoleBase: string,
  headers: Readonly<Record<string, string>> = {}
): Promise<DiscoveryResult[]> {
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
      new Request(`${consoleBase}/.well-known/oauth-protected-resource`, { headers }),
      { params: Promise.resolve({ path: [] }) }
    )),
    await read("MCP protected resource", await resourceGet(
      new Request(`${consoleBase}/.well-known/oauth-protected-resource/mcp`, { headers }),
      { params: Promise.resolve({ path: ["mcp"] }) }
    )),
    await read("authorization server", await authorizationGet(
      new Request(`${consoleBase}/.well-known/oauth-authorization-server`, { headers })
    )),
    await read("MCP without a token", await mcpPost(new Request(`${consoleBase}/mcp`, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "initialize", params: {} }),
      headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
      method: "POST",
    }))),
  ];
}

// Every address the four answers publish, so a test can say which origin they name.
function publishedAddresses([resource, mcpResource, authorization, mcp]: DiscoveryResult[]): string[] {
  const addresses: string[] = [];
  for (const doc of [resource, mcpResource]) {
    assert.equal(doc?.status, 200, `${doc?.label}: ${doc?.body}`);
    const metadata = JSON.parse(doc?.body ?? "{}") as { resource: string; authorization_servers: string[] };
    addresses.push(metadata.resource, ...metadata.authorization_servers);
  }
  assert.equal(authorization?.status, 200, `${authorization?.label}: ${authorization?.body}`);
  const asMetadata = JSON.parse(authorization?.body ?? "{}") as Record<string, unknown>;
  addresses.push(String(asMetadata.issuer));
  for (const [key, value] of Object.entries(asMetadata)) {
    if (key.endsWith("_endpoint") && typeof value === "string") addresses.push(value);
  }
  assert.equal(mcp?.status, 401, `${mcp?.label}: ${mcp?.body}`);
  const metadataUrl = RESOURCE_METADATA_PARAM_RE.exec(mcp?.challenge ?? "")?.[1];
  assert.ok(metadataUrl, `the MCP challenge names its metadata document: ${mcp?.challenge}`);
  addresses.push(metadataUrl);
  return addresses;
}

// A desktop-shaped server whose reachability service holds routes at `held`
// (mutable: clearing it is the route stopping).
async function withRemoteAccessDesktop(held: string[], run: () => Promise<void>): Promise<void> {
  const names = ["CONSOLE_PUBLIC_URL", "PDPP_REFERENCE_ORIGIN", "PDPP_TRUSTED_HOSTS", "AS_PUBLIC_URL", "PDPP_AS_URL", "PDPP_RS_URL"];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  // What the desktop app starts the server with: the console's loopback
  // address, and no published origin.
  process.env.CONSOLE_PUBLIC_URL = "http://127.0.0.1:7664";
  for (const name of ["PDPP_REFERENCE_ORIGIN", "PDPP_TRUSTED_HOSTS", "AS_PUBLIC_URL"]) delete process.env[name];
  const service = {
    publishedOrigins: () => held,
    reconcileAfterRestart: async () => ({ confirmed: [], unconfirmed: [] }),
  };
  const server = await startServer({
    asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true, ignoreAmbientPublicUrls: false,
    ...TEST_INTROSPECTION_SERVER_OPTS,
    reachability: { service } as unknown as NonNullable<ServerOptions["reachability"]>,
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

for (const shape of [LOCALHOST_RUN, TAILSCALE_FUNNEL]) {
  test(`with remote access on through ${shape.name}, discovery and the MCP challenge name the active address`, async () => {
    await withRemoteAccessDesktop([shape.origin], async () => {
      const results = await readDiscoveryThroughConsole(shape.consoleBase, shape.headers);
      for (const url of publishedAddresses(results)) {
        assert.equal(new URL(url).origin, shape.origin, `${url} is not the active address`);
      }
      for (const result of results) {
        assert.ok(!`${result.body} ${result.challenge ?? ""}`.includes("127.0.0.1"), `${result.label} names the loopback address`);
      }
    });
  });
}

test("with remote access on, this computer's own apps still see the loopback address", async () => {
  await withRemoteAccessDesktop([LOCALHOST_RUN.origin], async () => {
    for (const url of publishedAddresses(await readDiscoveryThroughConsole("http://127.0.0.1:7664"))) {
      assert.equal(new URL(url).origin, "http://127.0.0.1:7664", `${url} is not the loopback address`);
    }
  });
});

test("with remote access on, a host that is not the active address gets 421 and is never echoed back", async () => {
  await withRemoteAccessDesktop([LOCALHOST_RUN.origin, TAILSCALE_FUNNEL.origin], async () => {
    for (const [consoleBase, host] of [
      ["https://chosen-by-caller.example", "chosen-by-caller.example"],
      // The active host on another port, and the Funnel host without its port, are other addresses.
      ["http://fixture.app.lhr.life:8080", "fixture.app.lhr.life:8080"],
      ["http://fixture.tail0000.ts.net", "fixture.tail0000.ts.net"],
    ] as const) {
      for (const result of await readDiscoveryThroughConsole(consoleBase)) {
        assert.equal(result.status, 421, `${result.label} for ${host}: ${result.body}`);
        assert.ok(!result.body.includes(host), `${result.label} body echoes the caller's host`);
        assert.ok(!(result.challenge ?? "").includes(host), `${result.label} challenge echoes the caller's host`);
      }
    }
  });
});

test("when the route stops, its address stops counting at once", async () => {
  const held = [LOCALHOST_RUN.origin];
  await withRemoteAccessDesktop(held, async () => {
    assert.equal((await readDiscoveryThroughConsole(LOCALHOST_RUN.consoleBase))[0]?.status, 200);
    held.length = 0;
    for (const result of await readDiscoveryThroughConsole(LOCALHOST_RUN.consoleBase)) {
      assert.equal(result.status, 421, `${result.label}: ${result.body}`);
    }
  });
});
