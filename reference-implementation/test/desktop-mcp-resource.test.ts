// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getGrantPackageAccess } from "../server/auth.ts";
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
  // The path ChatGPT takes after adding the connector (walk 3): its browser goes to the
  // authorization endpoint, then it calls the token and registration endpoints.
  for (const key of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
    assert.equal(typeof asMetadata[key], "string", `${authorization?.label} names its ${key}`);
  }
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

// The reachability environment the desktop app starts the server with while remote access is Off,
// which is also how it stays while the server holds a route itself. The desktop's own test pins its
// output to this same file (src-tauri/src/remote_access.rs, `reference_server_environment`), so these
// tests cannot drift from what the app really passes. A field the file leaves out is unset.
const REACHABILITY_FIELDS = ["PDPP_BIND_HOST", "PDPP_REFERENCE_ORIGIN", "PDPP_TRUSTED_HOSTS", "PDPP_TRUSTED_PROXIES"] as const;
const DESKTOP_REACHABILITY_ENV = JSON.parse(
  readFileSync(new URL("./fixtures/desktop-reachability-env.json", import.meta.url), "utf8")
) as Record<string, string>;

// Sets the desktop app's reachability environment; returns what restores the previous one.
function applyDesktopReachabilityEnv(): () => void {
  const names = [...REACHABILITY_FIELDS, "CONSOLE_PUBLIC_URL", "AS_PUBLIC_URL", "PDPP_AS_URL", "PDPP_RS_URL"];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  for (const name of REACHABILITY_FIELDS) {
    if (name in DESKTOP_REACHABILITY_ENV) process.env[name] = DESKTOP_REACHABILITY_ENV[name];
    else delete process.env[name];
  }
  // The console's loopback address, and no published origin.
  process.env.CONSOLE_PUBLIC_URL = "http://127.0.0.1:7664";
  delete process.env.AS_PUBLIC_URL;
  return () => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  };
}

// A desktop-shaped server whose reachability service holds routes at `held`
// (mutable: clearing it is the route stopping), or whose published origins are
// read from a real reachability service.
async function withRemoteAccessDesktop(
  held: string[] | (() => readonly string[]),
  run: (server: { asUrl: string; rsUrl: string }) => Promise<void>,
  options: Partial<ServerOptions> = {}
): Promise<void> {
  const restore = applyDesktopReachabilityEnv();
  const service = {
    publishedOrigins: typeof held === "function" ? held : () => held,
    mayCarryOutsideRequests: () => (typeof held === "function" ? held() : held).length > 0,
    reconcileAfterRestart: async () => ({ confirmed: [], unconfirmed: [] }),
  };
  const server = await startServer({
    asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true, ignoreAmbientPublicUrls: false,
    ...TEST_INTROSPECTION_SERVER_OPTS,
    reachability: { service } as unknown as NonNullable<ServerOptions["reachability"]>,
    ...options,
  });
  try {
    process.env.PDPP_AS_URL = `http://127.0.0.1:${server.asPort}`;
    process.env.PDPP_RS_URL = `http://127.0.0.1:${server.rsPort}`;
    await run({ asUrl: `http://127.0.0.1:${server.asPort}`, rsUrl: `http://127.0.0.1:${server.rsPort}` });
  } finally {
    await closeTestServer(server);
    restore();
  }
}

// The owner's session cookie, from signing in on this computer with the owner password.
async function ownerSession(asUrl: string, password: string): Promise<string> {
  const login = await fetch(`${asUrl}/owner/login`, {
    body: JSON.stringify({ password }), headers: { "Content-Type": "application/json" }, method: "POST", redirect: "manual",
  });
  const cookie = login.headers.getSetCookie().find(value => value.startsWith("pdpp_owner_session="))?.split(";")[0];
  assert.ok(cookie, `owner sign-in: ${login.status}`);
  return cookie;
}

// A client or proxy may name https's default port; it is the same address.
const LOCALHOST_RUN_EXPLICIT_PORT: RelayShape = {
  ...LOCALHOST_RUN,
  name: "localhost.run with an explicit :443",
  consoleBase: "http://fixture.app.lhr.life:443",
};

