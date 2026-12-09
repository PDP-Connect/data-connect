// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Open server (no owner password), reached through the console from somewhere other than this device.
 *
 * Risk: the console's own calls to the server come from loopback. If they carry nothing about the request
 * the console is serving, the server counts anyone who reaches the console (a tunnel, a proxy, a LAN
 * device, a rebinding page) as "this computer", and they act as the owner.
 *
 * Oracle: the real console modules against a real reference server with no password. Each incoming
 * request is given the headers Next hands server code (Next fills X-Forwarded-Host and X-Forwarded-For
 * from the connection when the client sent none).
 *   - a request from elsewhere is refused by the server (`local_requests_only`) and changes nothing;
 *   - a request from this device's own browser still works, including adding a connector definition.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { asRequest, installNextRequestMocks, startReference } from "./owner-token-admission.harness.ts";

type OwnerTokenModule = typeof import("./owner-token.ts");
type SettingsActions = typeof import("../settings/desktop-settings-actions.ts");

let reference: Awaited<ReturnType<typeof startReference>>;
let referenceFetch: OwnerTokenModule["referenceFetch"];
let loadAppConfigAction: SettingsActions["loadAppConfigAction"];
let saveAppConfigAction: SettingsActions["saveAppConfigAction"];

/** This device's browser on the console's local address, as Next hands the request to server code. */
const THIS_DEVICE: ReadonlyArray<{ incoming: Record<string, string>; name: string }> = [
  {
    incoming: { host: "localhost:3000", "x-forwarded-for": "::1", "x-forwarded-host": "localhost:3000" },
    name: "a page load",
  },
  {
    incoming: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "sec-fetch-site": "same-origin",
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": "127.0.0.1:3000",
    },
    name: "a form on the console's own page",
  },
];

/** Requests that reach the console from somewhere other than this device. */
const ELSEWHERE: ReadonlyArray<{ incoming: Record<string, string>; name: string }> = [
  {
    // The tunnel's local end connects from loopback; only the host it names says where the request came from.
    incoming: { host: "abc-123.lhr.life", "x-forwarded-for": "127.0.0.1", "x-forwarded-host": "abc-123.lhr.life" },
    name: "a tunnel to the console",
  },
  {
    incoming: { host: "localhost:3000", "x-forwarded-for": "203.0.113.9", "x-forwarded-host": "localhost:3000" },
    name: "a proxy that reports the client's address",
  },
  {
    incoming: { host: "localhost:3000", "x-forwarded-for": "127.0.0.1", "x-forwarded-host": "console.example" },
    name: "a proxy that names its public host",
  },
  {
    // The client set X-Forwarded-Host itself, so Next kept it; only Host names the tunnel.
    incoming: { host: "abc-123.lhr.life", "x-forwarded-for": "127.0.0.1", "x-forwarded-host": "localhost:3000" },
    name: "a tunnel client that claims a local forwarded host",
  },
  {
    incoming: { host: "192.168.1.20:3000", "x-forwarded-for": "192.168.1.30", "x-forwarded-host": "192.168.1.20:3000" },
    name: "a device on the local network",
  },
  {
    incoming: {
      host: "attacker.example:3000",
      origin: "http://attacker.example:3000",
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": "attacker.example:3000",
    },
    name: "a page that points its own name at this computer",
  },
  {
    incoming: { host: "localhost:3000", origin: "https://site.example", "x-forwarded-for": "127.0.0.1" },
    name: "a form on another site in this device's browser",
  },
];

const SEED_MANIFEST = JSON.parse(
  readFileSync(new URL("../../../../../../reference-implementation/fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")
) as Record<string, unknown>;
let manifest: string;

test.before(async () => {
  installNextRequestMocks(test, { renderCache: true });
  delete process.env.PDPP_OWNER_PASSWORD;
  reference = await startReference({ ownerAuthSubjectId: "owner_remote_open_fixture" });
  ({ referenceFetch } = await import("./owner-token.ts"));
  ({ loadAppConfigAction, saveAppConfigAction } = await import("../settings/desktop-settings-actions.ts"));
  // A non-literal specifier keeps the reference server out of the console's type-check program.
  const connectorKey: string = "../../../../../../reference-implementation/server/connector-key.ts";
  const { canonicalConnectorKeyFromManifest } = (await import(connectorKey)) as {
    canonicalConnectorKeyFromManifest: (manifest: unknown) => string | null;
  };
  manifest = JSON.stringify({ ...SEED_MANIFEST, connector_id: canonicalConnectorKeyFromManifest(SEED_MANIFEST) });
});

test.after(async () => {
  await reference.stop();
});

/** The outcome of one owner write: saved, or the reason it was refused. */
async function attempt(run: () => Promise<{ ok: boolean; message?: string }>): Promise<string> {
  try {
    const result = await run();
    return result.ok ? "saved" : `refused: ${result.message}`;
  } catch (error) {
    return `refused: ${error instanceof Error ? error.message : String(error)}`;
  }
}

test("remote-open: a console request from elsewhere is refused by the server and changes no setting", async (t) => {
  for (const { incoming, name } of ELSEWHERE) {
    await t.test(name, async () => {
      const before = await asRequest(null, () => loadAppConfigAction());
      const outcome = await attempt(() =>
        asRequest(null, () => saveAppConfigAction({ ...before, closeToTray: !before.closeToTray }), null, incoming)
      );
      assert.match(outcome, /^refused: .*local_requests_only/, outcome);
      const after = await asRequest(null, () => loadAppConfigAction());
      assert.deepEqual(after, before, "nothing was saved");
    });
  }
});

test("remote-open: a console request from this device still changes settings", async (t) => {
  for (const { incoming, name } of THIS_DEVICE) {
    await t.test(name, async () => {
      const before = await asRequest(null, () => loadAppConfigAction(), null, incoming);
      const outcome = await attempt(() =>
        asRequest(null, () => saveAppConfigAction({ ...before, closeToTray: !before.closeToTray }), null, incoming)
      );
      assert.equal(outcome, "saved");
      const after = await asRequest(null, () => loadAppConfigAction(), null, incoming);
      assert.equal(after.closeToTray, !before.closeToTray);
    });
  }
});

test("remote-open: the console's call adds a connector definition for this device and not for a request from elsewhere", async (t) => {
  const register = (incoming: Record<string, string>) =>
    asRequest(
      null,
      () =>
        referenceFetch(`${reference.asUrl}/connectors`, {
          body: manifest,
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      null,
      incoming
    );
  for (const { incoming, name } of ELSEWHERE) {
    await t.test(name, async () => {
      const answer = await register(incoming);
      const body = await answer.text();
      assert.equal(answer.status, 403, body.slice(0, 200));
      assert.equal((JSON.parse(body) as { error?: { code?: string } }).error?.code, "local_requests_only");
    });
  }
  const local = await register(THIS_DEVICE[0]!.incoming);
  assert.ok(local.ok, `this device still adds a connector definition: ${local.status} ${(await local.text()).slice(0, 200)}`);
});
