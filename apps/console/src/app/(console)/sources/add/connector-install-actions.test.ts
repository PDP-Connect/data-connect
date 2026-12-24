// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { connectorInstallStatusFixture } from "../../lib/connector-install-fixtures.ts";

const installed = connectorInstallStatusFixture.data[0];
const staleDigest = `sha256:${"1".repeat(64)}`;
const revision = `sha256:${"a".repeat(64)}`;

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
// Installs are writes: they carry the admin's own session cookie and CSRF pair, never the owner bearer.
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: (name: string) => (name === "pdpp_owner_csrf" ? { value: "fixture-csrf" } : undefined) }),
  },
});
mock.module("../../lib/owner-token.ts", {
  namedExports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    getAsInternalUrl: () => "http://as.invalid",
    getOwnerSessionCookieHeader: async () => "pdpp_owner_session=fixture-session",
    getOwnerToken: async () => "fixture-owner",
    getRsInternalUrl: () => "http://rs.invalid",
    ReferenceServerUnreachableError: class extends Error {},
    ResourceServerHttpError: class extends Error {
      constructor(_path: string, _status: number, message: string) { super(message); }
    },
  },
});
const actions = import("./connector-install-actions.ts");
const definitionActions = import("./connector-definition-actions.ts");

test("remove definition sends the browser admin session and the exact id and revision", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ object: "connector_definition_removal", data: { connector_id: "practice" } }));
  const { removeConnectorDefinitionAction } = await definitionActions;
  assert.deepEqual(await removeConnectorDefinitionAction("practice", revision), { ok: true });
  const [url, init] = request.mock.calls[0]!.arguments;
  assert.ok(init);
  assert.equal(url, "http://rs.invalid/v1/owner/connector-install/definitions/remove");
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(String(init.body)), { connector_id: "practice", definition_revision: revision });
  const headers = new Headers(init.headers);
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("x-pdpp-csrf"), "fixture-csrf");
  assert.equal(headers.get("cookie"), "pdpp_owner_session=fixture-session; pdpp_owner_csrf=fixture-csrf");
});

test("remove definition reports when a data source began using it", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { code: "connector_definition_in_use", message: "Fixture refusal." } }, { status: 409 }));
  const { removeConnectorDefinitionAction } = await definitionActions;
  assert.deepEqual(await removeConnectorDefinitionAction("practice", revision), { ok: false, reason: "in_use" });
});

test("colliding added definition rows post their own id and revision and show a stale choice honestly", async (t) => {
  const [{
    buildAddSourceList,
  }, { AddSourceList }, { installed: installedSource, ynab }, { createRoot }] = await Promise.all([
    import("./add-source-list-model.ts"), import("./add-source-list.tsx"), import("./add-flow-fixtures.ts"), import("react-dom/client"),
  ]);
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/data-sources/add" });
  const globals = { React, self: dom.window, window: dom.window, document: dom.window.document, Event: dom.window.Event, FormData: dom.window.FormData, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => {
    await React.act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });
  const fixtures = [
    { id: "practice-source", name: "First Archive", origin: "added_on_server" as const, revision },
    { id: "practice_source", name: "Second Archive", origin: "added_on_server" as const, revision: `sha256:${"b".repeat(64)}` },
  ];
  const model = buildAddSourceList({
    catalog: fixtures.map((fixture) => ({ ...ynab, connectorKey: fixture.id, displayName: fixture.name,
      definition: { connectorId: fixture.id, origin: fixture.origin, removal: "available", revision: fixture.revision } })),
    existingAccountsUnavailable: false,
    catalogTransientlyUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: (entry) => installedSource(entry.connectorKey),
  });
  let attempt = 0;
  const request = t.mock.method(globalThis, "fetch", async () => ++attempt === 1
    ? Response.json({ error: { code: "connector_definition_changed", message: "fixture" } }, { status: 409 })
    : Response.json({ object: "connector_definition_removal", data: {} }));
  await React.act(async () => root.render(React.createElement(AddSourceList, { model, query: "" })));
  const [first, second] = fixtures.map(({ id }) => container.querySelector(`[data-testid="add-source-row-${id}"]`)!);
  assert.equal(first?.querySelector('[data-testid="definition-origin"]')?.textContent, "You added this data source yourself. DataConnect has not checked it.");
  assert.equal(second?.querySelector('[data-testid="definition-origin"]')?.textContent, "You added this data source yourself. DataConnect has not checked it.");
  for (const [index, row] of [first, second].entries()) {
    const fixture = fixtures[index]!;
    assert.equal(row?.querySelector("a")?.getAttribute("href"), `/data-sources/add/${fixture.id}`);
    const form = row?.querySelector("form");
    assert.ok(form);
    assert.equal(form.querySelector("button")?.getAttribute("aria-label"), `Remove from this list: ${fixture.name}`);
    // biome-ignore lint/performance/noAwaitInLoops: Submit and observe each row independently in the same mounted list.
    await React.act(async () => { form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
    assert.deepEqual(JSON.parse(String(request.mock.calls[index]?.arguments[1]?.body)), {
      connector_id: fixture.id, definition_revision: fixture.revision,
    });
  }
  assert.equal(request.mock.callCount(), 2);
  assert.equal(first?.querySelector("[role=alert]")?.textContent, "This data source changed. Open this page again to see what it is now.");
  assert.equal(first?.querySelector("button")?.disabled, true);
  assert.equal(second?.querySelector("[role=status]")?.textContent, "Removed from this list.");
});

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
      headers: {
        Cookie: "pdpp_owner_session=fixture-session; pdpp_owner_csrf=fixture-csrf",
        "content-type": "application/json",
        "x-pdpp-csrf": "fixture-csrf",
      },
      method: "POST",
    },
  ]);
});

