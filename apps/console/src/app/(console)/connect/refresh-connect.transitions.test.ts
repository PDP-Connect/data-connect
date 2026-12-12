// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { LatestAppRead } from "./use-connect-status.ts";
import type { ConnectStatus } from "./connect-status.ts";
import type { ConnectModel } from "./load-connect.ts";

mock.module("next/link", {
  defaultExport: ({ href, children, onClick, className }: { href: string; children: React.ReactNode; onClick?: React.MouseEventHandler; className?: string }) =>
    React.createElement("a", { className, href, onClick }, children),
});
const require = createRequire(import.meta.url);
require.cache[require.resolve("server-only")] = { exports: {} } as NodeModule;
// The stay-on notice reads remote access on its own and has its own tests (settings/stay-on-status.test.tsx).
// Here it would take this page's fetch answers and keep polling, so it renders nothing.
mock.module(new URL("../settings/stay-on-notice.tsx", import.meta.url).href, { namedExports: { StayOnNotice: () => null } });
const provider = import("../components/live-provider.tsx");
const component = import("./refresh-connect.tsx");
const initial: ConnectModel = {
  serverAddress: { kind: "public", address: "https://public.example", mcpUrl: "https://public.example/mcp" },
  apps: [],
  readFailed: false,
  sourceNames: { account: "Spotify at home" },
  waited: [],
};
const pending: ConnectStatus = {
  appId: "chatgpt",
  access: [],
  approvals: [
    {
      approval_id: "request-1",
      kind: "consent",
      object: "approval",
      batch: false,
      client_id: "client-1",
      created_at: "2026-11-28T00:00:00Z",
    },
  ],
  approvalNames: { "request-1": "ChatGPT" },
};
const connected: ConnectStatus = {
  appId: "chatgpt",
  approvals: [],
  approvalNames: {},
  access: [
    {
      client_id: "client-1",
      client_name: "ChatGPT",
      return_host: "chatgpt.com",
      returns_to_this_computer: false,
      domain_control_verified: true,
      reads_last_7_days: 0,
      sources: [
        {
          source: { kind: "connector", id: "spotify", connector_id: "spotify", connection_id: "account" },
          kinds: ["saved_tracks"],
          in_force: true,
          first_issued_at: "2026-11-28T00:00:00Z",
          expires_at: null,
          stopped_at: null,
          stopped_reason: null,
          last_read_at: null,
          grant_ids: ["grant-1"],
          active_grant_ids: ["grant-1"],
          package_ids: [],
        },
      ],
    },
  ],
};

test("an approval completed outside the page between polls updates the waiting page", async (t) => {
  const { RefreshConnect } = await component;
  const { LiveProvider } = await provider;
  const dom = new JSDOM('<div id="root"></div>', { url: "https://public.example/connect-an-app?app=other", pretendToBeVisual: true });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(globalThis, { EventSource: class extends EventTarget { close() { this.dispatchEvent(new Event("close")); } } });
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  const status = { ...connected, appId: "other", access: connected.access.map(app => ({ ...app, client_name: "Practice assistant" })) };
  t.mock.method(globalThis, "fetch", (input: string | URL | Request) => Promise.resolve(Response.json(String(input).startsWith("/api/connect-read?") ? null : status)));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-11-28T00:00:00Z") });
  try {
    await act(async () => { root.render(React.createElement(LiveProvider, { mintAction: async () => ({ eventsPath: "/events" }), children: React.createElement(RefreshConnect, { initial, appId: "other" }) })); await Promise.resolve(); });
    await act(async () => { t.mock.timers.tick(5000); await Promise.resolve(); });
    assert.ok(dom.window.document.body.textContent?.includes("This app can read 1 data source."));
    assert.equal(dom.window.document.querySelector('a[href="/apps"]')?.textContent, "See it in Apps");
    assert.match([...dom.window.document.querySelectorAll('a[href="/apps"]')].find((link) => link.textContent === "See it in Apps")?.className ?? "", /pdpp-btn/, "See it in Apps looks pressable");
    assert.equal(dom.window.document.querySelectorAll('li[data-state="done"]').length, 3);
    assert.ok(!dom.window.document.body.textContent?.includes("Waiting for Another app"));
  } finally {
    await act(async () => root.unmount());
    t.mock.timers.reset();
    dom.window.close();
  }
});

