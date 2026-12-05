// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

mock.module("next/navigation", {
  exports: { usePathname: () => "/settings/people", useRouter: () => ({ refresh: () => undefined }) },
});
const creates: string[] = [];
let createAnswer: unknown = { ok: false, message: "unused" };
let invitesNow: string[] = [];
mock.module("./people-actions.ts", {
  exports: {
    createInvite: async (name: string) => {
      creates.push(name);
      return createAnswer;
    },
    listInviteIds: async () => ({ ok: true, ids: invitesNow }),
  },
});

async function open(startOpen = false, insideShell = false) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings/people?invite=1&keep=1#tab" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  for (const name of [
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "HTMLFormElement",
    "Node",
    "Event",
    "KeyboardEvent",
    "MouseEvent",
    "FocusEvent",
    "ShadowRoot",
    "DocumentFragment",
    "MutationObserver",
    "getComputedStyle",
    "CSS",
    "FormData",
  ] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, value: (dom.window as never)[name] });
  }
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: (cb: () => void) => setTimeout(cb, 0) });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: clearTimeout });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  const { createRoot } = await import("react-dom/client");
  const { PeopleInvite } = await import("./people-invite.tsx");
  const container = document.querySelector("#root")!;
  const root = createRoot(container);
  const invite = (
    <PeopleInvite canInvite desktop={false} invitingAllowed knownInviteIds={["inv_known"]} outside startOpen={startOpen} />
  );
  // The page shell is itself a dialog (its navigation drawer), so every dialog in a page is nested in one.
  const { Dialog } = await import("../../../../components/ui/dialog.tsx");
  await React.act(async () => root.render(insideShell ? <Dialog open={false}>{invite}</Dialog> : invite));
  await React.act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  return { dom, root };
}

const dialog = () => document.querySelector("[role='dialog']") as HTMLElement;
const buttonNamed = (name: string) =>
  [...dialog().querySelectorAll("button")].find((button) => button.textContent === name) as HTMLButtonElement | undefined;

async function typeName(name: string) {
  const input = dialog().querySelector("input") as HTMLInputElement;
  await React.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, name);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function submit() {
  const form = dialog().querySelector("form")!;
  await React.act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

test("after an unconfirmed create, no second create goes out until Invitations has been read and shows nothing new", async () => {
  creates.length = 0;
  createAnswer = { ok: false, message: "Couldn’t confirm that the link was made. Check Invitations before trying again.", ambiguous: true };
  invitesNow = ["inv_known"];
  const { dom, root } = await open(true);
  try {
    await typeName("Alex Rivera");
    await submit();
    assert.deepEqual(creates, ["Alex Rivera"]);
    assert.match(dialog().textContent ?? "", /Check Invitations before trying again/);
    const make = buttonNamed("Make invite link")!;
    assert.equal(make.disabled, true);

    // A click, and a second submit, while the answer is unknown: nothing is sent.
    await React.act(async () => make.click());
    await submit();
    assert.deepEqual(creates, ["Alex Rivera"]);

    // Invitations is read again and nothing new appeared: the button is live and the admin is told why.
    await React.act(async () => buttonNamed("Check Invitations")!.click());
    assert.match(dialog().textContent ?? "", /No invitation was made/);
    assert.equal(buttonNamed("Make invite link")!.disabled, false);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});

test("when Invitations shows a new invitation after an unconfirmed create, the button stays off and the dialog closes", async () => {
  creates.length = 0;
  createAnswer = { ok: false, message: "unused", ambiguous: true };
  invitesNow = ["inv_known", "inv_new"];
  const { dom, root } = await open(true);
  try {
    await typeName("Alex Rivera");
    await submit();
    await React.act(async () => buttonNamed("Check Invitations")!.click());
    assert.equal(document.querySelector("[role='dialog']"), null);
    assert.deepEqual(creates, ["Alex Rivera"]);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});

test("opening from the check removes only invite=1 from the address", async () => {
  const { dom, root } = await open(true);
  try {
    assert.equal(window.location.search, "?keep=1");
    assert.equal(window.location.hash, "#tab");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});

test("Share appears only where the browser can share, and Copy stays", async () => {
  creates.length = 0;
  createAnswer = { ok: true, link: "https://home.example/invite#token=abc", hasOutsideAddress: true };
  const { dom, root } = await open(true);
  try {
    await typeName("Alex Rivera");
    await submit();
    assert.equal(buttonNamed("Share"), undefined);
    assert.ok([...dialog().querySelectorAll("button")].some((button) => button.textContent === "Copy"));
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
  const shared: unknown[] = [];
  const second = await open(true);
  try {
    Object.defineProperty(globalThis.navigator, "share", { configurable: true, value: async (data: unknown) => void shared.push(data) });
    await typeName("Alex Rivera");
    await submit();
    await React.act(async () => buttonNamed("Share")!.click());
    assert.deepEqual(shared, [{ title: "Invite Alex", url: "https://home.example/invite#token=abc" }]);
  } finally {
    await React.act(async () => second.root.unmount());
    second.dom.window.close();
  }
});

test("the invitation dialog dims the page even though the page shell is a dialog too", async () => {
  const { dom, root } = await open(true, true);
  try {
    assert.ok(document.querySelector("[data-slot='dialog-backdrop']"), "a nested dialog still draws its backdrop");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});