test("a stale release offers retry without installing the new release automatically", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(
    { error: { code: "connector_add_release_changed", message: "A newer version of this service is available." } },
    { status: 409 }
  ));
  const { installConnectorAction } = await actions;
  const result = await installConnectorAction("github", staleDigest);
  assert.deepEqual(result, { message: "The release changed. Try again to use the newest version.", ok: false, releaseChanged: true });
  assert.equal(request.mock.callCount(), 1);
});

test("an update refused over the source’s identity returns its own reason, matched by code", async (t) => {
  const { updateConnectorAction } = await actions;
  const cases: { body: unknown; status: number; reason: string; message: string }[] = [
    { body: { error: { code: "connector_source_identity_refused", message: "wording that must not matter" } }, status: 409, reason: "source_identity", message: "wording that must not matter" },
    { body: { error: { code: "connector_source_identity_collision", message: "wording that must not matter" } }, status: 409, reason: "source_collision", message: "wording that must not matter" },
    { body: { error: { code: "connector_update_release_changed", message: "wording that must not matter" } }, status: 409, reason: "release_changed", message: "wording that must not matter" },
    // An unknown or missing code is not proof of either refusal, so it keeps the neutral reason.
    { body: { error: { code: "some_future_conflict", message: "future wording" } }, status: 409, reason: "unknown", message: "future wording" },
    { body: { error: { message: "no code at all" } }, status: 409, reason: "unknown", message: "no code at all" },
    // The same words under another status or code are not this refusal.
    { body: { error: { code: "invalid_request", message: "already bound to source" } }, status: 400, reason: "unknown", message: "already bound to source" },
  ];
  for (const { body, status, reason, message } of cases) {
    const request = t.mock.method(globalThis, "fetch", async () => Response.json(body, { status }));
    try {
      assert.deepEqual(await updateConnectorAction("chatgpt", installed.digest), { message, ok: false, reason });
      assert.equal(request.mock.callCount(), 1);
    } finally {
      request.mock.restore();
    }
  }
});

test("an update carries the release the person saw, so the server can refuse a different one", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: installed, object: "connector_install" }, { status: 200 }));
  const { updateConnectorAction } = await actions;
  assert.deepEqual(await updateConnectorAction("github", installed.digest), { ok: true, version: installed.version });
  const init = request.mock.calls[0]?.arguments[1] as { body: string };
  assert.deepEqual(JSON.parse(init.body), { connector_id: "github", digest: installed.digest });
});

test("an update that names no release is refused before any request: every offer shows a version", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ data: installed, object: "connector_install" }));
  const { updateConnectorAction } = await actions;
  const result = await updateConnectorAction("github", "");
  assert.equal(result.ok, false);
  assert.equal(request.mock.callCount(), 0);
});

test("the action returns an install failure when the server cannot register the manifest", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(
    { error: { code: "server_error", message: "Could not register the manifest" } },
    { status: 500 }
  ));
  const { installConnectorAction } = await actions;
  const result = await installConnectorAction("github", installed.digest);
  assert.deepEqual(result, { message: "", ok: false });
});

test("unavailable downloads and full disks return safe reasons", async (t) => {
  const { installConnectorAction } = await actions;
  const cases = [
    {
      code: "registry_unreachable",
      status: 503,
      detail: "Download unavailable",
      expected: { downloadFailed: true, message: "DataConnect couldn’t reach the download. Check your internet connection and try again.", ok: false },
    },
    {
      code: "ENOSPC",
      status: 500,
      detail: "ENOSPC: no space left on device",
      expected: { diskSpace: true, message: "There isn’t enough disk space to install this data source.", ok: false },
    },
  ];
  for (const { code, status, detail, expected } of cases) {
    const request = t.mock.method(globalThis, "fetch", async () => Response.json({ error: { code, message: detail } }, { status }));
    try {
      assert.deepEqual(await installConnectorAction("github", installed.digest), expected);
    } finally {
      request.mock.restore();
    }
  }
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

const REFUSALS = [
  ["connector_download_address_refused", "download_address_refused",
    "DataConnect stopped this download because your network points ghcr.io to an address that isn’t public. A VPN, ad blocker or sign-in page can cause this. Turn it off or try another network, then try again."],
  ["connector_download_proxy_sign_in", "download_proxy_sign_in",
    "DataConnect stopped this download because your network’s proxy asks for a sign-in, and DataConnect doesn’t send one. Try a network or proxy that needs no sign-in."],
  ["connector_download_refused", "download_refused",
    "DataConnect stopped this download because it was sent somewhere it shouldn’t go. A VPN or ad blocker can cause this. Turn it off or try another network, then try again."],
] as const;

test("adding, updating and listing all say what a refused download was", async (t) => {
  let code: string = REFUSALS[0][0];
  t.mock.method(globalThis, "fetch", async (input: string | URL) => String(input).endsWith("/status")
    ? Response.json(connectorInstallStatusFixture)
    : Response.json({ error: { code, message: "ghcr.io resolves to 10.0.0.7" } }, { status: 502 }));
  const { installConnectorAction, updateConnectorAction } = await actions;
  const { getConnectorInstallSnapshot } = await import("../../lib/connector-install-client.ts");
  for (const [sent, reason, sentence] of REFUSALS) {
    code = sent;
    assert.deepEqual(await installConnectorAction("github", installed.digest), { message: sentence, ok: false, refused: true });
    const update = await updateConnectorAction("github", installed.digest);
    assert.equal(update.ok === false && update.reason, reason);
    assert.equal((await getConnectorInstallSnapshot({ allowUnknownStatus: true }).catch((error) => error))?.catalogUnavailableReason, reason);
  }
});
