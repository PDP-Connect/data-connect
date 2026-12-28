// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { registerDynamicClient, resolveClientDisplay, updateRegisteredClientName } from "../server/auth.ts";
import { buildCimdRegisteredClient } from "../server/cimd.ts";
import { closeDb, initDb } from "../server/db.ts";
import { mountAsAgentConnect } from "../server/routes/as-agent-connect.ts";

const REFUSED = { code: "invalid_client_metadata" };
/** Each built-in name as it is, and with other case and spaces. */
const NAMES = [
  "DataConnect command line",
  "DataConnect web pages",
  "DataConnect syncs",
  "  dataconnect   COMMAND line ",
  "DATACONNECT WEB PAGES",
  "DataConnect  Syncs",
  // Full-width letters, an invisible space inside a word, and a direction mark.
  "\uff24\uff41\uff54\uff41Connect syncs",
  "Data\u200bConnect syncs",
  "\u200eDataConnect web pages\u00ad",
];

test("built-in names stay with the built-in keys, at registration and at rename", async () => {
  initDb(":memory:");
  try {
    for (const client_name of NAMES) {
      // biome-ignore lint/performance/noAwaitInLoops: one registration after another
      await assert.rejects(registerDynamicClient({ client_name }), REFUSED, client_name);
    }
    const app = await registerDynamicClient(
      { client_name: "DataConnect syncs helper" },
      { issuer_subject_id: "invented-owner" }
    );
    for (const clientName of NAMES) {
      // biome-ignore lint/performance/noAwaitInLoops: one rename after another
      await assert.rejects(
        updateRegisteredClientName(app.client_id, { actingSubjectId: "invented-owner", clientName }),
        REFUSED,
        clientName
      );
    }
    const renamed = await updateRegisteredClientName(app.client_id, {
      actingSubjectId: "invented-owner",
      clientName: "Invented app",
    });
    assert.equal(renamed.client_name, "Invented app");
  } finally {
    closeDb();
  }
});

test("an app's own document cannot take a built-in name", () => {
  const clientId = "https://invented.example/app.json";
  const shown = (client_name: string) => buildCimdRegisteredClient(clientId, { client_id: clientId, client_name, redirect_uris: [] }).metadata.client_name;
  for (const name of NAMES) assert.equal(shown(name), null, name);
  assert.equal(shown("Invented app"), "Invented app");
});

test("a connect request under a built-in name is shown by its client id, not refused", async () => {
  const staged: string[] = [];
  let handler: ((req: unknown, res: unknown) => Promise<unknown>) | undefined;
  mountAsAgentConnect({ post: (_path: string, route: never) => { handler = route; } } as never, {
    handleError: (_res: unknown, err: unknown) => { throw err; },
    // Stops the request here: only the name it would be shown under matters.
    initiateNativeGrant: ({ clientName }: { clientName: string }) => { staged.push(clientName); return Promise.resolve(null); },
    pdppCliDefaultClientId: "pdpp_cli",
    pdppError: () => undefined,
    resolveBaseUrl: () => "http://as.invalid",
  } as never);
  assert.ok(handler);
  await handler({ body: { client_id: "cli_invented", client_name: "DataConnect command line" } }, {});
  await handler({ body: {} }, {});
  assert.deepEqual(staged, ["cli_invented", "DataConnect command line"], "the command line keeps its own name");
});

test("an app with no name of its own cannot take a built-in one from its request", () => {
  const clientId = "https://invented.example/app.json";
  const inline = (name: string) => ({ logo_uri: null, name, policy_uri: null, tos_uri: null, uri: "https://invented.example" });
  // A document whose built-in name was dropped, and an app that registered without a name.
  const nameless = buildCimdRegisteredClient(clientId, { client_id: clientId, client_name: "DataConnect syncs", redirect_uris: [] });
  for (const registered of [{ ...inline("x"), name: nameless.metadata.client_name as string | null }, null]) {
    for (const name of NAMES) assert.equal(resolveClientDisplay(registered, inline(name), clientId)?.name, null, name);
    assert.equal(resolveClientDisplay(registered, inline("Invented app"), clientId)?.name, "Invented app");
  }
});
