// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The Remote access card for an address that stays on: it reads the same stay-on status as Home and
// Connect, never lists an address that stopped working, and keeps a Turn off while a close is unconfirmed.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { requestReachability } from "./reachability-client.ts";
import { publicError } from "./reachability-errors.ts";

mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { canOpenOwnerPasswordWindowAction: async () => true, requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./reachability-client.ts", import.meta.url).href, {
  namedExports: {
    requestReachability: async () => {
      throw new Error("Use the test transport");
    },
  },
});

type Result = Awaited<ReturnType<typeof requestReachability>>;
type Call = { url: string; body?: Record<string, unknown> };
const ok = (data: unknown): Result => ({ ok: true, data });
const fail = (code: string): Result => ({ ok: false, ...publicError(code, "server words") });


const iso = (ms: number) => new Date(ms).toISOString();
function route(origin: string | null, over: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    handle: { id: "route-1", generation: 1, kind: "session" },
    origin,
    binding: { authority: "host", remedy: null, target: { known: false, reason: "x" } },
    cleanup: { state: "none", nextAction: null },
    expiresAt: { known: true, value: iso(now + 3_600_000) },
    facts: [],
    hostConfiguration: { target: { known: true, value: "127.0.0.1:37807" } },
    published: origin,
    routeState: "verified",
    state: "usable",
    verification: {
      status: "verified",
      vantage: "public",
      observedAt: iso(now),
      validUntil: { known: true, value: iso(now + 600_000) },
    },
    ...over,
  };
}
const lifecycle = (phase: string) => ({
  handle: { id: "route-1", generation: 1, kind: "session" },
  phase,
  confinement: { known: false },
  cleanup: "none",
  stopRequested: false,
  reason: null,
});
const stateWith = (r: unknown, phase = "verified") =>
  ok({ routes: [r], reasons: {}, starting: false, services: [], lifecycle: lifecycle(phase), operations: [] });

const provider = {
  providerId: "localhost-run",
  label: "Tunnel service",
  reach: "internet",
  transport: "https",
  availability: { session: { state: "available", reason: "" } },
  configuration: { revision: "r1", actions: [], inputRequirements: [], values: {}, credentials: {} },
  facts: [],
  prerequisites: [],
};
const catalog = { catalogRevision: "c1", observedAt: "x", schemaVersion: 1, providers: [provider] };

type Entry = Result | ((call: Call) => Result | Promise<Result>);
async function withScreen<T>(
  pageUrl: string,
  table: Record<string, Entry>,
  run: (screen: {
    calls: Call[];
    press: (label: RegExp) => Promise<void>;
    /** Two clicks in one tick, before React renders the first one's `busy`. */
    pressTwiceAtOnce: (label: RegExp) => Promise<void>;
    text: () => string;
    has: (label: RegExp) => boolean;
  }) => Promise<T>
): Promise<T> {
  const dom = new JSDOM('<div id="root"></div>', { url: pageUrl });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  const calls: Call[] = [];
  const all: Record<string, Entry> = {
    "/catalog": ok(catalog),
    "/host-settings": ok({ known: false, reason: "unavailable" }),
    "/host-capabilities": ok({ "host.platform": { known: true, value: "linux" } }),
    ...table,
  };
  const request = (async (url: string, body?: Record<string, unknown>) => {
    const call = { url, ...(body ? { body } : {}) };
    calls.push(call);
    const hit = all[url.split("?")[0]!];
    if (!hit) return fail("route_not_found");
    return typeof hit === "function" ? hit(call) : hit;
  }) as typeof requestReachability;
  const settle = () => act(async () => {});
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test" })));
    await settle();
    const buttons = () => [...container.querySelectorAll("button")];
    return await run({
      calls,
      text: () => container.textContent ?? "",
      has: (label) => buttons().some((node) => label.test(node.textContent ?? "")),
      press: async (label) => {
        const button = buttons().find((node) => label.test(node.textContent ?? ""));
        assert.ok(button, `no button matching ${label}`);
        await act(async () => button.click());
        await settle();
      },
      pressTwiceAtOnce: async (label) => {
        const button = buttons().find((node) => label.test(node.textContent ?? ""));
        assert.ok(button, `no button matching ${label}`);
        await act(async () => {
          button.click();
          button.click();
        });
        await settle();
      },
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}

const LOCAL = "http://127.0.0.1:37807/settings/remote-access";
const OLD = "https://old-name.example.test";
const NEW = "https://new-name.example.test";
const withStayOn = (routes: unknown[], stayOn: unknown) =>
  ok({ routes, reasons: {}, starting: false, services: [], lifecycle: null, operations: [], stayOn });

test("a stopped address: Off since and the design lead's sentence, the old address as plain text, no Copy, Turn on", async () => {
  const since = new Date().toISOString();
  // The server still lists the carried route with its last address; the card must not.
  const stale = route(OLD, { state: "unverified", routeState: "unverified" });
  const stayOn = { state: "off-since", since, cause: "address_stopped", oldAddress: OLD, routeId: "route-1", exposure: "unknown" };
  await withScreen(LOCAL, { "/state": withStayOn([stale], stayOn) }, async ({ text, has }) => {
    const shown = text();
    assert.match(shown, /Off since [^.]+\. This temporary address stopped working\. Turn it on again to get a new address, then give your assistant the new one\./u);
    assert.ok(shown.includes(`Old address, no longer works: ${OLD}`));
    assert.equal(shown.split(OLD).length - 1, 1, "the old address appears once, under the sentence, not as a listed address");
    assert.ok(!document.querySelector(".rr-g-copy"), "no Copy control on the page for the old address");
    assert.ok(shown.includes("Choose a way"), "the page's own way to turn on is there");
    assert.ok(!has(/^Turn on again$/u), "the card adds no second button of its own");
  });
});

test("a carried address whose close is unconfirmed says so once and is not listed as an address", async () => {
  const stuck = route(OLD, { state: "uncertain", routeState: "cleanup-unconfirmed", cleanup: { state: "unconfirmed", nextAction: null } });
  const stayOn = { state: "cleanup-unconfirmed", routeId: "route-1", exposure: "unknown" };
  await withScreen(LOCAL, { "/state": withStayOn([stuck], stayOn) }, async ({ text }) => {
    assert.equal(text().split("We couldn't confirm your address closed.").length - 1, 1);
    assert.ok(!text().includes(OLD));
  });
});

test("back at a new address: the card lists the new one with Copy and tells apps to use it", async () => {
  const back = route(NEW);
  const stayOn = { state: "on", address: NEW, changedFrom: OLD, routeId: "route-1", exposure: "published" };
  await withScreen(LOCAL, { "/state": withStayOn([back], stayOn) }, async ({ text }) => {
    assert.ok(text().includes("Apps that use the old address can't reach this server. Give them the new one:"));
    assert.ok(document.querySelector(".rr-g-copy"), "the new address has its Copy");
    assert.ok(!text().includes(OLD), "the old address is not shown once it is back");
  });
});
