// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * No sign-in, no route (server install).
 *
 * Risk: a server started with no owner password turns on remote access. A request the route relays from
 * outside can then reach it looking like a request from this device, and the server answers it as the owner.
 *
 * Oracle: `serverRoutePolicy`, the gates the server row hands the reachability service, and a server install
 * started for real with no password, read through its own remote access state:
 *   - while the server does not ask for the owner's sign-in, a route can be neither reviewed nor applied;
 *   - once it does, the route targets the resource server's loopback port, and a sign-in gone by apply refuses it;
 *   - the started server's state says no password is set, which the console shows as "set a password first".
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ReachabilityError } from "../server/reachability/approvals.ts";
import { serverRoutePolicy } from "../server/reachability/host.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

function policy(signedIn: { on: boolean }) {
  return serverRoutePolicy({ ownerSignInOn: () => signedIn.on, rsPort: 7663, socketHomeUsable: () => undefined });
}

const refusedWith = (code: string) => (error: unknown) => error instanceof ReachabilityError && error.code === code;

test("a server that does not ask for the owner's sign-in can neither review nor apply a route", async () => {
  const { currentTarget, prepare } = policy({ on: false });
  await assert.rejects(prepare(), refusedWith("owner_password_required"));
  await assert.rejects(currentTarget(), refusedWith("owner_password_required"));
});

test("a server that asks for the owner's sign-in targets its resource server's loopback port", async () => {
  const { currentTarget, prepare } = policy({ on: true });
  await prepare();
  assert.equal(await currentTarget(), "127.0.0.1:7663");
});

test("a sign-in that is gone when a reviewed route is applied refuses it at apply", async () => {
  const signedIn = { on: true };
  const { currentTarget, prepare } = policy(signedIn);
  await prepare();
  assert.equal(await currentTarget(), "127.0.0.1:7663");
  signedIn.on = false;
  await assert.rejects(currentTarget(), refusedWith("owner_password_required"));
});

type Answer = { body: string; status: number };

function send(port: number, method: string, path: string, headers: Record<string, string>, body?: string): Promise<Answer> {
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

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("a server install started with no owner password reports remote access as needing a password", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "server-password-gate-"));
  const previous = process.env.PDPP_DATA_DIR;
  process.env.PDPP_DATA_DIR = dataDir;
  const rsPort = await freePort();
  const { startServer } = await import("../server/index.ts");
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: "server_password_gate_owner",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    // With no password, nothing counts as this computer until the boot listing shows nothing is published.
    // Where the library cannot be listed (a sandbox whose folders its state-path check refuses), the listing
    // times out and the server rightly refuses even this computer, so this test needs a host that can list.
    reachabilityRecoveryRetry: { baseDelayMs: 1, maxDelayMs: 1, random: () => 0, timeoutMs: 10_000 },
    reachabilityProfile: "server",
    reconcilePolyfillManifests: false,
    rsPort,
    startClientEventDeliveryWorker: false,
  });
  try {
    await server.reachabilityRecoveryDone;
    const form = { "Content-Type": "application/x-www-form-urlencoded", Host: `localhost:${server.asPort}` };
    const started = JSON.parse(
      (await send(server.asPort, "POST", "/oauth/device_authorization", form, "client_id=cli_longview")).body
    ) as { device_code: string; user_code: string };
    const approved = await send(
      server.asPort,
      "POST",
      "/device/approve",
      form,
      new URLSearchParams({ subject_id: "server_password_gate_owner", user_code: started.user_code }).toString()
    );
    assert.ok(
      approved.status < 400,
      `this computer is refused; a library listing that could not finish fences it: ${approved.body.slice(0, 200)}`
    );
    const issued = JSON.parse(
      (
        await send(
          server.asPort,
          "POST",
          "/oauth/token",
          form,
          new URLSearchParams({
            client_id: "cli_longview",
            device_code: started.device_code,
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          }).toString()
        )
      ).body
    ) as { access_token: string };
    const state = await send(rsPort, "GET", "/v1/owner/reachability/state", {
      Authorization: `Bearer ${issued.access_token}`,
      Host: `localhost:${rsPort}`,
    });
    assert.equal(state.status, 200, state.body.slice(0, 300));
    assert.equal((JSON.parse(state.body) as { data: { passwordSet: boolean } }).data.passwordSet, false);
  } finally {
    await server.stopReachability();
    await closeTestServer(server);
    if (previous === undefined) {
      delete process.env.PDPP_DATA_DIR;
    } else {
      process.env.PDPP_DATA_DIR = previous;
    }
    rmSync(dataDir, { force: true, recursive: true });
  }
});
