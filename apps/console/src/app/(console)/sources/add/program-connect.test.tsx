// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { JSDOM } from "jsdom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

let issued = 0;
mock.module(new URL("./program-actions.ts", import.meta.url).href, {
  exports: {
    async createProgramCommandAction() {
      issued++;
      return { kind: "waiting", reach: "public", command: "setup", displayCommand: `setup ${issued}`,
        bindingName: `profile-${issued}`, expiresInMinutes: 15, expiresAt: new Date(Date.now() + 900_000).toISOString() };
    },
    async readProgramProgressAction() { return { kind: "not-enrolled" }; },
  },
});
globalThis.React = React;

async function render(view: import("./program-connect.tsx").ProgramView) {
  const { ProgramConnectBody } = await import("./program-connect.tsx");
  return renderToStaticMarkup(<ProgramConnectBody name="Practice source" onRetry={() => {}} onSetupHere={() => {}} view={view} />);
}

test("check-in directs the owner to run their first sync, and only sync unlocks the data link", async () => {
  const checkedIn = await render({ kind: "checked-in", command: "practice sync", bindingName: "practice-source" });
  assert.match(checkedIn, /Waiting for the first sync/);
  assert.match(checkedIn, /Copy sync command/);
  assert.doesNotMatch(checkedIn, /practice sync/);
  assert.doesNotMatch(checkedIn, /See your data/);
  const synced = await render({ kind: "synced", connectionId: "test" });
  assert.match(synced, /href="\/data-sources\/test"[^>]*>See your data/);
});

test("a loopback address offers local setup and sends other computers to Remote access", async () => {
  const localOnly = await render({ kind: "local-only" });
  assert.match(localOnly, /Set up on this computer/);
  assert.match(localOnly, /href="\/settings\/remote-access"[^>]*>Remote access/);
  assert.doesNotMatch(localOnly, /program-command/);
});

test("setup HTML masks the one-time code and Copy sends the real command to the clipboard", async () => {
  const view = {
    kind: "waiting", reach: "private-network", bindingName: "practice-source", expiresInMinutes: 15, expiresAt: "2026-12-29T22:15:00Z",
    command: "npx practice setup --code practice-secret --connector practice",
    displayCommand: "npx practice setup --code •••••• --connector practice",
  } as const;
  const html = await render(view);
  assert.doesNotMatch(html, /practice-secret/);
  assert.match(html, /--code •••••• --connector practice/);
  assert.match(html, /works once and for 15 minutes/);
  assert.match(html, /This works only if the other computer is on the same network as this one\./);
  assert.match(html, /href="\/settings\/remote-access"/);

  const dom = new JSDOM('<div id="root"></div>');
  Object.defineProperty(dom.window, "isSecureContext", { configurable: true, value: true });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const copied: string[] = [];
  const values = { window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
    navigator: { clipboard: { writeText: async (value: string) => { copied.push(value); } } } };
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    const { ProgramConnectBody } = await import("./program-connect.tsx");
    await React.act(async () => root.render(<ProgramConnectBody name="Practice source" onRetry={() => {}} onSetupHere={() => {}} view={view} />));
    await React.act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Copy setup command"]')?.click());
    assert.equal(copied.length, 1);
    assert.equal(copied[0], view.command);

    Object.defineProperty(dom.window, "isSecureContext", { configurable: true, value: false });
    dom.window.document.execCommand = (operation) => {
      assert.equal(operation, "copy");
      const event = new dom.window.Event("copy", { cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: {
        setData: (_type: string, value: string) => copied.push(value),
      } });
      dom.window.document.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await React.act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Copy setup command"]')?.click());
    assert.deepEqual(copied, [view.command, view.command]);
    assert.doesNotMatch(container.innerHTML, /practice-secret/);
  } finally {
    await React.act(async () => root.unmount());
    for (const key of Object.keys(values)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

test("an expired setup command can be replaced without reloading", async (t) => {
  const dom = new JSDOM('<div id="root"></div>');
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const values = { window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    const { ProgramConnect } = await import("./program-connect.tsx");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    dom.window.setTimeout = globalThis.setTimeout as unknown as typeof dom.window.setTimeout;
    await React.act(async () => root.render(<ProgramConnect name="Practice" connectorKey="practice" />));
    assert.ok(container.textContent.includes("setup 1"));
    await React.act(async () => t.mock.timers.tick(900_000));
    assert.ok(container.textContent.includes("expired"));
    assert.ok(!container.textContent.includes("setup 1"));
    const renew = container.querySelector("button");
    assert.equal(renew?.textContent, "Get a new command");
    await React.act(async () => renew?.click());
    assert.ok(container.textContent.includes("setup 2"));
    assert.equal(issued, 2);
  } finally {
    await React.act(async () => root.unmount());
    for (const key of Object.keys(values)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});
