// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * With no owner password, the server treats the device it runs on as the owner. That must hold only
 * for requests from that device.
 *
 * Risk: a person runs the server without a password (the loopback default for local use) and a tunnel
 * (localhost.run, ngrok, cloudflared) or a web page that points its own host name at this machine reaches
 * the server's port. Every owner route then answers it as the owner: the whole record set, the server's
 * settings, and a sign-in that mints an owner token.
 *
 * Oracle: the real server over HTTP, on a loopback socket (as a tunnel's local end is), with the request
 * headers a tunnel or a rebinding page sends.
 *   - a request that names this device answers as the owner;
 *   - a request that names another host, or carries a client address that is not loopback, is refused on the
 *     owner routes and on the routes that mint an owner token, and no body carries data or a token;
 *   - with a password set, the same requests reach the password gate, not this refusal;
 *   - the resource server needs a bearer on its owner routes whatever the host.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import test from "node:test";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

type Headers = Record<string, string>;
type Answer = { body: string; status: number };

function send(port: number, method: string, path: string, headers: Headers, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ headers, host: "127.0.0.1", method, path, port }, (response) => {
      let text = "";
      response.on("data", (chunk) => {
        text += String(chunk);
      });
      response.on("end", () => resolve({ body: text, status: response.statusCode ?? 0 }));
    });
    outgoing.on("error", reject);
    if (body !== undefined) {
      outgoing.write(body);
    }
    outgoing.end();
  });
}

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

/** The header sets a tunnel or a rebinding page produces, each a request that does not come from this device. */
const NOT_THIS_DEVICE: ReadonlyArray<{ headers: (port: number) => Headers; name: string }> = [
  { headers: () => ({ Host: "abc-123.lhr.life" }), name: "a tunnel's public host" },
  {
    headers: () => ({ Host: "abc-123.lhr.life", "X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "https" }),
    name: "a tunnel's public host with a client address",
  },
  {
    // DNS rebinding: the page's own origin now resolves to this machine, so the browser sends the
    // attacker's name as Host and Origin, the request is same-origin for the page, and the page reads the reply.
    headers: (port) => ({ Host: `attacker.example:${port}`, Origin: `http://attacker.example:${port}` }),
    name: "a DNS-rebinding page",
  },
  {
    // A name that merely starts with "127." is a public DNS name, not a loopback address.
    headers: (port) => ({ Host: `127.evil.example:${port}`, Origin: `http://127.evil.example:${port}` }),
    name: "a DNS-rebinding page served from a name that starts with 127.",
  },
  { headers: (port) => ({ Host: `127.0.0.1.nip.io:${port}` }), name: "a public name that resolves to 127.0.0.1 (nip.io)" },
  {
    headers: (port) => ({
      Host: `127.0.0.1:${port}`,
      "X-Forwarded-Host": "127.evil.example",
      "X-Forwarded-Proto": "http",
    }),
    name: "the console forwarding a host that starts with 127.",
  },
  {
    headers: (port) => ({ Host: `localhost:${port}`, Forwarded: "for=127.0.0.1;host=evil.example;proto=https" }),
    name: "a Forwarded header that names another host",
  },
  {
    // On Debian and Ubuntu the computer's own name maps to 127.0.1.1. It is refused: only the loopback names count.
    headers: (port) => ({ Host: `my-laptop:${port}` }),
    name: "the computer's own host name",
  },
  { headers: (port) => ({ Host: `192.168.1.20:${port}` }), name: "a LAN address" },
  { headers: (port) => ({ Host: `printer.local:${port}` }), name: "a .local name" },
  {
    headers: (port) => ({ Host: `localhost:${port}`, "X-Forwarded-For": "203.0.113.9" }),
    name: "a tunnel that rewrites the host but reports the client",
  },
  {
    headers: (port) => ({ Host: `127.0.0.1:${port}`, "X-Forwarded-For": "127.0.0.1, 203.0.113.9" }),
    name: "a client address list that ends outside this device",
  },
  {
    headers: (port) => ({ Host: `localhost:${port}`, "CF-Connecting-IP": "203.0.113.9" }),
    name: "cloudflared's client address",
  },
  { headers: (port) => ({ Host: `localhost:${port}`, Forwarded: "for=203.0.113.9;proto=https" }), name: "a Forwarded client address" },
  {
    headers: (port) => ({
      Host: `127.0.0.1:${port}`,
      "X-Forwarded-Host": "abc-123.lhr.life",
      "X-Forwarded-Proto": "https",
    }),
    name: "the console forwarding a tunnel's public host",
  },
];

const THIS_DEVICE: ReadonlyArray<{ headers: (port: number) => Headers; name: string }> = [
  { headers: (port) => ({ Host: `localhost:${port}` }), name: "localhost" },
  { headers: (port) => ({ Host: `127.0.0.1:${port}` }), name: "127.0.0.1" },
  { headers: (port) => ({ Host: `[::1]:${port}` }), name: "::1" },
  {
    headers: (port) => ({
      Host: `127.0.0.1:${port}`,
      "X-Forwarded-For": "127.0.0.1",
      "X-Forwarded-Host": "localhost:3000",
      "X-Forwarded-Proto": "http",
    }),
    name: "the console forwarding a request from this device",
  },
];

async function withServer(
  options: Record<string, unknown>,
  run: (ports: { asPort: number; rsPort: number }) => Promise<void>
): Promise<void> {
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthSubjectId: "open_mode_local_only_owner",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    reconcilePolyfillManifests: false,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
    ...options,
  });
  try {
    await run({ asPort: server.asPort, rsPort: server.rsPort });
  } finally {
    await closeTestServer(server);
    closeDb();
  }
}

