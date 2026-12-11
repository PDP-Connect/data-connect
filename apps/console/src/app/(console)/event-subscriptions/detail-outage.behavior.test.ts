// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
let failure: unknown;
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, { namedExports: {
  RefNotFoundError: class extends Error {},
  getClientEventSubscription: async () => { if (failure) throw failure; return null; },
  listGrants: async () => ({ data: [] }), listOwnerIssuedClients: async () => ({ data: [] }),
} });
mock.module(new URL("./webhook-view.tsx", import.meta.url).href, { namedExports: { WebhookDetail: () => null } });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
test("webhook detail distinguishes an outage from absence and navigation", async () => {
  const { ReferenceServerUnreachableError } = await import("../lib/owner-token.ts");
  const { default: Page } = await import("./[subscriptionId]/page.tsx");
  const props = { params: Promise.resolve({ subscriptionId: "sub/a" }), searchParams: Promise.resolve({}) };
  failure = new ReferenceServerUnreachableError("offline", undefined);
  const html = renderToStaticMarkup(await Page(props));
  assert.match(html, /Could not load this webhook/);
  assert.match(html, /href="\/event-subscriptions\/sub%2Fa"/);
  failure = Object.assign(Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
  await assert.rejects(Page(props), error => error === failure);
  failure = null;
  await assert.rejects(Page(props), error => typeof error === "object" && error !== null && "digest" in error && String(error.digest).includes("404"));
});
