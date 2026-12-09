// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Registering a connector is an owner act. The desktop app always runs the server with an owner password, on a
 * loopback address, and can publish the console at a public address; the console hands `/connectors` to the
 * authorization server with the public host in X-Forwarded-Host.
 *
 * Risk: a request that arrives through the published address, with no session, registers or replaces a
 * connector definition.
 * Oracle: the real server over HTTP on a loopback socket, in the desktop's posture (an owner password, loopback
 * bind, no configured public origin), with the headers such a request carries when it reaches the server:
 *   - through the published address, with no session: 401, and the definition is not stored;
 *   - from this device, the definition is stored (a one-person install's open registry).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import test from "node:test";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";

type Headers = Record<string, string>;

function send(port: number, method: string, path: string, headers: Headers, body?: string): Promise<{ body: string; status: number }> {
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

const SPOTIFY = JSON.parse(readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")) as Record<
  string,
  unknown
>;

/** A new definition under a fresh connector id, so a stored copy can only come from this request. */
function definition(suffix: string): { body: string; connectorId: string } {
  const manifest = { ...SPOTIFY, connector_key: `registration-${suffix}`, display_name: `Registered ${suffix}` };
  const connectorId = canonicalConnectorKeyFromManifest(manifest) ?? "";
  return { body: JSON.stringify({ ...manifest, connector_id: connectorId }), connectorId };
}

const PUBLISHED_HOST = "data.route.example.net";

/** The headers a request through the published address carries when it reaches the authorization server. */
const THROUGH_PUBLISHED_ADDRESS: ReadonlyArray<{ headers: (port: number) => Headers; name: string }> = [
  {
    headers: (port) => ({
      Host: `127.0.0.1:${port}`,
      "X-Forwarded-For": "203.0.113.9",
      "X-Forwarded-Host": PUBLISHED_HOST,
      "X-Forwarded-Proto": "https",
    }),
    name: "the console forwarding it with the caller's address",
  },
  {
    headers: (port) => ({ Host: `127.0.0.1:${port}`, "X-Forwarded-Host": PUBLISHED_HOST, "X-Forwarded-Proto": "https" }),
    name: "the console forwarding it",
  },
  { headers: () => ({ Host: PUBLISHED_HOST }), name: "the published host itself" },
];

test("with an owner password, a connector definition sent through the published address with no session is refused and not stored", async (t) => {
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: "published-address registration password 7351",
    ownerAuthSubjectId: "published_address_owner",
    quiet: true,
    reconcilePolyfillManifests: false,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  try {
    for (const [index, { headers, name }] of THROUGH_PUBLISHED_ADDRESS.entries()) {
      await t.test(name, async () => {
        const { body, connectorId } = definition(`published-${index}`);
        const answer = await send(server.asPort, "POST", "/connectors", { "Content-Type": "application/json", ...headers(server.asPort) }, body);
        assert.equal(answer.status, 401, answer.body.slice(0, 200));
        const stored = await send(server.asPort, "GET", `/connectors/${encodeURIComponent(connectorId)}`, { Host: `localhost:${server.asPort}` });
        assert.equal(stored.status, 404, `the definition is not stored: ${stored.body.slice(0, 200)}`);
      });
    }
    const { body, connectorId } = definition("local");
    const local = await send(server.asPort, "POST", "/connectors", { "Content-Type": "application/json", Host: `localhost:${server.asPort}` }, body);
    assert.equal(local.status, 201, `a request from this device registers: ${local.body.slice(0, 200)}`);
    const stored = await send(server.asPort, "GET", `/connectors/${encodeURIComponent(connectorId)}`, { Host: `localhost:${server.asPort}` });
    assert.equal(stored.status, 200, stored.body.slice(0, 200));
  } finally {
    await closeTestServer(server);
    closeDb();
  }
});
