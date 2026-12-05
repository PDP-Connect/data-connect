// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { usePasswordGate } from "../settings/password-gate.ts";
import { ConnectView } from "./connect-page.tsx";

test("failed password read can be retried and the native window keeps the Connect URL", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/connect-an-app?app=claude-code" });
  const previousFetch = globalThis.fetch;
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  let reads = 0;
  let openedAt = "";
  globalThis.fetch = async () => new Response(JSON.stringify(++reads === 1 ? { ok: false } : { ok: true, data: { passwordSet: false } }));
  const open = async () => { openedAt = dom.window.location.pathname + dom.window.location.search + dom.window.location.hash; return { ok: true as const }; };
  function Screen() {
    const gate = usePasswordGate(true, open);
    return <ConnectView apps={[]} appId="claude-code" serverAddress={{ kind: "public", address: "https://example.test", mcpUrl: "https://example.test/mcp" }} passwordGate={gate} />;
  }
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<Screen />); });
    assert.match(container.textContent ?? "", /could not check whether a password is set/);
    const retry = [...container.querySelectorAll("button")].find(button => button.textContent === "Check again")!;
    await act(async () => { retry.click(); });
    assert.doesNotMatch(container.innerHTML, /aria-label="Command"/);
    assert.ok((container.textContent ?? "").includes("An app may ask for this password when you sign in. Once remote access is on, anyone with your address can reach the public sign-in page, so choose a password that is hard to guess."));
    const setPassword = [...container.querySelectorAll("button")].find(button => button.textContent === "Choose a password")!;
    await act(async () => { setPassword.click(); });
    assert.equal(openedAt, "/connect-an-app?app=claude-code#connect-password-set");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    dom.window.close();
  }
});
