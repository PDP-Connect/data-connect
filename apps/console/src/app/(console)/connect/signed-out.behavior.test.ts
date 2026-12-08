// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { assertOwnerResponse, isSignedOutResponse, SignedOutError } from "../lib/owner-fetch.ts";
import type { ConnectModel } from "./load-connect.ts";

mock.module("next/link", {
  defaultExport: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement("a", { href }, children),
});
const require = createRequire(import.meta.url);
require.cache[require.resolve("server-only")] = { exports: {} } as NodeModule;
const provider = import("../components/live-provider.tsx");
const component = import("./refresh-connect.tsx");
const initial: ConnectModel = { serverAddress: { kind: "public", address: "https://public.example", mcpUrl: "https://public.example/mcp" }, apps: [], readFailed: false, heldKinds: [], heldSources: [], waited: [] };

function responseFor(status: number, extra: { redirected?: boolean; url?: string } = {}): Response {
  const response = new Response("{}", { status });
  Object.defineProperty(response, "redirected", { value: extra.redirected ?? false });
  Object.defineProperty(response, "url", { value: extra.url ?? "https://public.example/api/connect-status?app=chatgpt" });
  return response;
}

test("a 401, or a redirect into the sign-in page, is signed out; every other failure is not", () => {
  assert.equal(isSignedOutResponse(responseFor(401)), true);
  assert.equal(isSignedOutResponse(responseFor(200, { redirected: true, url: "https://public.example/owner/login?return_to=%2Fconnect" })), true);
  assert.equal(isSignedOutResponse(responseFor(500)), false);
  assert.equal(isSignedOutResponse(responseFor(200, { redirected: true, url: "https://elsewhere.example/" })), false);
  assert.throws(() => assertOwnerResponse(responseFor(401), "x"), SignedOutError);
  assert.throws(() => assertOwnerResponse(responseFor(500), "Connection status unavailable"), (e) => !(e instanceof SignedOutError));
});

async function openConnect(t: test.TestContext, answer: () => Response) {
  const { RefreshConnect } = await component;
  const { LiveProvider } = await provider;
  const dom = new JSDOM('<div id="root"></div>', { url: "https://public.example/connect-an-app?app=chatgpt", pretendToBeVisual: true });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  class QuietEventSource extends EventTarget { close() {} }
  Object.assign(globalThis, { EventSource: QuietEventSource });
  let reads = 0;
  t.mock.method(globalThis, "fetch", () => { reads += 1; return Promise.resolve(answer()); });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const root = createRoot(dom.window.document.getElementById("root")!);
  await act(async () => {
    root.render(React.createElement(LiveProvider, { mintAction: async () => ({ eventsPath: "/events" }), children: React.createElement(RefreshConnect, { initial, appId: "chatgpt" }) }));
    await Promise.resolve();
  });
  await act(async () => { t.mock.timers.tick(5000); await Promise.resolve(); });
  t.after(async () => { await act(async () => { root.unmount(); await Promise.resolve(); }); t.mock.timers.reset(); });
  return { dom, reads: () => reads, text: () => dom.window.document.body.textContent ?? "", tick: (ms: number) => act(async () => { t.mock.timers.tick(ms); await Promise.resolve(); }) };
}

test("an open Connect view whose session ended says so, offers Sign in again, and stops polling", async (t) => {
  const view = await openConnect(t, () => responseFor(401));
  assert.match(view.text(), /You were signed out\./);
  assert.doesNotMatch(view.text(), /Couldn.t load app requests/);
  const signIn = [...view.dom.window.document.querySelectorAll("a")].find((a) => a.textContent === "Sign in again");
  assert.ok(signIn);
  assert.match(signIn.getAttribute("href") ?? "", /^\/owner\/login\?return_to=/);
  const after = view.reads();
  await view.tick(120_000);
  assert.equal(view.reads(), after, "no further reads once signed out");
});

test("an open Connect view that cannot reach the server keeps today's wording and keeps trying", async (t) => {
  const view = await openConnect(t, () => responseFor(500));
  assert.match(view.text(), /Couldn.t load app requests/);
  assert.doesNotMatch(view.text(), /signed out/i);
  const after = view.reads();
  await view.tick(120_000);
  assert.ok(view.reads() > after, "it keeps polling");
});