for (const shape of [LOCALHOST_RUN, LOCALHOST_RUN_EXPLICIT_PORT, TAILSCALE_FUNNEL]) {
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

// "Temporary address" through the reachability service itself (a fake provider in place of
// localhost.run): the route's address is a provider-chosen https host. Until the service accepts
// the start's proof, the server gives apps this computer's address; once it does, discovery, the MCP
// challenge and the address Connect offers to paste (`/_ref/server-address`) all name that host.
test("a Temporary address whose proof is accepted is what discovery, the MCP challenge and Connect's address to paste name", async (t) => {
  const { stubbedStart } = await import("./helpers/reachability-stubbed-start.ts");
  const origin = LOCALHOST_RUN.origin;
  const start = await stubbedStart(t, { origin });
  // The desktop app always has an owner password, and Connect reads this address with the owner's
  // session. While a route may carry requests from outside, the server takes no request as the owner's
  // without one, not even from this computer.
  const password = "temporary address owner password 3318";
  await withRemoteAccessDesktop(() => start.service.publishedOrigins(), async ({ asUrl }) => {
    const session = await ownerSession(asUrl, password);
    const toPaste = async () => {
      const response = await fetch(`${asUrl}/_ref/server-address`, { headers: { Accept: "application/json", Cookie: session } });
      assert.equal(response.status, 200);
      return ((await response.json()) as { mcp_resource: string | null }).mcp_resource;
    };
    assert.deepEqual(start.service.publishedOrigins(), [], "no proof yet");
    assert.equal(await toPaste(), "http://127.0.0.1:7664/mcp", "until then, Connect is given this computer's address");
    start.answer();
    assert.deepEqual(start.service.publishedOrigins(), [origin], "the service accepted the start's proof");
    assert.equal(await toPaste(), `${origin}/mcp`, "Connect offers the public address to paste");
    for (const url of publishedAddresses(await readDiscoveryThroughConsole(LOCALHOST_RUN.consoleBase, LOCALHOST_RUN.headers))) {
      assert.equal(new URL(url).origin, origin, `${url} is not the Temporary address`);
    }
  }, { ownerAuthPassword: password });
});

// The address a held route publishes and the rule for which requests come from this computer must
// agree: a request that arrives through the route is from elsewhere. Once the route's proof is
// accepted, discovery through the route names the public address (the address an app is given), and
// an owner write through the same route, with no owner session, is refused, with or without an owner
// password. With a password, the same write with the owner's session goes through. With none, the
// server takes no request as the owner's while the route may carry requests from outside, so the
// write from this computer is refused too. Requests reach the listeners the way the console relays
// them: from loopback, carrying the route's host as X-Forwarded-Host.
for (const password of [null, "held route owner password 7731"] as const) {
  test(`through a held route whose proof is accepted, discovery names the public address and an owner write with no session is refused (${password ? "owner password set" : "no owner password"})`, async (t) => {
    const { readFileSync } = await import("node:fs");
    const { canonicalConnectorKeyFromManifest } = await import("../server/connector-key.ts");
    const { stubbedStart } = await import("./helpers/reachability-stubbed-start.ts");
    const origin = LOCALHOST_RUN.origin;
    const start = await stubbedStart(t, { origin });
    start.answer();
    assert.deepEqual(start.service.publishedOrigins(), [origin], "the service accepted the start's proof");
    const spotify = JSON.parse(readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")) as Record<string, unknown>;
    const manifest = JSON.stringify({ ...spotify, connector_id: canonicalConnectorKeyFromManifest(spotify) });
    await withRemoteAccessDesktop(() => start.service.publishedOrigins(), async ({ asUrl, rsUrl }) => {
      const viaRoute = { "x-forwarded-host": new URL(origin).host, "x-forwarded-proto": "http" };
      const resource = await fetch(`${rsUrl}/.well-known/oauth-protected-resource/mcp`, { headers: viaRoute });
      assert.equal(resource.status, 200, await resource.clone().text());
      const resourceDoc = (await resource.json()) as { resource: string; authorization_servers: string[] };
      assert.equal(resourceDoc.resource, `${origin}/mcp`);
      assert.deepEqual(resourceDoc.authorization_servers, [origin]);
      const authorization = await fetch(`${asUrl}/.well-known/oauth-authorization-server`, { headers: viaRoute });
      assert.equal(authorization.status, 200, await authorization.clone().text());
      assert.equal(((await authorization.json()) as { issuer: string }).issuer, origin);
      for (const url of publishedAddresses(await readDiscoveryThroughConsole(LOCALHOST_RUN.consoleBase, LOCALHOST_RUN.headers))) {
        assert.equal(new URL(url).origin, origin, `${url} is not the route's address`);
      }

      const register = (headers: Record<string, string>) =>
        fetch(`${asUrl}/connectors`, { body: manifest, headers: { ...headers, "Content-Type": "application/json" }, method: "POST" });
      const refused = await register(viaRoute);
      const refusedBody = await refused.text();
      if (password) {
        assert.equal(refused.status, 401, refusedBody.slice(0, 200));
      } else {
        assert.equal(refused.status, 403, refusedBody.slice(0, 200));
        assert.equal((JSON.parse(refusedBody) as { error?: { code?: string } }).error?.code, "local_requests_only");
      }
      const read = await fetch(`${asUrl}/_ref/connections`, { headers: viaRoute });
      assert.ok([401, 403].includes(read.status), `an owner read through the route: ${read.status}`);
      if (password) {
        const signedIn = await register({ Cookie: await ownerSession(asUrl, password) });
        assert.equal(signedIn.status, 201, `the same write with the owner's session: ${(await signedIn.text()).slice(0, 200)}`);
      } else {
        const local = await register({});
        const localBody = await local.text();
        assert.equal(local.status, 403, `the same write from this computer while the route is held: ${localBody.slice(0, 200)}`);
        assert.equal((JSON.parse(localBody) as { error?: { code?: string } }).error?.code, "local_requests_only");
      }
    }, password ? { ownerAuthPassword: password } : {});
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
      ["http://fixture.tail0000.ts.net:443", "fixture.tail0000.ts.net"],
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

// ChatGPT's whole path through a held route: read discovery at the public
// address, sign in with the endpoints it names, redeem the code, then call
// /mcp. Requests go straight to the two listeners carrying the console's
// forwarding headers from loopback, which is how the console relays them.
//
// Token binding, by design: an access token is issued for this server's one
// protected resource. Its introspected audience is the configured (loopback)
// resource whichever address it was requested through, and both addresses
// lead to the same server, grants and data. So a token minted through the
// public address also works on loopback and the reverse, exactly as with a
// restart-based route (PDPP_REFERENCE_ORIGIN), where every caller shares one
// resource. What is bound to the address is the request: `resource` must name
// the address the request arrived for, and once the route stops its address
// answers 421 whatever token is presented.
test("through a held route, discovery, authorization-code and device sign-in, and /mcp all work end to end", async () => {
  const fixture = "./hosted-mcp-oauth.fixture.ts";
  const {
    fetchJson, hostedMcpAuthorizationDetails, mustExist, pkceChallenge, registerAuthorizedSpotify, reviewConsent, stringField,
  } = (await import(fixture)) as typeof import("./hosted-mcp-oauth.fixture.ts");
  const { buildPendingConsentRequestUri } = await import("../server/auth.ts");
  const { randomBytes } = await import("node:crypto");
  const held = [LOCALHOST_RUN.origin];
  const restore = applyDesktopReachabilityEnv();
  // A route is open only for an install whose owner chose a password: with none, the server answers owner
  // requests (authorize, approve) only from its own device, never through an address.
  const password = "held route owner password 5512";
  const server = await startServer({
    asPort: 0, rsPort: 0, dbPath: ":memory:", ownerAuthPassword: password, quiet: true, ignoreAmbientPublicUrls: false,
    ...TEST_INTROSPECTION_SERVER_OPTS,
    publishedOrigins: () => held,
  });
  const asUrl = `http://127.0.0.1:${server.asPort}`;
  const login = await fetch(`${asUrl}/owner/login`, {
    body: JSON.stringify({ password }), headers: { "Content-Type": "application/json" }, method: "POST", redirect: "manual",
  });
  const session = mustExist(
    login.headers.getSetCookie().find(cookie => cookie.startsWith("pdpp_owner_session="))?.split(";")[0],
    "owner session cookie"
  );
  const rsUrl = `http://127.0.0.1:${server.rsPort}`;
  const viaRoute = { "x-forwarded-host": new URL(LOCALHOST_RUN.origin).host, "x-forwarded-proto": "http" };
  const owner = { ...viaRoute, Cookie: session };
  // A URL the server published is served by one of the two listeners.
  const local = (url: string, listener: string) => {
    const published = new URL(url);
    assert.equal(published.origin, LOCALHOST_RUN.origin, `${url} names the route's address`);
    return `${listener}${published.pathname}${published.search}`;
  };
  const form = (fields: Record<string, string>) => ({
    body: new URLSearchParams(fields).toString(),
    headers: { ...viaRoute, "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const ownerJson = (fields: Record<string, string>) => ({
    body: JSON.stringify(fields),
    headers: { ...owner, Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const callMcp = (base: string, token: string, headers: Record<string, string>) =>
    fetch(`${base}/mcp`, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list", params: {} }),
      headers: { ...headers, Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      method: "POST",
    });
  try {
    const resourceDoc = await fetchJson(`${rsUrl}/.well-known/oauth-protected-resource/mcp`, { headers: viaRoute });
    assert.equal(resourceDoc.status, 200, JSON.stringify(resourceDoc.body));
    const resource = stringField(resourceDoc.body, "resource");
    assert.equal(resource, `${LOCALHOST_RUN.origin}/mcp`);
    const issuer = (resourceDoc.body.authorization_servers as string[])[0] ?? "";
    const asDoc = await fetchJson(local(`${issuer}/.well-known/oauth-authorization-server`, asUrl), { headers: viaRoute });
    assert.equal(asDoc.status, 200, JSON.stringify(asDoc.body));
    assert.equal(asDoc.body.issuer, LOCALHOST_RUN.origin);

    const manifest = await registerAuthorizedSpotify(asUrl);
    const registered = await fetchJson(local(stringField(asDoc.body, "registration_endpoint"), asUrl), {
      body: JSON.stringify({
        application_type: "web", client_name: "Relay client", grant_types: ["authorization_code"],
        redirect_uris: ["https://client.example/callback"], response_types: ["code"], token_endpoint_auth_method: "none",
      }),
      headers: { ...viaRoute, "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const clientId = stringField(registered.body, "client_id");
    const details = JSON.stringify(hostedMcpAuthorizationDetails(manifest));

    // Authorization code with PKCE, as ChatGPT runs it.
    const verifier = randomBytes(32).toString("base64url");
    const authorize = new URL(local(stringField(asDoc.body, "authorization_endpoint"), asUrl));
    for (const [name, value] of Object.entries({
      authorization_details: details, client_id: clientId, code_challenge: pkceChallenge(verifier), code_challenge_method: "S256",
      redirect_uri: "https://client.example/callback", resource, response_type: "code", state: "relay",
    })) authorize.searchParams.set(name, value);
    const authorized = await fetch(authorize, { headers: owner, redirect: "manual" });
    assert.equal(authorized.status, 302, await authorized.clone().text());
    const requestUri = mustExist(
      new URL(mustExist(authorized.headers.get("location"), "consent redirect"), asUrl).searchParams.get("request_uri"),
      "request_uri"
    );
    const approved = await fetch(`${asUrl}/consent/approve`, {
      ...ownerJson({ approval_review_revision: await reviewConsent(asUrl, requestUri, "owner_local", undefined, session), confirm_reviewed_decision: "1", request_uri: requestUri }),
      redirect: "manual",
    });
    assert.equal(approved.status, 302, await approved.clone().text());
    const callback = new URL(mustExist(approved.headers.get("location"), "callback"));
    assert.equal(callback.searchParams.get("iss"), LOCALHOST_RUN.origin, "RFC 9207 iss matches the discovered issuer");
    const codeToken = await fetchJson(local(stringField(asDoc.body, "token_endpoint"), asUrl), form({
      client_id: clientId, code: mustExist(callback.searchParams.get("code"), "code"), code_verifier: verifier,
      grant_type: "authorization_code", redirect_uri: "https://client.example/callback",
    }));
    assert.equal(codeToken.status, 200, JSON.stringify(codeToken.body));
    const publicToken = stringField(codeToken.body, "access_token");
    assert.equal((await callMcp(rsUrl, publicToken, viaRoute)).status, 200);
    assert.equal((await callMcp(rsUrl, publicToken, {})).status, 200, "one resource: the same token works on loopback");

    // Device authorization names the advertised resource and is accepted through the route.
    const deviceEndpoint = local(`${issuer}/oauth/device_authorization`, asUrl);
    const device = await fetchJson(deviceEndpoint, form({ authorization_details: details, client_id: clientId, resource }));
    assert.equal(device.status, 200, JSON.stringify(device.body));
    const deviceCode = stringField(device.body, "device_code");
    const pendingUri = buildPendingConsentRequestUri(deviceCode);
    const deviceApproved = await fetch(`${asUrl}/consent/approve`, {
      ...ownerJson({ approval_review_revision: await reviewConsent(asUrl, pendingUri, "owner_local", undefined, session), confirm_reviewed_decision: "1", request_uri: pendingUri }),
      redirect: "manual",
    });
    assert.equal(deviceApproved.status, 200);
    const deviceToken = await fetchJson(local(stringField(asDoc.body, "token_endpoint"), asUrl), form({
      client_id: clientId, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }));
    assert.equal(deviceToken.status, 200, JSON.stringify(deviceToken.body));
    assert.equal((await callMcp(rsUrl, stringField(deviceToken.body, "access_token"), viaRoute)).status, 200);

    // `resource` must name the address the request arrived for.
    const loopbackResource = "http://127.0.0.1:7664/mcp";
    const wrongForRoute = await fetchJson(deviceEndpoint, form({ authorization_details: details, client_id: clientId, resource: loopbackResource }));
    assert.equal(wrongForRoute.status, 400);
    assert.equal(wrongForRoute.body.error, "invalid_target");
    const wrongForLoopback = await fetchJson(`${asUrl}/oauth/device_authorization`, {
      ...form({ authorization_details: details, client_id: clientId, resource }),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    assert.equal(wrongForLoopback.status, 400);
    assert.equal(wrongForLoopback.body.error, "invalid_target");

    // Once the route stops, its address is refused whatever token is presented.
    held.length = 0;
    assert.equal((await callMcp(rsUrl, publicToken, viaRoute)).status, 421);
    assert.equal((await callMcp(rsUrl, publicToken, {})).status, 200);
  } finally {
    await closeTestServer(server);
    restore();
  }
});

// The design ruling as a test. The issuer, the resource documents, the MCP challenge, the address
// Connect offers to paste and the Settings card's "Available" come from one fact. So at each moment
// of a Temporary address's start, either all of them name the route's address, or none does: Connect's
// address is this computer's (it shows no address for an assistant on the internet), no route is
// Available, and discovery through the route's address refuses with 421. Under the environment the
// desktop app passed before this test, discovery named this computer even after the proof (F-10).
test("Connect shows no address and no Available until discovery through the route names it", async (t) => {
  const { stubbedStart } = await import("./helpers/reachability-stubbed-start.ts");
  const serverAddressPath = "../../apps/console/src/app/(console)/connect/server-address.ts";
  const remoteAccessPath = "../../apps/console/src/app/(console)/connect/remote-access.ts";
  const { classifyServerAddress } = await import(serverAddressPath);
  const { addressReach } = await import(remoteAccessPath);
  const origin = LOCALHOST_RUN.origin;
  const start = await stubbedStart(t, { origin });
  // The desktop app always has an owner password, and Connect reads its address with the owner's session.
  const password = "connect address owner password 6604";
  await withRemoteAccessDesktop(() => start.service.publishedOrigins(), async ({ asUrl }) => {
    const session = await ownerSession(asUrl, password);
    const shown = async () => {
      const results = await readDiscoveryThroughConsole(LOCALHOST_RUN.consoleBase, LOCALHOST_RUN.headers);
      const addresses = results.every(result => result.status === 421) ? null : publishedAddresses(results);
      const discovery = !addresses ? "refused"
        : addresses.every(url => new URL(url).origin === origin) ? "the route"
        : addresses.every(url => addressReach(url).kind === "this-computer") ? "this computer" : `mixed: ${addresses.join(" ")}`;
      const response = await fetch(`${asUrl}/_ref/server-address`, { headers: { Accept: "application/json", Cookie: session } });
      assert.equal(response.status, 200);
      const connect = classifyServerAddress(await response.json() as { mcp_resource: string | null }).kind;
      const snapshot = start.service.snapshot();
      const available = snapshot?.status === "on" && snapshot.address?.reach === "internet";
      return { available, connect, discovery };
    };
    assert.deepEqual(await shown(), { available: false, connect: "this-computer", discovery: "refused" }, "before the proof");
    start.answer();
    assert.deepEqual(await shown(), { available: true, connect: "public", discovery: "the route" }, "once the proof is accepted");
  }, { ownerAuthPassword: password });
});

// ChatGPT's whole sign-in on a fresh desktop install through its Temporary address, as a browser
// follows it (walk 3): read discovery through the published address, register, then open the
// authorization endpoint discovery names and follow every redirect: to the owner's sign-in, back
// to authorization, and on to the approval page. Every step stays on the published address, and the
// approval page has the request to show. In walk 3 the authorization endpoint itself was
// http://127.0.0.1:7664/oauth/authorize; the approval page link was this computer's address too.
async function signInToApprovalPage(shape: RelayShape, password: string) {
  const { pkceChallenge } = (await import("./hosted-mcp-oauth.fixture.ts")) as typeof import("./hosted-mcp-oauth.fixture.ts");
  const oauthRoute = "../../apps/console/src/app/oauth/[...path]/route.ts";
  const ownerRoute = "../../apps/console/src/app/owner/[...path]/route.ts";
  const { GET: oauthGet, POST: oauthPost } = await import(oauthRoute);
  const { GET: ownerGet, POST: ownerPost } = await import(ownerRoute);
  const origin = shape.origin;
  // What the browser asks for, through the relay: the published host, as the console sees it.
  const viaRoute = (url: string) => {
    const published = new URL(url, origin);
    assert.equal(published.origin, origin, `${url} is on the published address`);
    return `${shape.consoleBase}${published.pathname}${published.search}`;
  };
  // The catch-all route's params: the path after its /oauth or /owner prefix.
  const route = (url: string) => ({ params: Promise.resolve({ path: new URL(url).pathname.split("/").filter(Boolean).slice(1) }) });
  const [, , authorizationServer] = await readDiscoveryThroughConsole(shape.consoleBase, shape.headers);
  const asDoc = JSON.parse(authorizationServer?.body ?? "{}") as Record<string, string>;
  assert.equal(asDoc.issuer, origin);

  const registrationUrl = viaRoute(asDoc.registration_endpoint ?? "");
  const registered = await oauthPost(new Request(registrationUrl, {
    body: JSON.stringify({
      application_type: "web", client_name: "ChatGPT", grant_types: ["authorization_code"],
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"], response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  }), route(registrationUrl));
  assert.equal(registered.status, 201, await registered.clone().text());
  const clientId = ((await registered.json()) as { client_id: string }).client_id;

  const authorize = new URL(viaRoute(asDoc.authorization_endpoint ?? ""));
  authorize.search = new URLSearchParams({
    client_id: clientId, code_challenge: pkceChallenge("fresh-install-verifier-long-enough-for-pkce-s256"),
    code_challenge_method: "S256", redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    resource: `${origin}/mcp`, response_type: "code", state: "walk-3",
  }).toString();
  const browser = { accept: "text/html" };
  const toSignIn = await oauthGet(new Request(authorize, { headers: browser, redirect: "manual" }), route(authorize.href));
  assert.equal(toSignIn.status, 302, await toSignIn.clone().text());
  const signInUrl = viaRoute(toSignIn.headers.get("location") ?? "");
  assert.equal(new URL(signInUrl).pathname, "/owner/login");
  const signInPage = await ownerGet(new Request(signInUrl, { headers: browser }), route(signInUrl));
  assert.equal(signInPage.status, 200, "the sign-in page opens on the published address");

  const signedIn = await ownerPost(new Request(signInUrl, {
    body: JSON.stringify({ password, return_to: new URL(signInUrl).searchParams.get("return_to") }),
    headers: { "content-type": "application/json" },
    method: "POST",
    redirect: "manual",
  }), route(signInUrl));
  assert.equal(signedIn.status, 302, await signedIn.clone().text());
  const session = signedIn.headers.getSetCookie().find((cookie: string) => cookie.startsWith("pdpp_owner_session="))?.split(";")[0];
  assert.ok(session, "signing in through the published address gives a session");
  const backToAuthorize = new URL(viaRoute(signedIn.headers.get("location") ?? ""));
  assert.equal(backToAuthorize.pathname, "/oauth/authorize");

  const toApproval = await oauthGet(
    new Request(backToAuthorize, { headers: { ...browser, cookie: session }, redirect: "manual" }),
    route(backToAuthorize.href)
  );
  assert.equal(toApproval.status, 302, await toApproval.clone().text());
  const approvalUrl = new URL(viaRoute(toApproval.headers.get("location") ?? ""));
  assert.equal(approvalUrl.pathname, "/consent", "the browser lands on the approval page");
  const challenge = approvalUrl.searchParams.get("challenge") ?? "";
  assert.match(challenge, /^cc_/);
  // What the approval page loads for its request (app/consent/page.tsx), read through the same address.
  const challengeUrl = viaRoute(`/oauth/authorize/consent-challenges/${encodeURIComponent(challenge)}`);
  const shown = await oauthGet(
    new Request(challengeUrl, { headers: { accept: "application/json", cookie: session } }),
    route(challengeUrl)
  );
  return { challenge, clientId, issuer: asDoc.issuer as string, session, shown };
}

test("on a fresh install, ChatGPT's sign-in link through a Temporary address lands on the approval page there", async (t) => {
  const { stubbedStart } = await import("./helpers/reachability-stubbed-start.ts");
  const password = "fresh-install-owner-password";
  const start = await stubbedStart(t, { origin: LOCALHOST_RUN.origin });
  start.answer();
  await withRemoteAccessDesktop(() => start.service.publishedOrigins(), async () => {
    const { shown } = await signInToApprovalPage(LOCALHOST_RUN, password);
    assert.equal(shown.status, 200, await shown.clone().text());
    assert.equal(((await shown.json()) as { client: { name: string } }).client.name, "ChatGPT");
  }, { ownerAuthPassword: password });
});

// The last step of that sign-in: the person presses Allow or Reject on the approval page. The page's
// server action calls the server through `referenceFetch`, with the headers `forwardingHeadersFor`
// makes from the request the console is serving (the published host, no X-Forwarded-Proto: the relay
// sent none). The redirect back to ChatGPT must carry the issuer ChatGPT read from discovery
// (RFC 9207), which discovery says it will: authorization_response_iss_parameter_supported.
for (const shape of [LOCALHOST_RUN, TAILSCALE_FUNNEL]) {
  for (const decision of ["accept", "reject"] as const) {
    test(`on a fresh install through ${shape.name}, pressing ${decision === "accept" ? "Allow" : "Reject"} sends ChatGPT back with the issuer it discovered`, async (t) => {
      const { stubbedStart } = await import("./helpers/reachability-stubbed-start.ts");
      const { introspectAccessToken, pickerConsentAcceptBody, seedDefaultHostedInstance } =
        (await import("./hosted-mcp-oauth.fixture.ts")) as typeof import("./hosted-mcp-oauth.fixture.ts");
      const { canonicalConnectorKeyFromManifest } = await import("../server/connector-key.ts");
      const forwarding = "../../apps/console/src/lib/forward-incoming-request.ts";
      const { forwardingHeadersFor } = await import(forwarding);
      const password = "fresh-install-owner-password";
      const start = await stubbedStart(t, { origin: shape.origin });
      start.answer();
      await withRemoteAccessDesktop(() => start.service.publishedOrigins(), async ({ asUrl }) => {
        // One source for the person to allow. While a route is held the server takes an owner write only with the owner's session.
        const spotify = JSON.parse(readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")) as Record<string, unknown>;
        const manifest = { ...spotify, connector_id: canonicalConnectorKeyFromManifest(spotify) };
        const registered = await fetch(`${asUrl}/connectors`, {
          body: JSON.stringify(manifest),
          headers: { "Content-Type": "application/json", Cookie: await ownerSession(asUrl, password) },
          method: "POST",
        });
        assert.equal(registered.status, 201, await registered.clone().text());
        await seedDefaultHostedInstance(manifest as unknown as Parameters<typeof seedDefaultHostedInstance>[0]);
        const { challenge, clientId, issuer, session, shown } = await signInToApprovalPage(shape, password);
        assert.equal(shown.status, 200, await shown.clone().text());
        const model = (await shown.json()) as Parameters<typeof pickerConsentAcceptBody>[0]["model"];
        // The request the console's server action is serving: the browser's, at the published host.
        const incoming = new Headers({ ...shape.headers, host: new URL(shape.origin).host, origin: shape.origin });
        const source = model.sources[0];
        assert.ok(source?.streams[0], "the approval page offers a source to allow");
        const body = decision === "accept"
          ? pickerConsentAcceptBody({ model, clientId, chosen: [{ source, streams: [source.streams[0]] }] })
          : {};
        const response = await fetch(`${asUrl}/oauth/authorize/consent-challenges/${challenge}/${decision}`, {
          body: JSON.stringify(body),
          headers: {
            accept: "application/json", "content-type": "application/json", cookie: session,
            ...Object.fromEntries(forwardingHeadersFor(incoming, "GET")),
          },
          method: "POST",
        });
        assert.equal(response.status, 200, await response.clone().text());
        const callback = new URL(((await response.json()) as { redirect_url: string }).redirect_url);
        assert.equal(callback.origin, "https://chatgpt.com");
        assert.equal(callback.searchParams.get("state"), "walk-3");
        assert.equal(callback.searchParams.get(decision === "accept" ? "code" : "error") !== null, true);
        assert.equal(callback.searchParams.get("iss"), issuer, "RFC 9207 iss matches the discovered issuer");
        if (decision === "accept") {
          // The console answered from loopback, but the request ChatGPT made named this computer's own MCP address:
          // the grant is the filter-capable one (0.2.0), which is decided from what /authorize saw.
          const exchanged = await fetch(`${asUrl}/oauth/token`, {
            body: new URLSearchParams({
              client_id: clientId, code: callback.searchParams.get("code") ?? "",
              code_verifier: "fresh-install-verifier-long-enough-for-pkce-s256", grant_type: "authorization_code",
              redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
            }).toString(),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            method: "POST",
          });
          assert.equal(exchanged.status, 200, await exchanged.clone().text());
          const packageId = ((await exchanged.json()) as { grant_package_id: string }).grant_package_id;
          const pkg = (await getGrantPackageAccess(packageId)) as { members: Array<{ token: string }> } | null;
          assert.ok(pkg?.members[0], "the approval made a grant");
          const info = await introspectAccessToken(asUrl, pkg.members[0].token);
          assert.equal((info.pdpp as Record<string, unknown> | undefined)?.grant_version, "0.2.0");
        }
      }, { ownerAuthPassword: password });
    });
  }
}

// The other way to a pending approval: an app (the Apps page, or an app that sends the grant it wants)
// starts the sign-in with the data it asks for, the person approves it later on the approval page, and
// the page's server action presses the button from loopback. The redirect back to the app still names
// the address the app asked on.
for (const shape of [LOCALHOST_RUN, TAILSCALE_FUNNEL]) {
  test(`an approval waiting through ${shape.name} sends the app back with the issuer it discovered when it is answered from loopback`, async (t) => {
    const { stubbedStart } = await import("./helpers/reachability-stubbed-start.ts");
    const { pkceChallenge, seedDefaultHostedInstance } =
      (await import("./hosted-mcp-oauth.fixture.ts")) as typeof import("./hosted-mcp-oauth.fixture.ts");
    const { canonicalConnectorKeyFromManifest } = await import("../server/connector-key.ts");
    const forwarding = "../../apps/console/src/lib/forward-incoming-request.ts";
    const { forwardingHeadersFor } = await import(forwarding);
    const password = "fresh-install-owner-password";
    const start = await stubbedStart(t, { origin: shape.origin });
    start.answer();
    await withRemoteAccessDesktop(() => start.service.publishedOrigins(), async ({ asUrl }) => {
      const session = await ownerSession(asUrl, password);
      const spotify = JSON.parse(readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")) as Record<string, unknown>;
      const manifest = { ...spotify, connector_id: canonicalConnectorKeyFromManifest(spotify) };
      const registered = await fetch(`${asUrl}/connectors`, {
        body: JSON.stringify(manifest),
        headers: { "Content-Type": "application/json", Cookie: session },
        method: "POST",
      });
      assert.equal(registered.status, 201, await registered.clone().text());
      await seedDefaultHostedInstance(manifest as unknown as Parameters<typeof seedDefaultHostedInstance>[0]);
      const client = await fetch(`${asUrl}/oauth/register`, {
        body: JSON.stringify({
          application_type: "web", client_name: "Apps", grant_types: ["authorization_code"],
          redirect_uris: ["https://app.example/callback"], response_types: ["code"], token_endpoint_auth_method: "none",
        }),
        headers: { "content-type": "application/json", cookie: session },
        method: "POST",
      });
      assert.equal(client.status, 201, await client.clone().text());
      const clientId = ((await client.json()) as { client_id: string }).client_id;

      // The app's request, as the relay delivers it: the published host and scheme.
      const published = { "x-forwarded-host": new URL(shape.origin).host, "x-forwarded-proto": new URL(shape.origin).protocol.slice(0, -1) };
      const authorize = new URL(`${asUrl}/oauth/authorize`);
      authorize.search = new URLSearchParams({
        authorization_details: JSON.stringify([{
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
          purpose_description: "Use my data in an app.",
          source: { id: `https://registry.pdpp.dev/connectors/${encodeURIComponent(String(manifest.connector_id))}`, kind: "connector" },
          streams: [{ fields: ["*"], name: "*" }],
          type: "https://pdpp.dev/data-access",
        }]),
        client_id: clientId, code_challenge: pkceChallenge("pending-approval-verifier-long-enough-for-pkce-s256"),
        code_challenge_method: "S256", redirect_uri: "https://app.example/callback", response_type: "code", state: "apps-1",
      }).toString();
      const started = await fetch(authorize, { headers: { ...published, cookie: session }, redirect: "manual" });
      assert.equal(started.status, 302, await started.clone().text());
      const requestUri = new URL(started.headers.get("location") ?? "", shape.origin).searchParams.get("request_uri");
      assert.ok(requestUri, "the request waits for the person's answer");

      // The person presses Allow: the page's server action sends the request from loopback with only the host.
      const incoming = new Headers({ ...shape.headers, host: new URL(shape.origin).host, origin: shape.origin });
      const answerHeaders = { cookie: session, ...Object.fromEntries(forwardingHeadersFor(incoming, "GET")) };
      const review = await fetch(`${asUrl}/consent/review`, {
        body: JSON.stringify({ request_uri: requestUri, subject_id: "owner_local" }),
        headers: { ...answerHeaders, accept: "application/json", "content-type": "application/json" },
        method: "POST",
      });
      assert.equal(review.status, 200, await review.clone().text());
      const revision = ((await review.json()) as { approval_review_revision: string }).approval_review_revision;
      const approve = await fetch(`${asUrl}/consent/approve`, {
        body: JSON.stringify({ approval_review_revision: revision, confirm_reviewed_decision: true, request_uri: requestUri }),
        headers: { ...answerHeaders, accept: "application/json", "content-type": "application/json" },
        method: "POST",
        redirect: "manual",
      });
      assert.equal(approve.status, 302, await approve.clone().text());
      const callback = new URL(approve.headers.get("location") ?? "");
      assert.equal(callback.origin, "https://app.example");
      assert.equal(callback.searchParams.get("state"), "apps-1");
      assert.ok(callback.searchParams.get("code"), "a success redirect carries the code");
      assert.equal(callback.searchParams.get("iss"), shape.origin, "RFC 9207 iss names the address the app asked on");
    }, { ownerAuthPassword: password });
  });
}
