// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A reconnect that fails comes back to the same source. Without its ID the page would offer to add a second account. */

import assert from "node:assert/strict";
import { mock, test } from "node:test";

const lib = (file: string) => new URL(`../../lib/${file}`, import.meta.url).href;

class StaticSecretValidationError extends Error {}
let setup: () => Promise<unknown>;
let save: () => Promise<void>;
let canAddAccount = true;
let sourceStatus: "active" | "draft";
const runAdmissions: unknown[] = [];

mock.module(lib("load-browser-connect-support.ts"), {
  namedExports: { loadBrowserConnectSupport: async () => ({ browserBound: true, canAddAccount }) },
});
mock.module(lib("dashboard-access.ts"), { namedExports: { requireDashboardAccess: async () => {} } });
mock.module(lib("ref-client.ts"), {
  namedExports: {
    abandonBrowserEnrollmentShell: async () => {},
    captureStaticSecretCredential: () => save(),
    createBrowserEnrollmentShell: async () => {
      throw new Error("a reconnect makes no new source");
    },
    getConnectionSetupStatus: async (id: string) => ({
      connection_id: id, connector_id: "example", status: sourceStatus,
    }),
    getStaticSecretSetup: () => setup(),
    StaticSecretValidationError,
  },
});

mock.module(lib("operator-runs.ts"), {
  namedExports: {
    runConnectionNow: async (id: string, admission?: unknown) => {
      runAdmissions.push(admission);
      assert.equal(id, "cin_first");
      if (sourceStatus === "draft") assert.deepEqual(admission, { runAdmission: "browser_enrollment" });
      else assert.equal(admission, undefined);
      return { run_id: "run_reconnect", status: "started" };
    },
  },
});

const field = (name: string, secret: boolean) => ({ env: [name.toUpperCase()], label: name, name, required: false, secret, type: secret ? "password" : "text" });
const ready = (state = "ready", guidance: string | null = null) => async () => ({
  credential_capture: { fields: [field("username", false), field("password", true)], kind: "username_password", required: false },
  credential_kind: "username_password",
  deployment_readiness: { guidance, state },
});

async function reconnect(typed: Record<string, string>): Promise<URL> {
  const { POST } = await import("./[connectorId]/start/route.ts");
  const body = new FormData();
  for (const [name, value] of Object.entries({ connection_id: "cin_first", remember_sign_in_details: "1", ...typed })) body.set(name, value);
  const response = await POST(new Request("http://localhost:3000/connect/browser-session/example/start", { body, method: "POST" }), {
    params: Promise.resolve({ connectorId: "example" }),
  });
  assert.equal(response.status, 303);
  return new URL(response.headers.get("location") ?? "");
}

const both = { password: "made-up", username: "someone" };
const failures: ReadonlyArray<readonly [string, () => void, Record<string, string>]> = [
  ["only one of the two fields is filled", () => { setup = ready(); }, { password: "", username: "someone" }],
  ["the server cannot keep sign-ins", () => { setup = ready("needs_configuration", "Configure the instance-level credential key provider first."); }, both],
  ["the form's description cannot be read", () => { setup = async () => { throw new Error("offline"); }; }, both],
  ["the server refuses the sign-in", () => { setup = ready(); save = async () => { throw new StaticSecretValidationError("no"); }; }, both],
];

for (const [name, arrange, typed] of failures) {
  test(`a reconnect stays on its source when ${name}`, async () => {
    for (canAddAccount of [true, false]) {
      arrange();
      const url = await reconnect(typed);
      assert.equal(url.pathname, "/connect/browser-session/example");
      assert.ok(url.searchParams.get("error"));
      assert.equal(url.searchParams.get("connection_id"), "cin_first");
      assert.doesNotMatch(url.href, /made-up/);
    }
  });
}

test("a reconnect that is saved goes on to sign in with the same source", async () => {
  setup = ready();
  save = async () => {};
  const url = await reconnect(both);
  assert.equal(url.pathname, "/connect/browser-session/example/launch");
  assert.equal(url.searchParams.get("connection_id"), "cin_first");
});

test("launch starts a stopped first sign-in and an active reconnect from the stored source status", async () => {
  setup = ready();
  save = async () => {};
  const url = await reconnect(both);
  const { POST } = await import("./[connectorId]/launch/start/route.ts");

  for (sourceStatus of ["draft", "active"] as const) {
    // The reconnect hands off with draft=0 even after a stopped first sign-in.
    // The inverse disagreement also matters if an old add page is opened again.
    const body = new URLSearchParams(url.searchParams);
    if (sourceStatus === "active") body.set("draft", "1");
    const response = await POST(new Request(new URL("launch/start", new URL("./", url)), {
      body, headers: { host: url.host, origin: url.origin }, method: "POST",
    }), { params: Promise.resolve({ connectorId: "example" }) });
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    assert.equal((await response.json()).run_id, "run_reconnect");
  }
  assert.deepEqual(runAdmissions, [{ runAdmission: "browser_enrollment" }, undefined]);
});
