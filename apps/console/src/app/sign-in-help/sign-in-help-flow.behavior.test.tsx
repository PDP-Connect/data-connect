// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The help link page when the server never answers its check: it waits as long as the other pages do, then says
// it couldn't check the link and offers Try again, which checks again.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { STILL_LOADING_DELAY_MS } from "../(console)/components/bounded-loading.tsx";
import { SignInHelpFlow } from "./sign-in-help-flow.tsx";

test("a check the server never answers ends after the usual wait, with Try again", async (t) => {
  const deadline = new AbortController();
  let timeouts = 0;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, STILL_LOADING_DELAY_MS, "the same bounded wait as the other pages");
    timeouts += 1;
    return timeouts === 1 ? deadline.signal : new AbortController().signal;
  });
  let checks = 0;
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.test/sign-in-help#token=a-synthetic-help-token" });
  const globals = { React, window: dom.window, self: dom.window, document: dom.window.document, FormData: dom.window.FormData, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals, {
    fetch: (path: string, init: RequestInit) => {
      assert.equal(path, "/owner/sign-in-help/preview");
      checks += 1;
      if (checks > 1) return Promise.resolve(Response.json({ object: "sign_in_help_link", helperName: "Sam", signInName: "maya" }));
      const signal = init.signal;
      assert.ok(signal, "the first check can be given up");
      return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const container = dom.window.document.querySelector<HTMLElement>("#root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SignInHelpFlow />));
    assert.match(container.textContent ?? "", /Checking your link/);
    await act(async () => deadline.abort());
    assert.equal(container.querySelector("h1")?.textContent, "Couldn’t check this link.");
    const again = [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again");
    assert.ok(again, "Try again is offered");
    await act(async () => again.click());
    assert.ok(container.querySelector('input[type="password"]'), "checking again reaches the new-password form");
    assert.equal(checks, 2);
  } finally {
    await act(async () => root.unmount());
    for (const key of [...Object.keys(globals), "fetch"]) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});