for (const order of ["questions first", "read first"]) test(`Try asking survives the first app read (${order})`, async (t) => {
  const { RefreshConnect } = await component;
  const dom = new JSDOM('<div id="root"></div>', {
    url: "https://public.example/connect-an-app?app=chatgpt",
    pretendToBeVisual: true,
  });
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  const urls: string[] = [];
  const answers = [pending, connected];
  const { LiveProvider } = await provider;
  let channel: EventTarget | undefined;
  const setTestChannel = (source?: EventTarget) => {
    channel = source;
  };
  const firstRead = { count: 4, sourceNames: ["Field journal"], records: [], recordsFailed: false, now: Date.parse("2026-11-28T00:00:00Z") };
  let latest: LatestAppRead = order === "read first" ? firstRead : null;
  const questions = { questions: ["What’s new in my saved tracks?"] };
  let answerQuestions: (response: Response) => void = () => {};
  const delayedQuestions = new Promise<Response>((resolve) => { answerQuestions = resolve; });
  class TestEventSource extends EventTarget {
    constructor() {
      super();
      setTestChannel(this);
    }
    close() {
      setTestChannel();
    }
  }
  Object.assign(globalThis, { EventSource: TestEventSource });
  t.mock.method(globalThis, "fetch", (input: string | URL | Request) => {
    // The page also asks whether a sign-in service is on (to name its button); that is not a status read.
    if (String(input).startsWith("/owner/provider")) return Promise.resolve(Response.json({ provider: null }));
    const url = String(input);
    urls.push(url);
    if (url.startsWith("/api/connect-questions?")) {
      return order === "read first" ? delayedQuestions : Promise.resolve(Response.json(questions));
    }
    return Promise.resolve(Response.json(url.startsWith("/api/connect-read?") ? latest : answers.shift()));
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-11-28T00:00:00Z") });
  try {
    await act(async () => {
      root.render(React.createElement(LiveProvider, {
        mintAction: async () => ({ eventsPath: "/events" }),
        children: React.createElement(RefreshConnect, { initial, appId: "chatgpt" }),
      }));
      await Promise.resolve();
    });
    assert.ok(dom.window.document.body.textContent?.includes("Waiting for ChatGPT to ask"));
    await act(async () => {
      t.mock.timers.tick(5000);
      await Promise.resolve();
    });
    assert.equal(
      dom.window.document.querySelector('a[href="/apps/approvals/request-1"]')?.textContent,
      "See what it wants to read"
    );
    await act(async () => {
      t.mock.timers.tick(5000);
      await Promise.resolve();
    });
    assert.ok(urls.includes("/api/connect-read?grant=grant-1"));
    assert.ok(urls.includes("/api/connect-questions?client=client-1"));
    if (order === "read first") {
      await act(async () => t.mock.timers.tick(1));
      assert.match(dom.window.document.body.textContent ?? "", /just read your data/);
      assert.doesNotMatch(dom.window.document.body.textContent ?? "", /Try asking/);
      await act(async () => answerQuestions(Response.json(questions)));
    } else {
      assert.ok(dom.window.document.body.textContent?.includes("can read your data now"));
      assert.ok(dom.window.document.body.textContent?.includes("Spotify at home"));
      assert.match(dom.window.document.body.textContent ?? "", /Try asking.*What’s new in my saved tracks/);
      latest = firstRead;
      assert.ok(channel);
      await act(async () => {
        channel?.dispatchEvent(new MessageEvent("invalidate", { data: JSON.stringify({ topic: "app-reads", revision: "r1" }) }));
        await Promise.resolve();
      });
      await act(async () => {
        t.mock.timers.tick(1);
        await Promise.resolve();
      });
    }
    assert.ok(dom.window.document.body.textContent?.includes("just read your data"));
    assert.ok(dom.window.document.body.textContent?.includes("It read 4 records from Field journal."));
    assert.match(dom.window.document.body.textContent ?? "", /Try asking.*What’s new in my saved tracks/);
    await act(async () => {
      t.mock.timers.tick(60_000);
      await Promise.resolve();
    });
    assert.deepEqual(urls.filter(url => url.startsWith("/api/connect-status")), ["/api/connect-status?app=chatgpt", "/api/connect-status?app=chatgpt"]);

  } finally {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    t.mock.timers.reset();
    dom.window.close();
  }
});

test("the chooser and a page whose wait ended in an approval never poll", async (t) => {
  const { RefreshConnect } = await component;
  const { connectionApps } = await import("./connect-status.ts");
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  const fetch = t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("unexpected polling")));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-11-28T00:00:00Z") });
  try {
    await act(async () => {
      root.render(React.createElement(RefreshConnect, { initial }));
      await Promise.resolve();
    });
    await act(async () => {
      t.mock.timers.tick(60_000);
      await Promise.resolve();
    });
    assert.equal(fetch.mock.callCount(), 0);
    await act(async () => {
      root.render(
        React.createElement(RefreshConnect, {
          key: "connected",
          initial: { ...initial, apps: connectionApps(connected), waited: ["client-1"] },
          appId: "chatgpt",
        })
      );
      await Promise.resolve();
    });
    await act(async () => {
      t.mock.timers.tick(60_000);
      await Promise.resolve();
    });
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    t.mock.timers.reset();
    dom.window.close();
  }
});

