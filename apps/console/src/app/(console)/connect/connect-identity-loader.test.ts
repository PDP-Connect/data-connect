// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The words on Connect's waiting request, from the server read through the page: only what DataConnect read
// is claimed, and each fact keeps the place it came from.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

Object.assign(globalThis, { React });
type Row = Record<string, unknown>;
let registrations: Row[] = [];
let pending: Row[] = [];
let reviewName: string | undefined;
mock.module("server-only", { namedExports: {} });
mock.module("../lib/ref-client.ts", { namedExports: {
  listAppAccess: async () => ({ data: registrations }),
  listPendingApprovals: async () => ({ data: pending }),
  getPendingApprovalReview: async (id: string) => ({ kind: "consent", approval_review: { client: {
    client_id: pending.find((row) => row.approval_id === id)?.client_id,
    registration_mode: "client_id_metadata_document",
    client_display: reviewName ? { name: reviewName } : undefined,
  } } }),
} });
const modules = Promise.all([import("./load-connect-status.ts"), import("./connect-status.ts"), import("./connect-page.tsx")]);

const request = (client: Row | null): Row => ({
  approval_id: "request-1", client_id: "https://notes.example/meta", kind: "consent", object: "approval", batch: false,
  created_at: "2026-12-08T10:00:00Z", client,
});
const registration = (over: Row): Row => ({
  client_id: "https://notes.example/meta", client_name: "notes.example", client_name_source: "client_id",
  return_host: "notes.example", return_host_from: "web_redirect", returns_to_this_computer: false,
  reads_last_7_days: 0, sources: [], ...over,
});

async function connectHtml() {
  const [{ loadAppsForConnect }, { connectionApps }, { ConnectView }] = await modules;
  const apps = connectionApps(await loadAppsForConnect("chatgpt"));
  const html = renderToStaticMarkup(React.createElement(ConnectView, {
    apps, appId: "chatgpt",
    serverAddress: { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp" },
  }));
  return { apps, html };
}

test("a name DataConnect made from the client id is not shown as a name the app gave", async () => {
  registrations = [registration({})];
  pending = [request({ display_name: null, verified_domain: null, return_host: "notes.example", registered_at: null })];
  reviewName = undefined;
  const { apps, html } = await connectHtml();
  assert.equal(apps[0]?.nameGiven, false);
  assert.doesNotMatch(html, /Says it is notes\.example/);
  assert.match(html, /An app that gave no name\./);
});

test("a name the app gave to an earlier registration is still the name shown", async () => {
  registrations = [registration({ client_name: "Notes", client_name_source: "registration" })];
  pending = [request({ display_name: null, verified_domain: null, return_host: "notes.example", registered_at: null })];
  reviewName = undefined;
  const { html } = await connectHtml();
  assert.match(html, /Says it is Notes\./);
});

test("the address DataConnect checked and the address the browser returns to stay apart", async () => {
  registrations = [];
  pending = [request({ display_name: "ChatGPT", verified_domain: "chatgpt.com", return_host: "elsewhere.example", registered_at: null })];
  reviewName = "ChatGPT";
  const { apps, html } = await connectHtml();
  assert.equal(apps[0]?.verifiedHost, "chatgpt.com");
  assert.equal(apps[0]?.place, "elsewhere.example");
  assert.match(html, /ChatGPT · verified at chatgpt\.com/);
  assert.match(html, /After you approve, you go back to elsewhere\.example\./);
});

test("an unverified request still names where the browser returns", async () => {
  registrations = [];
  pending = [request({ display_name: "ChatGPT", verified_domain: null, return_host: "elsewhere.example", registered_at: null })];
  reviewName = "ChatGPT";
  const { html } = await connectHtml();
  assert.match(html, /Says it is ChatGPT\./);
  assert.match(html, /After you approve, you go back to elsewhere\.example\./);
});

test("a request whose client could not be read says what the app says it is and claims no address", async () => {
  registrations = [registration({ client_name: "Notes", client_name_source: "registration" })];
  pending = [request(null)];
  reviewName = "Notes";
  const { html } = await connectHtml();
  assert.match(html, /Says it is Notes\./);
  assert.match(html, /DataConnect can(?:&#x27;|')t tell where you go after you approve\./);
  assert.doesNotMatch(html, /Could not check who is asking|verified at|No address given|go back to/);
});
