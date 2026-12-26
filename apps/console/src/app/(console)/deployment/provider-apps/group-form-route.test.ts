// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The sign-in apps page draws what the server's list route sends. The form used to read a field
 * list under a name the route never sends, so any listed group threw while the page was drawn and
 * the person saw "Server checks couldn't load." This test takes the group from the real GET route
 * and draws the real form with it.
 */

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type MountRefProviderAppConfigContext,
  mountRefProviderAppConfigGet,
  type ProviderIdentityGroupDescriptor,
} from "../../../../../../../reference-implementation/server/routes/ref-provider-app-config.ts";
import type { ProviderAppConfigListResponse } from "../../lib/ref-client.ts";
import { GroupForm } from "./group-form.tsx";

// The node:test transform uses the classic JSX runtime here (see identity-display.test.ts).
(globalThis as { React?: typeof React }).React = React;

const GROUP: ProviderIdentityGroupDescriptor = {
  connectors: ["Fixture One", "Fixture Two"],
  fields: [
    { label: "Client ID", logicalKey: "client_id", secret: false },
    { label: "Client secret", logicalKey: "client_secret", secret: true },
  ],
  identityGroup: "shared-fixture-app",
  providerIdentityLabel: "Fixture account access",
  signIn: { host: "provider.example", version: "version-1" },
};

type Handler = (req: { query?: Record<string, string> }, res: unknown) => Promise<unknown>;

/** GET /_ref/provider-app-config (the list) with one group whose keys in `stored` are saved. */
async function listFromRoute(
  stored: readonly string[],
  {
    encryptionKeyMissing = false,
    group = GROUP,
    unreadable = [],
  }: { encryptionKeyMissing?: boolean; group?: typeof GROUP; unreadable?: readonly string[] } = {}
): Promise<ProviderAppConfigListResponse> {
  const passThrough = (_req: unknown, _res: unknown, next?: unknown) => (typeof next === "function" ? next() : undefined);
  const ctx: MountRefProviderAppConfigContext = {
    createRequestProviderAppConfigStore: () => ({
      readKeys: () => Promise.resolve({ configured: [...stored], encryptionKeyMissing, unreadable }),
      setMany: () => Promise.resolve(),
    }),
    handleError: (_res, err) => {
      throw err;
    },
    listProviderIdentityGroups: () => Promise.resolve([group]),
    pdppError: (_res, _status, _code, message) => {
      throw new Error(message);
    },
    requireOwnerSession: passThrough,
    requireServerAdmin: passThrough,
    resolveProviderIdentityGroup: () => Promise.resolve(group),
  };
  let handler: Handler | null = null;
  const app = {
    get(_path: string, ...handlers: unknown[]) {
      handler = handlers.at(-1) as Handler;
      return app;
    },
    post() {
      return app;
    },
  };
  mountRefProviderAppConfigGet(app, ctx);
  assert.ok(handler, "the GET route was mounted");
  let body: unknown;
  const res = {
    json(value: unknown) {
      body = value;
      return res;
    },
    status() {
      return res;
    },
  };
  await (handler as Handler)({ query: {} }, res);
  return body as ProviderAppConfigListResponse;
}

function draw(list: ProviderAppConfigListResponse): string {
  const [group] = list.groups;
  assert.ok(group, "the route lists the group");
  return renderToStaticMarkup(GroupForm({ action: () => undefined, group }));
}

test("a sign-in app the server lists draws its form with every field", async () => {
  const html = draw(await listFromRoute([]));
  assert.match(html, />Fixture account access</);
  assert.match(html, />Client ID</);
  assert.match(html, />Client secret</);
  assert.match(html, /name="field_client_id"/);
  assert.match(html, /name="field_client_secret"[^>]*type="password"|type="password"[^>]*name="field_client_secret"/);
  assert.match(html, />Missing</);
  assert.match(html, />Save</);
});

test("a saved sign-in app draws as configured, with Update", async () => {
  const html = draw(await listFromRoute(["client_id", "client_secret"]));
  assert.doesNotMatch(html, />Missing</);
  assert.match(html, />Update</);
  assert.match(html, /Leave blank to keep the current value/);
});

test("the form says where the details go, and sends back which address it showed", async () => {
  const html = draw(await listFromRoute([]));
  assert.match(html, /these details go to <strong>provider\.example<\/strong>/);
  assert.match(html, /name="sign_in_version"[^>]*value="version-1"/);
  assert.match(html, /Used by Fixture One and Fixture Two\./);
  const none = draw(await listFromRoute([], { group: { ...GROUP, signIn: null } }));
  assert.match(none, /can’t be saved now/);
});

test("a saved value that cannot be read any more is not called configured", async () => {
  const html = draw(await listFromRoute(["client_id"], { unreadable: ["client_secret"] }));
  assert.match(html, /The saved value can’t be read any more\. Enter it again\./);
  assert.match(html, />Save</);
});

test("without the server's encryption key, the form names the key and does not ask for the values again", async () => {
  const html = draw(await listFromRoute([], { encryptionKeyMissing: true, unreadable: ["client_secret"] }));
  assert.match(html, /The saved value can’t be read without the encryption key\./);
  assert.match(html, /the server has no encryption key\. Set PDPP_CREDENTIAL_ENCRYPTION_KEY/);
  assert.doesNotMatch(html, /Enter it again/);
});
