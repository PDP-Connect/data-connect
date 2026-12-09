// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

mock.module("next/navigation", {
  exports: { usePathname: () => "/settings/people", useRouter: () => ({ refresh: () => void refreshes.push("refresh") }) },
});
const creates: { key: string; name: string }[] = [];
const refreshes: string[] = [];
let createAnswer: unknown = { ok: false, message: "unused" };
let hold: Promise<void> | undefined;
mock.module("./people-actions.ts", {
  exports: {
    createInvite: async (name: string, key: string) => {
      creates.push({ key, name });
      await hold;
      if (createAnswer instanceof Error) {
        throw createAnswer;
      }
      return createAnswer;
    },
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
    <PeopleInvite canInvite desktop={false} invitingAllowed inviterId="per_admin" outside startOpen={startOpen} />
  );
  // The page shell is itself a dialog (its navigation drawer), so every dialog in a page is nested in one.
  const { IcDialog } = await import("@pdpp/brand-react");
  await React.act(async () => root.render(insideShell ? <IcDialog open={false}>{invite}</IcDialog> : invite));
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

const unconfirmed = {
  ambiguous: true,
  message: "Couldn’t confirm that the link was made. Trying again with the same name will not make a second invitation.",
  ok: false,
};

test("trying again after an unconfirmed create sends the same key, so the server can return the same invitation", async () => {
  creates.length = 0;
  createAnswer = unconfirmed;
  const { dom, root } = await open(true);
  try {
    await typeName("Alex Rivera");
    await submit();
    assert.match(dialog().textContent ?? "", /Trying again with the same name will not make a second invitation/);
    assert.ok(buttonNamed("Try again"));
    await submit();
    assert.equal(creates.length, 2);
    assert.equal(creates[1]?.key, creates[0]?.key);
    assert.equal(creates[1]?.name, "Alex Rivera");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});

test("closing and reopening the box keeps the unconfirmed attempt: same name filled in, same key sent", async () => {
  creates.length = 0;
  createAnswer = unconfirmed;
  const { dom, root } = await open(true);
  try {
    await typeName("Alex Rivera");
    await submit();
    await React.act(async () => buttonNamed("Cancel")!.click());
    await React.act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.equal(document.querySelector("[role='dialog']"), null);
    await React.act(async () => (document.querySelector("#root button") as HTMLButtonElement).click());
    await React.act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.equal((dialog().querySelector("input") as HTMLInputElement).value, "Alex Rivera");
    assert.match(dialog().textContent ?? "", /will not make a second invitation/);
    await submit();
    assert.equal(creates.length, 2);
    assert.equal(creates[1]?.key, creates[0]?.key);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});

test("a create that is still running when the admin presses again sends nothing more; when it fails late, the retry keeps the key", async () => {
  creates.length = 0;
  let release: () => void = () => undefined;
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  createAnswer = new Error("network went away after the server may have committed");
  const { dom, root } = await open(true);
  try {
    await typeName("Alex Rivera");
    await submit();
    await submit();
    assert.equal(creates.length, 1, "a second press while the first is running sends nothing");
    hold = undefined;
    await React.act(async () => release());
    await React.act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.match(dialog().textContent ?? "", /will not make a second invitation/);
    await submit();
    assert.equal(creates.length, 2);
    assert.equal(creates[1]?.key, creates[0]?.key);
  } finally {
    hold = undefined;
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});

test("a different name is a different invitation with its own key; the earlier attempt is not cancelled, and closing refreshes Invitations so it shows", async () => {
  creates.length = 0;
  refreshes.length = 0;
  createAnswer = unconfirmed;
  const { dom, root } = await open(true);
  try {
    await typeName("Alex Rivera");
    await submit();
    await typeName("Bo Chen");
    createAnswer = { ok: true, link: "https://home.example/invite#token=abc", hasOutsideAddress: true };
    await submit();
    assert.notEqual(creates[1]?.key, creates[0]?.key);
    assert.match(dialog().textContent ?? "", /Send it only to Bo\./);
    assert.deepEqual(creates.map((create) => create.name), ["Alex Rivera", "Bo Chen"], "no call cancels the earlier attempt");
    assert.equal(refreshes.length, 0);
    await React.act(async () => buttonNamed("Done")!.click());
    assert.equal(refreshes.length, 1, "closing re-reads the list, where an invitation that was made for Alex Rivera shows");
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

test("over plain http, where crypto.randomUUID does not exist, an invitation is still made with a key the server accepts", async () => {
  creates.length = 0;
  createAnswer = unconfirmed;
  const original = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
  Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: undefined });
  const { dom, root } = await open(true);
  try {
    await typeName("Alex Rivera");
    await submit();
    assert.equal(creates.length, 1, "the create was sent");
    const key = creates[0]!.key;
    // The server takes 32 to 64 characters (server/owner-people-routes.ts); the key is 128 random bits.
    assert.match(key, /^attempt-[0-9a-f]{32}$/);
    assert.ok(key.length >= 32 && key.length <= 64);
    await typeName("Bea Chen");
    await submit();
    assert.notEqual(creates[1]?.key, key, "another name is another attempt");
  } finally {
    if (original) Object.defineProperty(globalThis.crypto, "randomUUID", original);
    else Reflect.deleteProperty(globalThis.crypto, "randomUUID");
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});
