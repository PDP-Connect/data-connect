// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

/**
 * The account menu beside the before-invite page, as the shell mounts them: the same provider, the same
 * header, and the page's own Continue button. Risk: the page saves "Casey Lee" but the menu keeps showing the
 * old name until a reload. Oracle: what the menu's summary says before and after the check. The fake
 * session read answers with the name the fake check saved, as `GET /owner/sessions?view=account` reads
 * `people.name` (proven on both stores in people-first-invite-account-menu.test.ts).
 */
// The admin has no name yet: the before-invite step asks for one only then (an empty name here; null in the account read).
let savedName = "";
const sessionReads: string[] = [];
mock.module("next/navigation", { exports: { usePathname: () => "/settings/people/before-invite", useRouter: () => ({ push: () => undefined, refresh: () => undefined }) } });
mock.module("./people-actions.ts", {
  exports: {
    checkFirstInvite: async (signInName: string, displayName: string, onlyIfUnnamed?: boolean) => {
      // `onlyIfUnnamed` keeps a name already saved, as the route does (people-first-invite-kept-name.test.ts).
      if (!onlyIfUnnamed || savedName === "") savedName = displayName.trim();
      return {
        ok: true,
        claimOffered: false,
        displayName: savedName,
        invitingAllowed: false,
        signInName: signInName.trim().toLowerCase(),
        ownership: { summary: "Some things here have no owner: 1 apps.", unowned: { apps: 1 } },
      };
    },
    claimUnassigned: async () => ({ ok: false, message: "unused" }),
  },
});
mock.module("../owner-password-first-setup-actions.ts", { exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) } });

const account = () => ({
  object: "owner_account",
  name: savedName || null,
  csrfToken: "token-1",
  preferencesScope: "scope-sam",
  sessionRef: "session-sam",
});

test("after a successful check the account menu shows the saved name without a reload", async () => {
  savedName = "";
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
              state={{ displayName: "", hasOutsideAddress: false, invitingAllowed: false, serviceName: null, signInName: "sam" }}
              title="Before you invite someone"
            />
          </OwnerAccountProvider>
        </OwnerAccountScopeBoundary>
      )
    );
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const menu = () => container.querySelector("summary")?.textContent ?? "";
    assert.doesNotMatch(menu(), /Casey Lee/, "the menu starts with what it read at page load: no name yet");
    const readsBefore = sessionReads.length;

    const nameInput = container.querySelector<HTMLInputElement>("input[name='display-name']")!;
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Casey Lee");
      nameInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const check = [...container.querySelectorAll("button")].find((b) => b.textContent === "Continue");
    assert.ok(check, "a button named Continue");
    await React.act(async () => check.click());
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.ok(sessionReads.length > readsBefore, "the menu read the account again");
    assert.equal(sessionReads.at(-1), "/owner/sessions?view=account", "from the same source it reads at page load");
    assert.match(menu(), /Casey Lee/, "and shows the saved name");
  } finally {
    await React.act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    dom.window.close();
  }
});

test("a Continue that answers while the menu's earlier read is still out gets a fresh read once that read finishes", async () => {
  savedName = "";
  sessionReads.length = 0;
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost/settings/people/before-invite" });
  const previousFetch = globalThis.fetch;
  Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  for (const name of ["Element", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "Node", "Event", "FormData", "PageTransitionEvent"] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, value: (dom.window as never)[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  // The menu's first read is held open: it left before the save, so its answer carries the old name.
  let answerFirstRead: (response: Response) => void = () => undefined;
  globalThis.fetch = (async (url: string) => {
    sessionReads.push(String(url));
    if (sessionReads.length === 1) {
      return await new Promise<Response>((resolve) => {
        answerFirstRead = resolve;
      });
    }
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
              state={{ displayName: "", hasOutsideAddress: false, invitingAllowed: false, serviceName: null, signInName: "sam" }}
              title="Before you invite someone"
            />
          </OwnerAccountProvider>
        </OwnerAccountScopeBoundary>
      )
    );
    assert.equal(sessionReads.length, 1, "set-up: the menu's first read is out");
    const menu = () => container.querySelector("summary")?.textContent ?? "";

    const nameInput = container.querySelector<HTMLInputElement>("input[name='display-name']")!;
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Casey Lee");
      nameInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const check = [...container.querySelectorAll("button")].find((b) => b.textContent === "Continue");
    assert.ok(check, "a button named Continue");
    await React.act(async () => check.click());
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(savedName, "Casey Lee", "set-up: the check saved the name while the first read was out");

    // The read that left before the save answers now, with no name.
    await React.act(async () => answerFirstRead(Response.json({ ...account(), name: null })));
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.equal(sessionReads.length, 2, "one fresh read follows the one that was out");
    assert.match(menu(), /Casey Lee/, "and the menu shows the saved name");
  } finally {
    await React.act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    dom.window.close();
  }
});