/** Starts a sign-in as the owner's command-line client, approves it, and returns the token if one was issued. */
async function mintOwnerToken(port: number, headers: Headers): Promise<{ steps: Answer[]; token: string | null }> {
  const steps: Answer[] = [];
  const started = await send(port, "POST", "/oauth/device_authorization", { ...FORM, ...headers }, "client_id=cli_longview");
  steps.push(started);
  const device = JSON.parse(started.body || "{}") as { device_code?: string; user_code?: string };
  if (!(device.device_code && device.user_code)) {
    return { steps, token: null };
  }
  steps.push(
    await send(
      port,
      "POST",
      "/device/approve",
      { ...FORM, ...headers },
      new URLSearchParams({ subject_id: "open_mode_local_only_owner", user_code: device.user_code }).toString()
    )
  );
  const issued = await send(
    port,
    "POST",
    "/oauth/token",
    { ...FORM, ...headers },
    new URLSearchParams({
      client_id: "cli_longview",
      device_code: device.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString()
  );
  steps.push(issued);
  const token = (JSON.parse(issued.body || "{}") as { access_token?: string }).access_token;
  return { steps, token: token ?? null };
}

test("with no owner password, a request from this device is the owner", async () => {
  await withServer({}, async ({ asPort }) => {
    for (const { headers, name } of THIS_DEVICE) {
      const timeline = await send(asPort, "GET", "/_ref/records/timeline?limit=1", headers(asPort));
      assert.equal(timeline.status, 200, `${name}: ${timeline.body}`);
      const { steps, token } = await mintOwnerToken(asPort, headers(asPort));
      assert.ok(token, `${name}: this device signs in as the owner: ${JSON.stringify(steps.map((step) => step.status))}`);
    }
  });
});

test("with no owner password, a request that does not come from this device gets no owner route and no owner token", async (t) => {
  await withServer({}, async ({ asPort }) => {
    for (const { headers, name } of NOT_THIS_DEVICE) {
      await t.test(name, async () => {
        for (const path of ["/_ref/records/timeline?limit=1", "/_ref/explore/records?limit=1", "/_ref/connections", "/_ref/deployment"]) {
          const answer = await send(asPort, "GET", path, headers(asPort));
          assert.equal(answer.status, 403, `${path}: ${answer.body.slice(0, 200)}`);
          assert.equal((JSON.parse(answer.body) as { error?: { code?: string } }).error?.code, "local_requests_only", path);
        }
        const { steps, token } = await mintOwnerToken(asPort, headers(asPort));
        assert.equal(token, null, "no owner token is issued");
        // Starting a sign-in is open to any app; approving it is the owner's act.
        assert.deepEqual(
          steps.map((step) => step.status).slice(0, 2),
          [200, 403],
          `starting a sign-in answers, approving it is refused: ${JSON.stringify(steps.map((step) => step.body.slice(0, 80)))}`
        );
        assert.ok(!steps.some((step) => step.body.includes("access_token")), "no step carries a token");
      });
    }
  });
});

const SPOTIFY = JSON.parse(readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")) as Record<string, unknown>;

test("with no owner password, a request that does not come from this device cannot register a connector", async (t) => {
  await withServer({}, async ({ asPort }) => {
    const manifest = JSON.stringify({ ...SPOTIFY, connector_id: canonicalConnectorKeyFromManifest(SPOTIFY) });
    const register = (headers: Headers) =>
      send(asPort, "POST", "/connectors", { "Content-Type": "application/json", ...headers }, manifest);
    for (const { headers, name } of NOT_THIS_DEVICE) {
      await t.test(name, async () => {
        const answer = await register(headers(asPort));
        assert.equal(answer.status, 403, answer.body.slice(0, 200));
        assert.equal((JSON.parse(answer.body) as { error?: { code?: string } }).error?.code, "local_requests_only");
      });
    }
    const local = await register({ Host: `localhost:${asPort}` });
    assert.equal(local.status, 201, `this device still registers a connector: ${local.body.slice(0, 200)}`);
  });
});

test("with an owner password, a request with no session cannot register a connector", async () => {
  await withServer({ ownerAuthPassword: "open-mode-local-only password 4231" }, async ({ asPort }) => {
    const answer = await send(
      asPort,
      "POST",
      "/connectors",
      { "Content-Type": "application/json", Host: "abc-123.lhr.life" },
      JSON.stringify({ ...SPOTIFY, connector_id: canonicalConnectorKeyFromManifest(SPOTIFY) })
    );
    assert.equal(answer.status, 401, answer.body.slice(0, 200));
  });
});

test("with an owner password, the same requests reach the password gate and not the local-only refusal", async () => {
  await withServer({ ownerAuthPassword: "open-mode-local-only password 4231" }, async ({ asPort }) => {
    for (const { headers, name } of NOT_THIS_DEVICE) {
      // A bearer is no stand-in for the owner's session: an app's token changes nothing here.
      const answer = await send(asPort, "GET", "/_ref/records/timeline?limit=1", {
        ...headers(asPort),
        Accept: "application/json",
        Authorization: "Bearer not-an-owner-session",
      });
      assert.equal(answer.status, 401, `${name}: ${answer.body.slice(0, 200)}`);
      assert.equal((JSON.parse(answer.body) as { error?: { code?: string } }).error?.code, "owner_session_required", name);
    }
  });
});

test("with no owner password, the resource server answers owner routes only to a bearer, whatever host the request names", async () => {
  await withServer({}, async ({ rsPort }) => {
    for (const { headers, name } of [...NOT_THIS_DEVICE, ...THIS_DEVICE]) {
      for (const path of ["/v1/owner/reachability/host-settings", "/v1/owner/reachability/state", "/v1/streams"]) {
        const answer = await send(rsPort, "GET", path, headers(rsPort));
        assert.ok([401, 404].includes(answer.status), `${name} ${path}: ${answer.status} ${answer.body.slice(0, 200)}`);
        assert.ok(!answer.body.includes('"data"'), `${name} ${path}: no data without a bearer`);
      }
      const operatorRoute = await send(rsPort, "GET", "/_ref/records/timeline?limit=1", headers(rsPort));
      assert.equal(operatorRoute.status, 404, `${name}: the resource server has no operator routes`);
    }
  });
});

/**
 * Writes anyone may send, each checked by its own rule rather than by the owner gate. Every other write on
 * the authorization server is an owner act, so a request that does not come from this device must stop at a
 * gate (401 or 403) before the route reads its body.
 */
const OPEN_WRITES = new Set([
  // An app's own sign-in and grant flow: each step is bound to a code, a request or a client the app holds.
  "POST /oauth/register",
  "POST /oauth/device_authorization",
  "POST /oauth/par",
  "POST /oauth/token",
  "POST /oauth/revoke",
  "POST /oauth/introspect",
  "POST /agent-connect",
  "POST /consent/exchange",
  // A collector enrolls with a one-time code the owner issued.
  "POST /_ref/device-exporters/enroll",
  // Signing in and out. With no password set these answer owner_auth_disabled.
  "POST /owner/login",
  "POST /owner/logout",
  "POST /owner/recover",
  "POST /owner/invite/preview",
  "POST /owner/invite/accept",
  "POST /owner/password/change",
  "POST /owner/desktop-pairings/redeem",
  // Signs a caller's nonce with the server's public identity key; it reads nothing of the owner's.
  "POST /owner/desktop-pairings/identity",
]);

type RegisteredRoute = { method: string; url: string };

test("with no owner password, every owner write refuses a request that does not come from this device", async (t) => {
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthSubjectId: "open_mode_local_only_owner",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    reconcilePolyfillManifests: false,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  try {
    const routes = (server.asServer as unknown as { __pdppRegisteredRoutes: RegisteredRoute[] }).__pdppRegisteredRoutes;
    const writes = routes.filter(
      ({ method, url }) => ["DELETE", "PATCH", "POST", "PUT"].includes(method) && !OPEN_WRITES.has(`${method} ${url}`)
    );
    assert.ok(writes.length > 0, "the route table lists the owner writes");
    // A tunnel's public host, and a rebinding page whose name only starts with 127.
    const callers = [
      { headers: { Host: "abc-123.lhr.life", "X-Forwarded-For": "203.0.113.9" }, name: "tunnel" },
      { headers: { Host: `127.evil.example:${server.asPort}`, Origin: `http://127.evil.example:${server.asPort}` }, name: "rebinding" },
    ];
    for (const { headers, name } of callers) {
      await t.test(name, async () => {
        const passed: string[] = [];
        for (const { method, url } of writes) {
          const path = url.replace(/:[A-Za-z_]+/g, "x").replace(/\*/g, "x");
          // The collector protocol header gets device-exporter routes past their version check to their gate.
          const sent = { ...headers, "X-PDPP-Collector-Protocol": "1" };
          const answer =
            method === "DELETE"
              ? await send(server.asPort, method, path, sent)
              : await send(server.asPort, method, path, { "Content-Type": "application/json", ...sent }, "{}");
          if (![401, 403].includes(answer.status)) {
            passed.push(`${method} ${url} -> ${answer.status} ${answer.body.slice(0, 80)}`);
          }
        }
        assert.deepEqual(passed, [], "each owner write stops at a gate");
      });
    }
  } finally {
    await closeTestServer(server);
    closeDb();
  }
});
