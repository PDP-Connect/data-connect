// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

let labelFailed = true;
const redirect = Object.assign(Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
let detailFailure: Error | null = Object.assign(Error("detail offline"), { name: "ReferenceServerUnreachableError" });
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, { namedExports: {
  listClientEventSubscriptions: async () => ({ data: [{ subscription_id: "sub/a", client_id: "app" }] }),
  getClientEventSubscription: async () => { if (detailFailure) throw detailFailure; return null; },
  listGrants: async () => { if (labelFailed) throw Error("label offline"); return { data: [] }; },
  listOwnerIssuedClients: async () => ({ data: [] }),
} });
mock.module(new URL("./webhook-view.tsx", import.meta.url).href, { namedExports: { WebhookList: ({ rows }: { rows: unknown[] }) => React.createElement("p", null, `${rows.length} webhook`) } });
test("a failed selected webhook read keeps the list and retries the same selection", async () => {
  const { default: Page } = await import("../webhooks/page.tsx");
  const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ peek: "sub/a", status: "active", client_id: "app" }) }));
  const document = new JSDOM(html).window.document;
  const status = document.querySelector<HTMLSelectElement>('select[name="status"]');
  assert.ok(status?.form);
  assert.equal(status.form.getAttribute("action"), "/webhooks");
  assert.equal(status.form.method, "get");
  assert.deepEqual([...status.options].map((option) => option.value), [
    "", "active", "pending_verification", "disabled", "disabled_failure",
  ]);
  assert.equal(status.value, "active");
  document.defaultView?.close();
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

test("ordinary webhook rows distinguish unavailable scope from absent scope", async () => {
  const { default: Page } = await import("../webhooks/page.tsx");
  labelFailed = false;
  detailFailure = Object.assign(Error("offline"), { name: "ReferenceServerUnreachableError" });
  const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ status: "active" }) }));
  assert.match(html, /1 webhook/);
  assert.match(html, /Could not load scope for some webhooks/);
  assert.match(html, /href="\/webhooks\?status=active"/);
  detailFailure = null;
  const absent = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
  assert.doesNotMatch(absent, /Could not load scope/);
  detailFailure = Error("unexpected");
  await assert.rejects(Page({ searchParams: Promise.resolve({}) }), /unexpected/);
});
