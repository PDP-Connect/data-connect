// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ApprovingAsLine, NotYouForm, useNotYou } from "./approving-as.tsx";

function Page({ enabled }: { enabled: boolean }) {
  const csrfToken = useNotYou(enabled);
  return (
    <>
      <p>
        <ApprovingAsLine name="Maya" ready={csrfToken !== null} />
      </p>
      <NotYouForm challenge="cc_1" csrfToken={csrfToken} />
    </>
  );
}

async function withPage(answer: () => Response, check: (root: HTMLElement, dom: JSDOM) => void | Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example.test/consent?challenge=cc_1" });
  const globals = {
    React,
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (path: string) => {
      assert.equal(path, "/owner/provider");
      return Promise.resolve(answer());
    },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const container = dom.window.document.querySelector<HTMLElement>("#root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Page enabled />));
    await check(container, dom);
  } finally {
    await act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
}

test("names who is approving and offers a borderless Not you? that submits the switch form", async () => {
  await withPage(
    () => Response.json({ provider: null, csrfToken: "csrf-1" }),
    (root, dom) => {
      assert.match(root.querySelector("p")?.textContent ?? "", /Approving as Maya · Not you\?/u);
      const button = root.querySelector<HTMLButtonElement>("button");
      assert.ok(button);
      assert.equal(button.textContent, "Not you?");
      assert.equal(button.disabled, false);
      assert.equal(button.getAttribute("form"), "approval-not-you");
      assert.equal(button.type, "submit");
      assert.doesNotMatch(button.className, /filled|outlined/u, "no border or fill: it reads as part of the line");
      const form = root.querySelector("form");
      assert.ok(form);
      assert.equal(form.getAttribute("action"), "/owner/provider/switch");
      assert.equal(form.method, "post");
      assert.equal(form.closest("p"), null, "a form never sits inside the paragraph");
      assert.deepEqual(Object.fromEntries(new dom.window.FormData(form)), { _csrf: "csrf-1", challenge: "cc_1" });
    },
  );
});

test("Not you? stays off until the page has a token to send it with", async () => {
  await withPage(
    () => new Response("down", { status: 503 }),
    (root) => {
      assert.equal(root.querySelector<HTMLButtonElement>("button")?.disabled, true);
      assert.equal(root.querySelector("form"), null);
    },
  );
});
