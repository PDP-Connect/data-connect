// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * No sign-in, no route (server install).
 *
 * Risk: a server started with no owner password turns on remote access. A request the route relays from
 * outside can then reach it looking like a request from this device, and the server answers it as the owner.
 *
 * Oracle: the server row started for real with the reachability library, a provider configured through the
 * real setup flow, and the started server's own remote access state:
 *   - while the server does not ask for the owner's sign-in, a route cannot be reviewed, and the state says no
 *     password is set;
 *   - once it does, the same review passes the password gate, and the state says a password is set.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ReachabilityError } from "../server/reachability/approvals.ts";
import { startServerReachability } from "../server/reachability/host.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

const KEY_ENV = { PDPP_CREDENTIAL_ENCRYPTION_KEY: "server-password-gate-key-0123456789" };

/** Starts the server row, configures the own-address provider through its real setup, and returns a saved draft. */
async function configuredServerRow(dataDir: string, ownerSignInOn: () => boolean) {
  const host = await startServerReachability({
    bindHost: "127.0.0.1",
    dataDir,
    env: KEY_ENV,
    owner: "server-password-gate-owner",
    ownerSignInOn,
    passwordConfigured: false,
    recoveryRetry: { baseDelayMs: 1, maxDelayMs: 1, random: () => 0, timeoutMs: 1 },
    rsPort: 7663,
  });
  assert.ok(host?.service, "the server row starts");
  const { service } = host;
  const provider = (await service.inventory()).providers.find((item) => item.providerId === "own-address");
  assert.ok(provider && provider.configuration.known !== false, "the own-address provider is offered");
  const draft = await service.begin(provider.providerId, provider.configuration.revision);
  const action = draft.configuration.actions.find((item) => item.kind === "provide-value");
  assert.ok(action?.consent, "own-address asks for the address");
  const configured = await service.setup(draft.draftId, {
    actionId: action.id,
    approval: {
      consentFactsDigest: action.consent.consentFactsDigest,
      digest: action.digest,
      disclosureRevision: action.disclosure.revision,
      kind: "setup",
    },
    expectedRevision: draft.configuration.revision,
    value: "https://data.example.net",
  });
  await service.commit(draft.draftId, configured.revision);
  return { draftId: draft.draftId, host };
}

const refusedWith = (code: string) => (error: unknown) => error instanceof ReachabilityError && error.code === code;

test("a server that does not ask for the owner's sign-in cannot review a route, and says no password is set", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "server-password-gate-"));
  try {
    const { draftId, host } = await configuredServerRow(dataDir, () => false);
    try {
      await assert.rejects(host.service?.review(draftId, { kind: "attached" }) ?? Promise.resolve(), refusedWith("owner_password_required"));
      assert.equal(await host.passwordSet?.(), false);
    } finally {
      host.service?.closeObservers();
    }
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("a server that asks for the owner's sign-in passes the password gate when a route is reviewed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "server-password-gate-"));
  try {
    const { draftId, host } = await configuredServerRow(dataDir, () => true);
    try {
      const review = await host.service?.review(draftId, { kind: "attached" }).then(
        () => null,
        (error: unknown) => error
      );
      assert.ok(!refusedWith("owner_password_required")(review), `the password gate passes: ${String(review)}`);
      assert.equal(await host.passwordSet?.(), true);
    } finally {
      host.service?.closeObservers();
    }
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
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
    reachabilityRecoveryRetry: { baseDelayMs: 1, maxDelayMs: 1, random: () => 0, timeoutMs: 1 },
    reachabilityProfile: "server",
    reconcilePolyfillManifests: false,
    rsPort,
    startClientEventDeliveryWorker: false,
  });
  try {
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
    assert.ok(approved.status < 400, approved.body.slice(0, 200));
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
