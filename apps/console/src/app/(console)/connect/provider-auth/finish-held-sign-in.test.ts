// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { finishHeldSignIn } from "./[connectorId]/finish-held-sign-in.ts";

const noControlFlow = () => undefined;
const PAGE_FILE = fileURLToPath(new URL("./[connectorId]/page.tsx", import.meta.url));
const CLAIM_BEFORE_LOAD_RE = /finishHeldSignIn\(connectorId, \{ claim: claimProviderAuthorization, rethrowControlFlow \}\)[\s\S]*loadServiceContext\(connectorId\)/;
const CONNECTED_REDIRECT_RE = /held\.kind === "connected"\) \{\s*redirect\("\/sources"\)/;
const FAILED_REDIRECT_RE = /held\.kind === "failed"\) \{[\s\S]*?\?error=|held\.kind === "failed"\) \{[\s\S]*?error: held\.message/;

test("a sign-in held for this session is finished, and the page says it is connected", async () => {
  const asked: string[] = [];
  const outcome = await finishHeldSignIn("test-provider", {
    claim: (connectorId) => {
      asked.push(connectorId);
      return Promise.resolve({ claimed: true, connections: [{ connection_id: "cin_1" }], connector_id: connectorId });
    },
    rethrowControlFlow: noControlFlow,
  });
  assert.deepEqual(outcome, { kind: "connected" });
  assert.deepEqual(asked, ["test-provider"]);
});

test("with no sign-in waiting, the page loads as it did and nothing is connected", async () => {
  const outcome = await finishHeldSignIn("test-provider", {
    claim: (connectorId) => Promise.resolve({ claimed: false, connector_id: connectorId }),
    rethrowControlFlow: noControlFlow,
  });
  assert.deepEqual(outcome, { kind: "nothing_waiting" });
});

test("a return refused because remote access is on tells the person what to do", async () => {
  const message = "Remote access is on. Turn off remote access in DataConnect Settings, connect the account, then turn it back on.";
  const outcome = await finishHeldSignIn("test-provider", {
    claim: (connectorId) => Promise.resolve({ blocked: "remote_access_on", claimed: false, connector_id: connectorId, message }),
    rethrowControlFlow: noControlFlow,
  });
  assert.deepEqual(outcome, { kind: "failed", message });
});

test("a sign-in the browser has not handed to the app says what to do, and the page stays able to finish it", async () => {
  const message = "Your browser has not opened DataConnect yet.";
  const outcome = await finishHeldSignIn("test-provider", {
    claim: (connectorId) => Promise.resolve({ claimed: false, connector_id: connectorId, message, waiting: "app_not_opened" }),
    rethrowControlFlow: noControlFlow,
  });
  assert.deepEqual(outcome, { kind: "waiting", message });
  assert.match(await readFile(PAGE_FILE, "utf8"), /error=\{held\.kind === "waiting" \? held\.message : query\.error\}/);
});

test("a sign-in that could not be finished says why instead of loading the page as if nothing happened", async () => {
  const outcome = await finishHeldSignIn("test-provider", {
    claim: () => Promise.reject(new Error("The provider refused the code.")),
    rethrowControlFlow: noControlFlow,
  });
  assert.deepEqual(outcome, { kind: "failed", message: "The provider refused the code." });
});

test("a sign-in redirect raised while claiming goes on as the redirect it is", async () => {
  const redirect = new Error("NEXT_REDIRECT");
  await assert.rejects(
    finishHeldSignIn("test-provider", {
      claim: () => Promise.reject(redirect),
      rethrowControlFlow: (err) => {
        if (err === redirect) throw err;
      },
    }),
    redirect
  );
});

test("the provider page claims a held sign-in before it reads anything else, and sends the result on", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  assert.match(page, CLAIM_BEFORE_LOAD_RE);
  assert.match(page, CONNECTED_REDIRECT_RE);
  assert.match(page, FAILED_REDIRECT_RE);
});
