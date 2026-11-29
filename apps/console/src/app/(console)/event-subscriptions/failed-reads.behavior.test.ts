// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

let labelFailed = true;
const redirect = Object.assign(Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
let detailFailure: Error = Error("detail offline");
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, { namedExports: {
  listClientEventSubscriptions: async () => ({ data: [{ subscription_id: "sub/a", client_id: "app" }] }),
  getClientEventSubscription: async () => { throw detailFailure; },
  listGrants: async () => { if (labelFailed) throw Error("label offline"); return { data: [] }; },
  listOwnerIssuedClients: async () => ({ data: [] }),
} });
mock.module(new URL("./webhook-view.tsx", import.meta.url).href, { namedExports: { WebhookList: ({ rows }: { rows: unknown[] }) => React.createElement("p", null, `${rows.length} webhook`) } });
test("a failed selected webhook read keeps the list and retries the same selection", async () => {
  const { default: Page } = await import("./page.tsx");
  const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ peek: "sub/a", status: "active", client_id: "app" }) }));
  assert.match(html, /1 webhook/);
  assert.match(html, /Could not load this webhook/);
  assert.match(html, /peek=sub%2Fa/);
  assert.match(html, /status=active/);
  assert.match(html, /App names could not be loaded/);
  labelFailed = false;
  const unnamed = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
  assert.doesNotMatch(unnamed, /App names could not be loaded/);
  detailFailure = redirect;
  await assert.rejects(Page({ searchParams: Promise.resolve({ peek: "sub/a" }) }), error => error === redirect);
});
