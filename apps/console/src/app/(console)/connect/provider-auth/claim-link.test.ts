// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { finishFromAppLink, isClaimSecret, providerAuthPath, readClaimFragment } from "./[connectorId]/claim/claim-link.ts";
import { finishHeldSignIn } from "./[connectorId]/finish-held-sign-in.ts";

const SECRET = "pcs_AbCdEfGhIjKlMnOpQrStUvWx0123";

function recorder(outcome: Parameters<typeof finishFromAppLink>[2]["post"]) {
  const events: string[] = [];
  return {
    deps: {
      clearAddress: () => events.push("clear"),
      goTo: (path: string) => events.push(`go:${path}`),
      post: (connectorId: string, secret: string) => {
        events.push(`post:${connectorId}:${secret}`);
        return outcome(connectorId, secret);
      },
    },
    events,
  };
}

test("the secret is read from the address fragment only, and only in the shape the server mints", () => {
  assert.equal(readClaimFragment(`#claim=${SECRET}`), SECRET);
  assert.equal(readClaimFragment(`claim=${SECRET}`), SECRET);
  assert.equal(readClaimFragment(""), null);
  assert.equal(readClaimFragment("#claim=not-a-secret"), null);
  assert.equal(readClaimFragment(`#other=${SECRET}`), null);
  assert.equal(isClaimSecret(SECRET), true);
  assert.equal(isClaimSecret("pcs_"), false);
  assert.equal(isClaimSecret(42), false);
});

test("with no secret in the address the page does nothing", async () => {
  const { deps, events } = recorder(() => Promise.resolve({ kind: "connected" }));
  await finishFromAppLink("test-provider", "", deps);
  assert.deepEqual(events, []);
});

test("the secret leaves the address before it is sent, and a connected sign-in goes to the sources page", async () => {
  const { deps, events } = recorder(() => Promise.resolve({ kind: "connected" }));
  await finishFromAppLink("test-provider", `#claim=${SECRET}`, deps);
  assert.deepEqual(events, ["clear", `post:test-provider:${SECRET}`, "go:/sources"]);
});

test("a sign-in that failed, or has expired, says so on the provider page", async () => {
  const failed = recorder(() => Promise.resolve({ kind: "failed", message: "The provider refused the code." }));
  await finishFromAppLink("test-provider", `#claim=${SECRET}`, failed.deps);
  assert.equal(failed.events.at(-1), `go:/connect/provider-auth/test-provider?error=${encodeURIComponent("The provider refused the code.").replace(/%20/g, "+")}`);

  const expired = recorder(() => Promise.resolve({ kind: "nothing_waiting" }));
  await finishFromAppLink("test-provider", `#claim=${SECRET}`, expired.deps);
  assert.match(String(expired.events.at(-1)), /^go:\/connect\/provider-auth\/test-provider\?error=That\+sign-in\+has\+expired/);

  const broken = recorder(() => Promise.reject(new Error("network")));
  await finishFromAppLink("test-provider", `#claim=${SECRET}`, broken.deps);
  assert.match(String(broken.events.at(-1)), /error=The\+sign-in\+could\+not\+be\+finished/);
});

test("signing in again to a removed source still says so after the sign-in failed", async () => {
  const { deps, events } = recorder(() => Promise.resolve({ kind: "failed", message: "No" }));
  await finishFromAppLink("test-provider", `#claim=${SECRET}`, { ...deps, returning: true });
  assert.equal(events.at(-1), "go:/connect/provider-auth/test-provider?error=No&returning=1");
  assert.equal(providerAuthPath("test-provider", { returning: true }), "/connect/provider-auth/test-provider?returning=1");
  assert.equal(providerAuthPath("test-provider"), "/connect/provider-auth/test-provider");
  const start = await readFile(fileURLToPath(new URL("./[connectorId]/start/route.ts", import.meta.url)), "utf8");
  assert.match(start, /providerAuthPath\(connectorId, \{ error: message, returning \}\)/);
});

test("the claim carries the secret to the server for the connector", async () => {
  const asked: Array<[string, string | undefined]> = [];
  const outcome = await finishHeldSignIn(
    "test-provider",
    {
      claim: (connectorId, secret) => {
        asked.push([connectorId, secret]);
        return Promise.resolve({ claimed: true, connector_id: connectorId });
      },
      rethrowControlFlow: () => undefined,
    },
    SECRET
  );
  assert.deepEqual(outcome, { kind: "connected" });
  assert.deepEqual(asked, [["test-provider", SECRET]]);
});

test("the provider page mounts the app-link listener, and the claim route checks the secret's shape", async () => {
  const dir = fileURLToPath(new URL("./[connectorId]/", import.meta.url));
  const page = await readFile(`${dir}page.tsx`, "utf8");
  assert.match(page, /<ClaimFromApp connectorId=\{connectorId\} \/>/);
  const route = await readFile(`${dir}claim/route.ts`, "utf8");
  assert.match(route, /isClaimSecret\(body\?\.secret\)/);
  assert.match(route, /originMatchesHost\(request\)/);
  assert.match(route, /requireDashboardAccess\(/);
});
