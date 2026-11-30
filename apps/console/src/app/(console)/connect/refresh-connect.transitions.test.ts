// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConnectStatus } from "./connect-status.ts";
import type { ConnectModel } from "./load-connect.ts";

mock.module("next/link", {
  defaultExport: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href }, children),
});
const component = import("./refresh-connect.tsx");
const initial: ConnectModel = {
  origin: "https://public.example",
  apps: [],
  readFailed: false,
  heldKinds: [],
  heldSources: [],
  sourceNames: { account: "Spotify at home" },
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
  approvalClients: {},
  approvalNames: { "request-1": "ChatGPT" },
};
const connected: ConnectStatus = {
  appId: "chatgpt",
  approvals: [],
  approvalClients: {},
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

test("a waiting assistant shows its approval and verified matching app grant without a page refresh", async (t) => {
  const { RefreshConnect } = await component;
  const dom = new JSDOM('<div id="root"></div>', {
    url: "https://public.example/connect?app=chatgpt",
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
  t.mock.method(globalThis, "fetch", (input: string | URL | Request) => {
    urls.push(String(input));
    return Promise.resolve(Response.json(answers.shift()));
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-11-28T00:00:00Z") });
  try {
    await act(async () => {
      root.render(React.createElement(RefreshConnect, { initial, appId: "chatgpt" }));
      await Promise.resolve();
    });
    assert.ok(dom.window.document.body.textContent?.includes("Waiting for ChatGPT to ask"));
    await act(async () => {
      t.mock.timers.tick(5000);
      await Promise.resolve();
    });
    assert.equal(
      dom.window.document.querySelector('a[href="/grants/approvals/request-1"]')?.textContent,
      "Review the request"
    );
    await act(async () => {
      t.mock.timers.tick(5000);
      await Promise.resolve();
    });
    assert.ok(dom.window.document.body.textContent?.includes("App grants named ChatGPT"));
    assert.ok(dom.window.document.body.textContent?.includes("Spotify at home"));
    await act(async () => {
      t.mock.timers.tick(60_000);
      await Promise.resolve();
    });
    assert.deepEqual(urls, ["/api/connect-status?app=chatgpt", "/api/connect-status?app=chatgpt"]);
  } finally {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    t.mock.timers.reset();
    dom.window.close();
  }
});

test("the chooser and an assistant with a verified matching grant never poll", async (t) => {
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
          initial: { ...initial, apps: connectionApps(connected) },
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

test("an unverified same-name grant keeps setup polling until verified access arrives", async (t) => {
  const { RefreshConnect } = await component;
  const { connectionApps } = await import("./connect-status.ts");
  const unverified = { ...connected, access: connected.access.map(app => ({ ...app, domain_control_verified: false })) };
  const verified = { ...connected, access: connected.access.map(app => ({ ...app, domain_control_verified: true })) };
  const dom = new JSDOM('<div id="root"></div>', { url: "https://public.example/connect?app=chatgpt", pretendToBeVisual: true });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  const answers = [unverified, verified];
  const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json(answers.shift())));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-11-28T00:00:00Z") });
  try {
    await act(async () => root.render(React.createElement(RefreshConnect, { initial: { ...initial, apps: connectionApps(unverified) }, appId: "chatgpt" })));
    await act(async () => { t.mock.timers.tick(5000); await Promise.resolve(); });
    assert.equal(fetch.mock.callCount(), 1);
    assert.match(dom.window.document.body.textContent ?? "", /Add DataConnect in ChatGPT/);
    await act(async () => { t.mock.timers.tick(5000); await Promise.resolve(); });
    assert.equal(fetch.mock.callCount(), 2);
    assert.doesNotMatch(dom.window.document.body.textContent ?? "", /Add DataConnect in ChatGPT/);
    await act(async () => { t.mock.timers.tick(60_000); await Promise.resolve(); });
    assert.equal(fetch.mock.callCount(), 2);
  } finally { await act(async () => root.unmount()); t.mock.timers.reset(); dom.window.close(); }
});

test("only a verified reading grant supplies connected-app starter questions", async () => {
  const { connectionApps, connectedRecordKinds } = await import("./connect-status.ts");
  const sources = [{ connection_id: "account", connector_id: "spotify", stream_records: [{ stream: "saved_tracks", record_count: 1, last_updated: null }] }];
  const unverified = { ...connected, access: connected.access.map(app => ({ ...app, domain_control_verified: false })) };
  assert.deepEqual(connectedRecordKinds(connectionApps(unverified), sources), []);
  const verified = { ...connected, access: connected.access.map(app => ({ ...app, domain_control_verified: true })) };
  assert.deepEqual(connectedRecordKinds(connectionApps(verified), sources), ["saved_tracks"]);
});
