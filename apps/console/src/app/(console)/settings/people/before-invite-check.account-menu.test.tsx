// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

/**
 * The account menu beside the before-invite page, as the shell mounts them: the same provider, the same
 * header, and the page's own Check button. Risk: the page saves "Casey Lee" but the menu keeps showing the
 * old name until a reload. Oracle: what the menu's summary says before and after the check. The fake
 * session read answers with the name the fake check saved, as `GET /owner/sessions?view=account` reads
 * `people.name` (proven on both stores in people-first-invite-account-menu.test.ts).
 */
let savedName = "Admin";
const sessionReads: string[] = [];
mock.module("next/navigation", { exports: { useRouter: () => ({ refresh: () => undefined }) } });
mock.module("./people-actions.ts", {
  exports: {
    checkFirstInvite: async (signInName: string, displayName: string) => {
      savedName = displayName.trim();
      return {
        ok: true,
        claimOffered: false,
        displayName: savedName,
        invitingAllowed: false,
        signInName: signInName.trim().toLowerCase(),
        ownership: { claimable: 0, counts: {}, summary: "Some things here have no owner: 1 apps.", unowned: { apps: 1 } },
      };
    },
    claimUnassigned: async () => ({ ok: false, message: "unused" }),
  },
});
mock.module("../owner-password-first-setup-actions.ts", { exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) } });

const account = () => ({
  object: "owner_account",
  name: savedName,
  csrfToken: "token-1",
  preferencesScope: "scope-sam",
  sessionRef: "session-sam",
});

test("after a successful check the account menu shows the saved name without a reload", async () => {
  savedName = "Admin";
  sessionReads.length = 0;
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost/settings/people/before-invite" });
  const previousFetch = globalThis.fetch;
  Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  for (const name of ["Element", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "Node", "Event", "FormData", "PageTransitionEvent"] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, value: (dom.window as never)[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  globalThis.fetch = (async (url: string) => {
    sessionReads.push(String(url));
    return Response.json(account());
  }) as typeof fetch;
  const { createRoot } = await import("react-dom/client");
  const { OwnerAccountProvider, OwnerAccountScopeBoundary, ShellAccountHeader } = await import("../../components/shell-account.tsx");
  const { BeforeInviteCheck } = await import("./before-invite-check.tsx");
  const container = document.querySelector("#root") as HTMLElement;
  const root = createRoot(container);
  try {
    await React.act(async () =>
      root.render(
        <OwnerAccountScopeBoundary answer={account()} scope={{ kind: "signed", preferencesScope: "scope-sam" }}>
          <OwnerAccountProvider>
            <aside aria-label="Account">
              <ShellAccountHeader />
            </aside>
            <BeforeInviteCheck
              passwordSet
              state={{ displayName: "Admin", hasOutsideAddress: false, invitingAllowed: false, signInName: "sam" }}
            />
          </OwnerAccountProvider>
        </OwnerAccountScopeBoundary>
      )
    );
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const menu = () => container.querySelector("summary")?.textContent ?? "";
    assert.match(menu(), /Admin/, "the menu starts with the name it read at page load");
    const readsBefore = sessionReads.length;

    const nameInput = container.querySelector<HTMLInputElement>("input[name='display-name']")!;
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Casey Lee");
      nameInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const check = [...container.querySelectorAll("button")].find((b) => b.textContent === "Check");
    assert.ok(check, "a button named Check");
    await React.act(async () => check.click());
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.ok(sessionReads.length > readsBefore, "the menu read the account again");
    assert.equal(sessionReads.at(-1), "/owner/sessions?view=account", "from the same source it reads at page load");
    assert.match(menu(), /Casey Lee/, "and shows the saved name");
    assert.doesNotMatch(menu(), /Admin/);
  } finally {
    await React.act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    dom.window.close();
  }
});