test("a verified same-name grant of another app does not stop the wait", async (t) => {
  const { RefreshConnect } = await component;
  const { connectionApps } = await import("./connect-status.ts");
  const other = { ...connected, access: connected.access.map(app => ({ ...app, client_id: "someone-else", domain_control_verified: true })) };
  const dom = new JSDOM('<div id="root"></div>', { url: "https://public.example/connect-an-app?app=chatgpt", pretendToBeVisual: true });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  const fetch = t.mock.method(globalThis, "fetch", (input: string | URL | Request) => Promise.resolve(Response.json(String(input).startsWith("/owner/provider") ? { provider: null } : other)));
  // Status reads only: the page also asks whether a sign-in service is on, to name its button.
  const statusReads = () => fetch.mock.calls.filter(call => !String(call.arguments[0]).startsWith("/owner/provider")).length;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-11-28T00:00:00Z") });
  try {
    await act(async () => root.render(React.createElement(RefreshConnect, { initial: { ...initial, apps: connectionApps(other) }, appId: "chatgpt" })));
    await act(async () => { t.mock.timers.tick(5000); await Promise.resolve(); });
    assert.equal(statusReads(), 1);
    assert.match(dom.window.document.body.textContent ?? "", /Add DataConnect in ChatGPT/);
    await act(async () => { t.mock.timers.tick(5000); await Promise.resolve(); });
    assert.equal(statusReads(), 2);
    assert.ok(!dom.window.document.body.textContent?.includes("can read your data now"));
  } finally { await act(async () => root.unmount()); t.mock.timers.reset(); dom.window.close(); }
});

test("only an app approved from this page's wait enters the completion state", async () => {
  const { approvedFromWait, connectionApps } = await import("./connect-status.ts");
  const apps = connectionApps(connected);
  assert.deepEqual(approvedFromWait(apps, []), []);
  assert.deepEqual(approvedFromWait(apps, ["client-1"]), apps);
  const stillWaiting = connectionApps({ ...connected, approvals: pending.approvals });
  assert.deepEqual(approvedFromWait(stillWaiting, ["client-1"]), []);
});

test("review saves the request in the current address before navigation", async () => {
  const { ConnectView } = await import("./connect-page.tsx");
  const { connectionApps } = await import("./connect-status.ts");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://public.example/connect-an-app?app=chatgpt" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(ConnectView, { serverAddress: initial.serverAddress, appId: "chatgpt", apps: connectionApps(pending) })));
    const link = [...dom.window.document.querySelectorAll("a")].find((item) => item.textContent?.includes("See what it wants to read"));
    assert.ok(link);
    link.addEventListener("click", (event) => event.preventDefault());
    await act(async () => { link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); });
    assert.equal(new URL(dom.window.location.href).searchParams.get("request"), "request-1");
    assert.equal(link.getAttribute("href"), "/apps/approvals/request-1");
  } finally { await act(async () => root.unmount()); dom.window.close(); }
});

test("returning with a request loads its outcome and start again clears it", async (t) => {
  const { RefreshConnect } = await component;
  const { LiveProvider } = await provider;
  const dom = new JSDOM('<div id="root"></div>', { url: "https://public.example/connect-an-app?app=chatgpt&request=appr_0000000000000001" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request) => Promise.resolve(Response.json(
    String(input).startsWith("/api/connect-outcome?") ? { state: "refused", name: "Example", address: null } : pending
  )));
  try {
    await act(async () => {
      const providerProps = { mintAction: async () => ({ eventsPath: "/events" }) } as React.ComponentProps<typeof LiveProvider>;
      const connect = React.createElement(RefreshConnect, { initial, appId: "chatgpt", requestId: "appr_0000000000000001" });
      root.render(React.createElement(LiveProvider, providerProps, connect));
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.match(dom.window.document.body.textContent ?? "", /You did not allow this app/);
    const link = [...dom.window.document.querySelectorAll("a")].find((item) => item.textContent === "Start again");
    assert.ok(link);
    assert.equal(link.getAttribute("href"), "/connect-an-app?app=chatgpt");
    link.addEventListener("click", (event) => event.preventDefault());
    await act(async () => { link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); });
    assert.doesNotMatch(dom.window.document.body.textContent!, /You did not allow this app/);
  } finally { await act(async () => root.unmount()); dom.window.close(); }
});

test("a waiting request refreshes its outcome after the existing status refresh", async (t) => {
  const { RefreshConnect } = await component;
  const { LiveProvider } = await provider;
  const dom = new JSDOM('<div id="root"></div>', { url: "https://public.example/connect-an-app?app=chatgpt&request=appr_0000000000000001", pretendToBeVisual: true });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  let outcomeReads = 0;
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url.startsWith("/api/connect-outcome?")) {
      outcomeReads++;
      return Promise.resolve(Response.json(outcomeReads === 1
        ? { state: "waiting", name: "Example", address: null }
        : { state: "refused", name: "Example", address: null }));
    }
    return Promise.resolve(Response.json(pending));
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-11-28T00:00:00Z") });
  try {
    await act(async () => {
      const providerProps = { mintAction: async () => ({ eventsPath: "/events" }) } as React.ComponentProps<typeof LiveProvider>;
      const connect = React.createElement(RefreshConnect, { initial, appId: "chatgpt", requestId: "appr_0000000000000001" });
      root.render(React.createElement(LiveProvider, providerProps, connect));
      await Promise.resolve();
    });
    assert.match(dom.window.document.body.textContent ?? "", /Waiting for ChatGPT to ask/);
    await act(async () => { t.mock.timers.tick(5000); await Promise.resolve(); await Promise.resolve(); });
    assert.ok(urls.includes("/api/connect-status?app=chatgpt&request=appr_0000000000000001"));
    assert.equal(outcomeReads, 2);
    assert.match(dom.window.document.body.textContent ?? "", /You did not allow this app/);
  } finally {
    await act(async () => root.unmount());
    t.mock.timers.reset();
    dom.window.close();
  }
});

