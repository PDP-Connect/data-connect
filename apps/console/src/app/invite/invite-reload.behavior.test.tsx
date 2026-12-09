// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A reload must not end an invitation nobody has used. The link's token arrives in the address
 * fragment, which the page removes; the page has to keep it for this tab so a reload asks the
 * server about the same invite. A port of #1150 (2a8d33783f) once dropped that and every reload
 * showed "This invite can't be used any more" while the server still held the invite. This file
 * stands apart from invite-flow.behavior.test.tsx so a later port of that file cannot take the
 * guard with it.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { InviteFlow } from "./invite-flow.tsx";

const token = "synthetic-invitation-token";
// What POST /owner/invite/preview answers for a live invite.
const preview = { name: "Maya", invitedBy: "Sam", expiresAt: 1000, recoveryKit: "none" };

/** Opens /invite#token=… and gives `check` a way to reload the page in the same tab. */
async function openInvite(
  previews: string[],
  check: (first: HTMLElement, reload: () => Promise<string>) => Promise<void>
) {
  const dom = new JSDOM('<div id="root"></div>', { url: `https://console.test/invite#token=${token}` });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const globals = {
    React,
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  Object.assign(globalThis, globals, {
    fetch: (input: string, init: RequestInit) => {
      if (input === "/owner/invite/preview") {
        const body = JSON.parse(String(init.body)) as { token?: string };
        previews.push(body.token ?? "");
        return Promise.resolve(
          body.token === token
            ? Response.json(preview)
            : Response.json({ error: { code: "invite_unavailable", message: "This invite can't be used any more." } }, { status: 404 })
        );
      }
      return Promise.resolve(Response.json({ provider: null }));
    },
  });
  const roots: ReturnType<typeof createRoot>[] = [];
  const mount = async () => {
    const container = dom.window.document.createElement("div");
    dom.window.document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<InviteFlow />));
    await act(async () => {});
    return container;
  };
  try {
    const first = await mount();
    // A reload: the address no longer has the fragment; the tab's storage is the same.
    const reload = async () => {
      for (const root of roots.splice(0)) await act(async () => root.unmount());
      dom.window.history.replaceState(null, "", "/invite");
      return (await mount()).textContent ?? "";
    };
    await check(first, reload);
  } finally {
    for (const root of roots) await act(async () => root.unmount());
    for (const key of [...Object.keys(globals), "fetch"]) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
}

test("an invitation not yet used still opens after the page is reloaded", async () => {
  const previews: string[] = [];
  await openInvite(previews, async (first, reload) => {
    assert.match(first.textContent ?? "", /Sam invited you/);
    const again = await reload();
    assert.match(again, /Sam invited you/);
    assert.doesNotMatch(again, /can’t be used/);
    assert.deepEqual(previews, [token, token], "the reload asks the server about the same invite");
  });
});
