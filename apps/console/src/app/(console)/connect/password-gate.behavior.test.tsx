// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { usePasswordGate, usePasswordWindow } from "../settings/password-gate.ts";

// The stay-on notice reads the same remote-access state as the password step and has its own tests
// (settings/stay-on-status.test.tsx); here it would take the password step's answers, so it renders nothing.
mock.module(new URL("../settings/stay-on-notice.tsx", import.meta.url).href, { namedExports: { StayOnNotice: () => null } });

test("failed password read can be retried and the native window keeps the Connect URL", async () => {
  const { ConnectView } = await import("./connect-page.tsx");
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/connect-an-app?app=claude-code" });
  const previousFetch = globalThis.fetch;
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  let reads = 0;
  let openedAt = "";
  // The page also asks whether a sign-in service is on (to name its button): not a password read.
  globalThis.fetch = async (input) => String(input).startsWith("/owner/provider")
    ? new Response(JSON.stringify({ provider: null }))
    : new Response(JSON.stringify(++reads === 1 ? { ok: false } : { ok: true, data: { passwordSet: false } }));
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
    assert.ok((container.textContent ?? "").includes("Your browser asks for this password when you connect an app, and so does your phone. Keep it where you can find it. With remote access on, anyone with your address can reach the sign-in page, so choose one that is hard to guess."));
    const setPassword = [...container.querySelectorAll("button")].find(button => button.textContent === "Choose a password")!;
    await act(async () => { setPassword.click(); });
    assert.equal(openedAt, "/connect-an-app?app=claude-code#connect-password-set");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    dom.window.close();
  }
});

test("coming back from the password window says so once and clears the address", async () => {
  const fragment = "#connect-password-set";
  for (const [hash, expected, calls] of [[fragment, true, 1], ["", false, 0]] as const) {
    const dom = new JSDOM('<div id="root"></div>', { url: `http://localhost/connect-an-app?app=claude-code${hash}` });
    Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
    let returns = 0;
    function Screen() {
      const { returned } = usePasswordWindow(async () => ({ ok: true as const }), () => { returns += 1; }, fragment);
      return <p>{returned ? "back" : "away"}</p>;
    }
    const container = dom.window.document.querySelector("#root")!;
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<Screen />); });
      assert.equal(container.textContent, expected ? "back" : "away");
      assert.equal(returns, calls);
      assert.equal(dom.window.location.hash, "", "the address no longer holds the fragment");
      await act(async () => { root.render(<Screen />); });
      assert.equal(returns, calls, "a later render does not tell the page again");
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
    }
  }
});

test("the Connect password step names the sign-out only when another browser or token is signed in", async () => {
  const { ConnectView } = await import("./connect-page.tsx");
  const sentence = "Your other browsers and command-line tokens signed in to DataConnect will need to sign in again. Apps you’ve allowed keep their access.";
  for (const [others, shown] of [["no", false], ["yes", true], ["unknown", true]] as const) {
    const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/connect-an-app?app=claude-code" });
    const previousFetch = globalThis.fetch;
    Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
    const asked: string[] = [];
    globalThis.fetch = async (input) => {
      asked.push(String(input));
      const url = String(input);
      if (url.startsWith("/owner/provider")) return new Response(JSON.stringify({ provider: null }));
      if (url === "/api/other-sign-ins") return Response.json({ otherSignIns: others });
      return new Response(JSON.stringify({ ok: true, data: { passwordSet: false } }));
    };
    function Screen() {
      const gate = usePasswordGate(true, async () => ({ ok: true as const }));
      return <ConnectView apps={[]} appId="claude-code" serverAddress={{ kind: "public", address: "https://example.test", mcpUrl: "https://example.test/mcp" }} passwordGate={gate} />;
    }
    const container = dom.window.document.querySelector("#root")!;
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<Screen />); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const text = container.textContent ?? "";
      assert.ok(text.includes("Your browser asks for this password when you connect an app"), others);
      assert.equal(text.includes(sentence), shown, `${others}: ${text}`);
      assert.ok([...container.querySelectorAll("button")].some(button => button.textContent === "Choose a password"), others);
      assert.ok(asked.includes("/api/other-sign-ins"), "the page asks, and asks once the password is known to be missing");
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = previousFetch;
      dom.window.close();
    }
  }
});

test("on Windows, only an assistant that needs remote access is told that there is none yet", async () => {
  const { ConnectView } = await import("./connect-page.tsx");
  const { NOT_ON_WINDOWS } = await import("../settings/reachability-errors.ts");
  for (const [appId, told] of [["claude-code", false], ["claude", true]] as const) {
    const dom = new JSDOM('<div id="root"></div>', { url: `http://localhost/connect-an-app?app=${appId}` });
    const previousFetch = globalThis.fetch;
    Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
    globalThis.fetch = async (input) => String(input).startsWith("/owner/provider")
      ? Response.json({ provider: null })
      : Response.json({ ok: false, code: "host_system_unsupported", message: NOT_ON_WINDOWS }, { status: 409 });
    function Screen() {
      const gate = usePasswordGate(true, async () => ({ ok: true as const }));
      return <ConnectView apps={[]} appId={appId} serverAddress={{ kind: "this-computer", address: "http://localhost:7664", mcpUrl: "http://localhost:7664/mcp" }} passwordGate={gate} />;
    }
    const container = dom.window.document.querySelector("#root")!;
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<Screen />); });
      const text = container.textContent ?? "";
      assert.equal(text.includes(NOT_ON_WINDOWS), told, `${appId}: ${text}`);
      assert.doesNotMatch(text, /could not check whether a password is set|Quit DataConnect/, appId);
    } finally {
      await act(async () => root.unmount());
      globalThis.fetch = previousFetch;
      dom.window.close();
    }
  }
});
