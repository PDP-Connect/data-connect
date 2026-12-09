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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import test from "node:test";
import type { RouteView } from "@tnunamak/gozar";
import { fakeRouteScenarios } from "@tnunamak/gozar/testing";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { closeDb } from "../server/db.ts";
import { serverMayBeReachableFromOutside, startServer } from "../server/index.ts";
import { LOCAL_REQUESTS_ONLY, NOT_ANSWERING_WHILE_REACHABLE } from "../server/owner-auth.ts";
import { type StartedReachability, unhostedRouteMayRemain } from "../server/reachability/host.ts";
import { OPERATIONS_FOLDER, ReachabilityOperations } from "../server/reachability/operations.ts";
import { ReachabilityService } from "../server/reachability/service.ts";
import { HOME_RECORD, REACHABILITY_HOME_ENV } from "../server/reachability/socket-home.ts";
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
  // Only the literal spellings name this device: no trailing dot, brackets only around an IPv6 address.
  { headers: (port) => ({ Host: `localhost.:${port}` }), name: "localhost with a trailing dot" },
  { headers: (port) => ({ Host: `[localhost]:${port}` }), name: "localhost in brackets" },
  { headers: (port) => ({ Host: `[127.0.0.1]:${port}` }), name: "an IPv4 address in brackets" },
  {
    headers: (port) => ({ Host: `127.0.0.1:${port}`, "X-Forwarded-Host": "localhost.:3000", "X-Forwarded-Proto": "http" }),
    name: "the console forwarding localhost with a trailing dot",
  },
  {
    // A page on another site, open in this device's browser, sends its own origin.
    headers: (port) => ({ Host: `localhost:${port}`, Origin: "https://site.example" }),
    name: "a page on another site in this device's browser",
  },
  { headers: (port) => ({ Host: `localhost:${port}`, Origin: "null" }), name: "an opaque origin" },
  // The console's own call carries a marker when the request it serves came from elsewhere. Any value counts,
  // and a client that sends the marker itself only refuses its own request.
  {
    headers: (port) => ({ Host: `127.0.0.1:${port}`, "X-Pdpp-For-Remote-Request": "1" }),
    name: "the console calling for a request from elsewhere",
  },
  { headers: (port) => ({ Host: `localhost:${port}`, "X-Pdpp-For-Remote-Request": "0" }), name: "the marker with any value" },
  {
    headers: () => ({ Host: "abc-123.lhr.life", "X-Pdpp-For-Remote-Request": "local" }),
    name: "a tunnel client that sends the marker itself",
  },
];