test("an approved outcome requests questions for its exact registration and reads the matching app", async (t) => {
  const { RefreshConnect } = await component;
  const { LiveProvider } = await provider;
  const { buildAppPractice } = await import("../apps/app-practice.ts");
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading");
  assert.ok(base);
  const apps = [
    { ...base, name: "Example", clientIds: ["client-match"], grantIds: ["grant-match"] },
    { ...base, name: "Other", hrefId: "other", clientIds: ["client-other"], grantIds: ["grant-other"] },
  ];
  const dom = new JSDOM('<div id="root"></div>', { url: "https://public.example/connect-an-app?app=chatgpt&request=appr_0000000000000001", pretendToBeVisual: true });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url.startsWith("/api/connect-outcome?")) return Promise.resolve(Response.json({ state: "approved", name: "Example", address: null, clientId: "client-match" }));
    if (url.startsWith("/api/connect-questions?")) return Promise.resolve(Response.json({ questions: [] }));
    if (url.startsWith("/api/connect-read?")) return Promise.resolve(Response.json({ count: 1, sourceNames: [], records: [], recordsFailed: false, now: Date.now() }));
    return Promise.resolve(Response.json(pending));
  });
  try {
    await act(async () => {
      const providerProps = { mintAction: async () => ({ eventsPath: "/events" }) } as React.ComponentProps<typeof LiveProvider>;
      const connect = React.createElement(RefreshConnect, { initial: { ...initial, apps }, appId: "chatgpt", requestId: "appr_0000000000000001" });
      root.render(React.createElement(LiveProvider, providerProps, connect));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.ok(urls.includes("/api/connect-read?grant=grant-match"));
    assert.deepEqual(urls.filter((url) => url.startsWith("/api/connect-questions?")), ["/api/connect-questions?client=client-match"]);
    assert.ok(!urls.some((url) => url.includes("grant-other")));
    assert.match(dom.window.document.body.textContent ?? "", /It read 1 record/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test("redirected or non-JSON outcome responses do not become terminal outcomes", async (t) => {
  const { RefreshConnect } = await component;
  const { LiveProvider } = await provider;
  for (const response of [
    { ok: true, redirected: true, json: async () => ({ state: "refused", name: "Example", address: null }) },
    new Response("not json", { status: 200, headers: { "content-type": "text/html" } }),
  ]) {
    const dom = new JSDOM('<div id="root"></div>', { url: "https://public.example/connect-an-app?app=chatgpt&request=appr_0000000000000001" });
    Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
    const container = dom.window.document.getElementById("root");
    assert.ok(container);
    const root = createRoot(container);
    t.mock.method(globalThis, "fetch", () => Promise.resolve(response));
    try {
      await act(async () => {
        const providerProps = { mintAction: async () => ({ eventsPath: "/events" }) } as React.ComponentProps<typeof LiveProvider>;
        const connect = React.createElement(RefreshConnect, { initial, appId: "chatgpt" });
        root.render(React.createElement(LiveProvider, providerProps, connect));
        await Promise.resolve();
      });
      assert.doesNotMatch(dom.window.document.body.textContent ?? "", /You did not allow this app/);
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
      mock.reset();
    }
  }
});
