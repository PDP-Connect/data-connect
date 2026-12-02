// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

const calls: string[] = [];
mock.module("next/navigation", {
  exports: { useRouter: () => ({ refresh: () => calls.push("refresh") }) },
});
mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  exports: { requestOwnerPasswordWindowAction: async () => { calls.push("set"); return { ok: true }; } },
});
mock.module(new URL("./owner-password-actions.ts", import.meta.url).href, {
  exports: { changeOwnerPasswordAction() {}, requestDesktopOwnerPasswordChangeAction: async () => { calls.push("change"); return { ok: true }; } },
});
mock.module(new URL("./owner-credential-setting.tsx", import.meta.url).href, {
  exports: { OwnerCredentialSetting: () => null },
});

test("the desktop action follows the owner's password fact and refreshes when the desktop window closes", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const { OwnerPasswordSetting } = await import("./owner-password-setting.tsx");
  const container = document.querySelector("#root")!;
  const root = createRoot(container);
  try {
    for (const [passwordSet, label, request] of [[false, "Set a password", "set"], [true, "Change password", "change"]] as const) {
      calls.length = 0;
      await React.act(async () => root.render(<OwnerPasswordSetting source="desktop" canReveal passwordSet={passwordSet} />));
      const button = container.querySelector("button")!;
      assert.equal(button.textContent, label);
      assert.match(container.textContent ?? "", passwordSet ? /You chose this password/ : /You haven’t set a password/);
      await React.act(async () => button.click());
      assert.deepEqual(calls, [request]);
      await React.act(async () => {
        window.dispatchEvent(new dom.window.Event("dataconnect:password-window-closed"));
      });
      assert.deepEqual(calls, [request, "refresh"]);
      assert.doesNotMatch(container.textContent ?? "", /Password window opened/);
    }
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});