/** Writes only: a browser marks a form or fetch that another site sends. A cross-site link that opens a page is still allowed. */
const NOT_THIS_DEVICE_WRITES: ReadonlyArray<{ headers: (port: number) => Headers; name: string }> = [
  { headers: (port) => ({ Host: `localhost:${port}`, "Sec-Fetch-Site": "cross-site" }), name: "a form another site submits" },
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
  {
    // The console's own page, as the browser sends it on a form or fetch.
    headers: (port) => ({
      Host: `127.0.0.1:${port}`,
      Origin: "http://localhost:3000",
      "Sec-Fetch-Site": "same-origin",
      "X-Forwarded-For": "127.0.0.1",
      "X-Forwarded-Host": "localhost:3000",
      "X-Forwarded-Proto": "http",
    }),
    name: "the console's own page",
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

test("with no owner password and nothing published, a request from this device is the owner", async () => {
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
          const error = (JSON.parse(answer.body) as { error?: { code?: string; message?: string } }).error;
          assert.equal(error?.code, "local_requests_only", path);
          assert.equal(error?.message, LOCAL_REQUESTS_ONLY.message, `${path}: the refusal for a request from another device`);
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

/**
 * A server that holds one published route, as the reachability service does once an address is on. The route's
 * relay sits on this device: it connects from 127.0.0.1, replaces the client address with 127.0.0.1 and passes on
 * whatever Host its caller sent.
 */
function serviceHoldingPublishedRoute(): { published: URL; service: ReachabilityService } {
  const route = fakeRouteScenarios().find((candidate) => candidate.state === "usable" && candidate.published && candidate.cleanup.state === "none");
  assert.ok(route?.published, "the route fixtures include a published route");
  const service = new ReachabilityService(
    {
      closeRoute: async () => {
        throw new Error("no route closes in this test");
      },
      expose: async () => {
        throw new Error("no route opens in this test");
      },
      watchRoutes: async function* () {},
    } as never,
    { acknowledgeDisconnect: async () => undefined, identity: { bootId: "b", instanceId: "i" }, query: { home: "fixture-home" } } as never
  );
  (service as unknown as { routes: Map<string, RouteView> }).routes.set(route.handle.id, route);
  return { published: new URL(route.published), service };
}

function relayed(host: string): Headers {
  return { Host: host, "X-Forwarded-For": "127.0.0.1" };
}

test("with no owner password and a route still published, the relay's requests are refused whatever Host they carry", async (t) => {
  // An address is turned on only with a password; a server restarted without one can still hold the route it
  // published before. Nothing then proves a request came from this device.
  const { published, service } = serviceHoldingPublishedRoute();
  assert.equal(service.mayCarryOutsideRequests(), true);
  await withServer(
    { reachability: { passwordSet: async () => false, service, usage: () => ({ kind: "attached" }) } },
    async ({ asPort }) => {
      const cases = [
        { headers: relayed(`127.0.0.1:${asPort}`), name: "a forged 127.0.0.1 Host" },
        { headers: relayed(`localhost:${asPort}`), name: "a forged localhost Host" },
        { headers: relayed(published.host), name: "the published address" },
        { headers: relayed(`192.168.1.20:${asPort}`), name: "a LAN address" },
        { headers: { Host: `localhost:${asPort}` }, name: "a plain request with no forwarded headers" },
      ];
      for (const { headers, name } of cases) {
        await t.test(name, async () => {
          const records = await send(asPort, "GET", "/_ref/records/timeline?limit=1", { Accept: "application/json", ...headers });
          assert.equal(records.status, 403, records.body.slice(0, 200));
          const error = (JSON.parse(records.body) as { error?: { code?: string; message?: string } }).error;
          assert.equal(error?.code, "local_requests_only");
          assert.equal(error?.message, NOT_ANSWERING_WHILE_REACHABLE.message, "the refusal says the server may be reachable from outside");
          for (const path of ["/owner/people", "/owner/people/first-invite"]) {
            const answer = await send(asPort, "GET", path, { Accept: "application/json", ...headers });
            assert.ok([401, 403].includes(answer.status), `${path}: ${answer.status} ${answer.body.slice(0, 200)}`);
          }
          const { token } = await mintOwnerToken(asPort, headers);
          assert.equal(token, null, "no owner token is issued");
        });
      }
    }
  );
});

/** A reachability service with no routes in memory, whose library listing and journal the test controls. */
function serviceWithUnknownInventory(listRoutes: () => Promise<unknown>): ReachabilityService {
  return new ReachabilityService(
    {
      closeRoute: async () => {
        throw new Error("no route closes in this test");
      },
      expose: async () => {
        throw new Error("no route opens in this test");
      },
      listRoutes,
      watchRoutes: async function* () {},
    } as never,
    {
      acknowledgeDisconnect: async () => undefined,
      identity: { bootId: "b", instanceId: "i" },
      query: { home: "fixture-home", owner: "fixture-owner" },
      recoveryRetry: { baseDelayMs: 1, maxDelayMs: 1, random: () => 0, timeoutMs: 30 },
    } as never
  );
}

test("with no owner password, a server that cannot tell what it published refuses the relay's requests as maybe reachable", async (t) => {
  const timedOut = serviceWithUnknownInventory(() => new Promise(() => {}));
  await assert.rejects(timedOut.recoverFromLibrary(), { code: "recovery_timed_out" });
  const unavailable = serviceWithUnknownInventory(async () => {
    throw Object.assign(new Error("library unavailable"), { code: "provider_unavailable" });
  });
  await assert.rejects(unavailable.recoverFromLibrary());
  const unreadableJournal = serviceWithUnknownInventory(async () => ({ routes: [] }));
  await unreadableJournal.reconcileAfterRestart(500, {
    recordAbsent: async () => undefined,
    recordCleanupUnconfirmed: async () => undefined,
    recordRecovered: async () => undefined,
    requestStop: async () => undefined,
    scan: async () => {
      throw new Error("journal unreadable");
    },
  } as never);
  const cases = [
    { name: "a library listing that timed out", reachability: { service: timedOut, usage: () => ({ kind: "attached" }) } },
    { name: "a library that could not be listed", reachability: { service: unavailable, usage: () => ({ kind: "attached" }) } },
    { name: "a journal that could not be read", reachability: { service: unreadableJournal, usage: () => ({ kind: "attached" }) } },
    {
      name: "a remote access host that reported itself unavailable",
      reachability: { service: null, unavailable: Object.assign(new Error("home unusable"), { code: "host_home_unusable" }), usage: () => ({ kind: "attached" }) },
    },
  ];
  for (const { name, reachability } of cases) {
    await t.test(name, async () => {
      if (reachability.service) assert.equal(reachability.service.mayCarryOutsideRequests(), true);
      await withServer({ reachability }, async ({ asPort }) => {
        for (const host of [`127.0.0.1:${asPort}`, `localhost:${asPort}`]) {
          const answer = await send(asPort, "GET", "/_ref/records/timeline?limit=1", { Accept: "application/json", ...relayed(host) });
          assert.equal(answer.status, 403, `${host}: ${answer.body.slice(0, 200)}`);
          assert.equal(
            (JSON.parse(answer.body) as { error?: { message?: string } }).error?.message,
            NOT_ANSWERING_WHILE_REACHABLE.message
          );
        }
      });
    });
  }
});

test("unknown is never nothing published: an unsettled or failed remote access host counts as maybe reachable", () => {
  const known = {
    hostFailed: false,
    hostUnavailable: false,
    postureOn: false,
    serviceMayCarry: false,
    settled: true,
    unhostedRouteMayRemain: false,
  };
  assert.equal(serverMayBeReachableFromOutside(known), false, "a settled host that holds nothing");
  assert.equal(serverMayBeReachableFromOutside({ ...known, settled: false }), true, "before the host has settled");
  assert.equal(serverMayBeReachableFromOutside({ ...known, hostFailed: true }), true, "a host that failed to start");
  assert.equal(serverMayBeReachableFromOutside({ ...known, hostUnavailable: true }), true, "a host that reported itself unavailable");
  assert.equal(serverMayBeReachableFromOutside({ ...known, serviceMayCarry: true }), true, "a service that may carry requests");
  assert.equal(serverMayBeReachableFromOutside({ ...known, postureOn: true }), true, "the saved remote-access posture on");
  assert.equal(
    serverMayBeReachableFromOutside({ ...known, unhostedRouteMayRemain: true }),
    true,
    "no host selected for data on which remote access was set up before"
  );
});

/** Runs `run` with a fresh data folder and the given environment, restoring both after. */
async function withDataFolder(env: Record<string, string>, run: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "open-mode-unhosted-"));
  const applied: Record<string, string> = { ...env, PDPP_DATA_DIR: dataDir };
  const previous = Object.fromEntries(Object.keys(applied).map((key) => [key, process.env[key]]));
  Object.assign(process.env, applied);
  try {
    await run(dataDir);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dataDir, { force: true, recursive: true });
  }
}

test("with no host selected, only data on which remote access was never set up rules out an earlier route", async (t) => {
  await t.test("no host was ever set up and the journal is empty", () =>
    withDataFolder({}, async (dataDir) => {
      assert.equal(unhostedRouteMayRemain({ dataDir, env: {} }), false);
    })
  );
  for (const name of ["reachability", "reachability-home"]) {
    await t.test(`a host folder (${name}) is left`, () =>
      withDataFolder({}, async (dataDir) => {
        mkdirSync(join(dataDir, name));
        assert.equal(unhostedRouteMayRemain({ dataDir, env: {} }), true);
      })
    );
  }
  await t.test("the record of where the desktop keeps its remote access files is left", () =>
    withDataFolder({}, async (dataDir) => {
      writeFileSync(join(dataDir, HOME_RECORD), "{}");
      assert.equal(unhostedRouteMayRemain({ dataDir, env: {} }), true);
    })
  );
  await t.test("the journal names an operation", () =>
    withDataFolder({}, async (dataDir) => {
      await new ReachabilityOperations(join(dataDir, OPERATIONS_FOLDER)).start("start", null, () => new Promise(() => {}));
      assert.equal(unhostedRouteMayRemain({ dataDir, env: {} }), true);
    })
  );
  await t.test("the journal folder holds a file that is not a readable record", () =>
    withDataFolder({}, async (dataDir) => {
      mkdirSync(join(dataDir, OPERATIONS_FOLDER));
      writeFileSync(join(dataDir, OPERATIONS_FOLDER, "00000000-0000-4000-8000-000000000000.json"), "not json");
      assert.equal(unhostedRouteMayRemain({ dataDir, env: {} }), true);
    })
  );
  await t.test("the journal folder cannot be read", () =>
    withDataFolder({}, async (dataDir) => {
      writeFileSync(join(dataDir, OPERATIONS_FOLDER), "not a folder");
      assert.equal(unhostedRouteMayRemain({ dataDir, env: {} }), true);
    })
  );
  await t.test("a desktop launch that was not selected is judged by the same data", () =>
    withDataFolder({}, async (dataDir) => {
      const env = { PDPP_MANAGED_DESKTOP_HOST: "1" };
      assert.equal(unhostedRouteMayRemain({ dataDir, env }), false, "fresh data");
      writeFileSync(join(dataDir, HOME_RECORD), "{}");
      assert.equal(unhostedRouteMayRemain({ dataDir, env }), true, "data with a desktop home record");
    })
  );
  await t.test("the owner chose a remote access home", () =>
    withDataFolder({}, async (dataDir) => {
      const env = { [REACHABILITY_HOME_ENV]: join(dataDir, "elsewhere") };
      assert.equal(unhostedRouteMayRemain({ dataDir, env }), true);
    })
  );
});

test("with no owner password and no host selected, the server refuses this device unless remote access was never set up", async (t) => {
  const timeline = (asPort: number, host: string) =>
    send(asPort, "GET", "/_ref/records/timeline?limit=1", { Accept: "application/json", ...relayed(host) });
  await t.test("no host was ever set up and nothing is journaled: this device is the owner", () =>
    withDataFolder({}, () =>
      withServer({}, async ({ asPort }) => {
        const answer = await timeline(asPort, `127.0.0.1:${asPort}`);
        assert.equal(answer.status, 200, answer.body.slice(0, 200));
      })
    )
  );
  const refused = async (asPort: number) => {
    for (const host of [`127.0.0.1:${asPort}`, `localhost:${asPort}`]) {
      const answer = await timeline(asPort, host);
      assert.equal(answer.status, 403, `${host}: ${answer.body.slice(0, 200)}`);
      assert.equal(
        (JSON.parse(answer.body) as { error?: { message?: string } }).error?.message,
        NOT_ANSWERING_WHILE_REACHABLE.message
      );
    }
  };
  await t.test("an earlier run journaled a route start", () =>
    withDataFolder({}, async (dataDir) => {
      await new ReachabilityOperations(join(dataDir, OPERATIONS_FOLDER)).start("start", null, () => new Promise(() => {}));
      await withServer({}, ({ asPort }) => refused(asPort));
    })
  );
  await t.test("a desktop launch whose supervisor evidence does not match, on data with an earlier route start", () =>
    withDataFolder({ PDPP_MANAGED_DESKTOP_HOST: "1" }, async (dataDir) => {
      await new ReachabilityOperations(join(dataDir, OPERATIONS_FOLDER)).start("start", null, () => new Promise(() => {}));
      await withServer({}, ({ asPort }) => refused(asPort));
    })
  );
  await t.test("a desktop launch whose supervisor evidence does not match, on data where remote access was never set up", () =>
    withDataFolder({ PDPP_MANAGED_DESKTOP_HOST: "1" }, () =>
      withServer({}, async ({ asPort }) => {
        const answer = await timeline(asPort, `127.0.0.1:${asPort}`);
        assert.equal(answer.status, 200, answer.body.slice(0, 200));
      })
    )
  );
  await t.test("a caller injects a context with no service and no reason, and an earlier run journaled a route start", () =>
    withDataFolder({}, async (dataDir) => {
      await new ReachabilityOperations(join(dataDir, OPERATIONS_FOLDER)).start("start", null, () => new Promise(() => {}));
      // The type refuses this shape (a context with no service must say why); a caller outside the checker may not.
      const reachability = { service: null, usage: () => ({ kind: "attached" }) } as unknown as StartedReachability;
      await withServer({ reachability }, ({ asPort }) => refused(asPort));
    })
  );
});

test("with no owner password and nothing published, the same relay-shaped request from this device is the owner", async () => {
  await withServer({}, async ({ asPort }) => {
    for (const host of [`127.0.0.1:${asPort}`, `localhost:${asPort}`]) {
      const answer = await send(asPort, "GET", "/_ref/records/timeline?limit=1", relayed(host));
      assert.equal(answer.status, 200, `${host}: ${answer.body.slice(0, 200)}`);
    }
  });
});

const SPOTIFY = JSON.parse(readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")) as Record<string, unknown>;

test("with no owner password, a request that does not come from this device cannot register a connector", async (t) => {
  await withServer({}, async ({ asPort }) => {
    const manifest = JSON.stringify({ ...SPOTIFY, connector_id: canonicalConnectorKeyFromManifest(SPOTIFY) });
    const register = (headers: Headers) =>
      send(asPort, "POST", "/connectors", { "Content-Type": "application/json", ...headers }, manifest);
    for (const { headers, name } of [...NOT_THIS_DEVICE, ...NOT_THIS_DEVICE_WRITES]) {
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

test("with no owner password, the resource server's bearer reads need a bearer, whatever host the request names", async () => {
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
  // A help link's page, for someone signed out: bound to the link's token and to the browser where help was turned
  // on (people-sign-in-help.ts). With no password set these answer owner_auth_disabled.
  "POST /owner/sign-in-help/preview",
  "POST /owner/sign-in-help/use",
  // Signs a caller's nonce with the server's public identity key; it reads nothing of the owner's.
  "POST /owner/desktop-pairings/identity",
]);

type RegisteredRoute = { method: string; url: string };

/** One caller of each kind that does not come from this device. */
function sweepCallers(port: number): Array<{ headers: Headers; name: string }> {
  return [
    { headers: { Host: "abc-123.lhr.life", "X-Forwarded-For": "203.0.113.9" }, name: "tunnel" },
    { headers: { Host: `127.evil.example:${port}`, Origin: `http://127.evil.example:${port}` }, name: "rebinding" },
    { headers: { Host: `localhost.:${port}` }, name: "trailing dot" },
    { headers: { Host: `localhost:${port}`, "Sec-Fetch-Site": "cross-site" }, name: "cross-site form" },
    { headers: { Host: `localhost:${port}`, Origin: "https://site.example" }, name: "cross-site fetch" },
    { headers: { Host: `127.0.0.1:${port}`, "X-Pdpp-For-Remote-Request": "1" }, name: "console call for a remote request" },
  ];
}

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
    const callers = sweepCallers(server.asPort);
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

/**
 * Reads on the resource server that answer anyone: the API index and the protected-resource documents (which
 * answer 421 to a host they cannot vouch for). The shared page stylesheet and fonts under /__pdpp/ also answer
 * anyone. Every other route needs a bearer or, for the console's cookie routes, the owner; with no password, a
 * request that does not come from this device is not the owner.
 */
const RS_OPEN = new Set<string>([
  "GET /",
  "GET /.well-known/oauth-protected-resource",
  "GET /.well-known/oauth-protected-resource/mcp",
]);
const isSharedAsset = ({ method, url }: RegisteredRoute) => method === "GET" && url.startsWith("/__pdpp/");

test("with no owner password, every resource server route refuses a request that does not come from this device", async (t) => {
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
    const routes = (server.rsServer as unknown as { __pdppRegisteredRoutes: RegisteredRoute[] }).__pdppRegisteredRoutes;
    const owned = routes.filter((route) => !(RS_OPEN.has(`${route.method} ${route.url}`) || isSharedAsset(route)));
    assert.ok(owned.length > 0, "the route table lists the resource server's routes");
    for (const { headers, name } of sweepCallers(server.rsPort)) {
      await t.test(name, async () => {
        const passed: string[] = [];
        for (const { method, url } of owned) {
          // A link from another site still opens a page; only its forms and fetches that write are refused.
          if (name === "cross-site form" && ["GET", "HEAD", "OPTIONS"].includes(method)) {
            continue;
          }
          const path = url.replace(/:[A-Za-z_]+/g, "x").replace(/\*/g, "x");
          const sent = { ...headers, "X-PDPP-Collector-Protocol": "1" };
          const answer =
            method === "GET" || method === "DELETE" || method === "HEAD"
              ? await send(server.rsPort, method, path, sent)
              : await send(server.rsPort, method, path, { "Content-Type": "application/json", ...sent }, "{}");
          // 421: the server will not answer for a host it does not serve.
          if (![401, 403, 404, 421].includes(answer.status)) {
            passed.push(`${method} ${url} -> ${answer.status} ${answer.body.slice(0, 80)}`);
          }
        }
        assert.deepEqual(passed, [], "each resource server route stops at a gate");
      });
    }
  } finally {
    await closeTestServer(server);
    closeDb();
  }
});
