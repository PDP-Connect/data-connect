// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { connectorInstallStatusFixture } from "../../lib/connector-install-fixtures.ts";

const installed = connectorInstallStatusFixture.data[0];
const staleDigest = `sha256:${"1".repeat(64)}`;

let denyAccess = false;
mock.module("next/cache", { namedExports: { revalidatePath() {} } });
mock.module("../../lib/dashboard-access.ts", {
  namedExports: {
    requireDashboardAccess: async () => {
      if (denyAccess) {
        throw new Error("redirect:/sign-in");
      }
    },
  },
});
mock.module("../../lib/verify-session.ts", { namedExports: { verifyDashboardSession: async () => undefined } });
mock.module("../../lib/owner-token.ts", {
  namedExports: {
    getOwnerToken: async () => "fixture-owner",
    getRsInternalUrl: () => "http://rs.invalid",
    ReferenceServerUnreachableError: class extends Error {},
    ResourceServerHttpError: class extends Error {
      constructor(_path: string, _status: number, message: string) { super(message); }
    },
  },
});
const actions = import("./connector-install-actions.ts");

test("the Add action sends only the chosen digest to the guarded install operation", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: installed, object: "connector_install" }, { status: 201 }));
  const { installConnectorAction } = await actions;
  assert.deepEqual(await installConnectorAction("github", installed.digest), { ok: true });
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(request.mock.calls[0]?.arguments, [
    "http://rs.invalid/v1/owner/connector-install/install-for-add",
    {
      body: JSON.stringify({ connector_id: "github", digest: installed.digest }),
      cache: "no-store",
      headers: { Authorization: "Bearer fixture-owner", "content-type": "application/json" },
      method: "POST",
    },
  ]);
});

test("the action reports a stale release without installing the new release automatically", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(
    { error: { code: "connector_add_release_changed", message: "A newer version of this service is available." } },
    { status: 409 }
  ));
  const { installConnectorAction } = await actions;
  const result = await installConnectorAction("github", staleDigest);
  assert.ok(!result.ok && "releaseChanged" in result && result.releaseChanged);
  assert.equal(request.mock.callCount(), 1);
});

test("the action returns an install failure when the server cannot register the manifest", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(
    { error: { code: "server_error", message: "Could not register the manifest" } },
    { status: 500 }
  ));
  const { installConnectorAction } = await actions;
  const result = await installConnectorAction("github", installed.digest);
  assert.equal(result.ok, false);
  assert.ok(!("downloadFailed" in result));
  assert.ok(!("releaseChanged" in result));
});

test("a request without dashboard access never reaches the install call", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected request"));
  const { installConnectorAction } = await actions;
  denyAccess = true;
  try {
    await assert.rejects(installConnectorAction("github", installed.digest), /redirect:\/sign-in/);
  } finally {
    denyAccess = false;
  }
  assert.equal(request.mock.callCount(), 0);
});
