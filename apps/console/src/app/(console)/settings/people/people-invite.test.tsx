// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";

// What the Invite someone box says about the address a link would carry. One window for the file, installed
// before the dialog library loads: it reads the browser globals when it is first imported.
const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/settings/people" });
const globals: Record<string, unknown> = { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
for (const name of Object.getOwnPropertyNames(dom.window)) {
  if (!(name in globalThis) && !(name in globals)) globals[name] = (dom.window as unknown as Record<string, unknown>)[name];
}
// Node has its own FormData, which cannot read a form from this window.
globals.FormData = dom.window.FormData;
for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });

mock.module("next/navigation", {
  namedExports: { usePathname: () => "/settings/people", useRouter: () => ({ refresh: () => undefined }), useSearchParams: () => new URLSearchParams() },
});
mock.module("next/link", {
  defaultExport: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
});
// What the dialog sent to the server, in order.
const sent: { action: "check" | "create"; args: unknown[] }[] = [];
mock.module(new URL("./people-actions.ts", import.meta.url).href, {
  namedExports: {
    checkFirstInvite: async (...args: unknown[]) => {
      sent.push({ action: "check", args });
      // As the real action: a name sent with the step was saved.
      return {
        ok: true, invitingAllowed: true, signInName: "sam", ownership: { summary: "Everything here is yours." },
        ...(args[1] === undefined ? {} : { inviterNamed: true }),
      };
    },
    createInvite: async (...args: unknown[]) => {
      sent.push({ action: "create", args });
      return { ok: false, message: "unused" };
    },
  },
});
mock.module(new URL("../owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});

const doc = dom.window.document;
const UNREACHABLE = "Other people cannot reach this DataConnect yet. Turn on remote access first.";
const SAME_NETWORK = "Other people can only reach this DataConnect from the same network.";

async function openInvite(props: { canInvite: boolean; outside: boolean; desktop: boolean }) {
  const { PeopleInvite } = await import("./people-invite.tsx");
  doc.body.innerHTML = '<div id="root"></div>';
  const container = doc.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <PeopleInvite
        canInvite={props.canInvite}
        desktop={props.desktop}
        outside={props.outside}
        passwordSet
        state={{ invitingAllowed: true, hasOutsideAddress: props.outside, signInName: "sam", yourName: "Sam" }}
      />
    )
  );
  const trigger = [...doc.querySelectorAll("button")].find((button) => button.textContent === "Invite someone");
  assert.ok(trigger);
  await act(async () => trigger.click());
  const text = doc.body.textContent ?? "";
  await act(async () => root.unmount());
  return text;
}

for (const desktop of [false, true]) {
  test(`with no address another person can open, no link is made (${desktop ? "desktop" : "server"})`, async () => {
    const text = await openInvite({ canInvite: false, outside: false, desktop });
    assert.ok(text.includes(UNREACHABLE), text);
    assert.equal(text.includes("Make invite link"), false);
  });
}

test("a private-network address makes a link with the same-network note; a public one without it", async () => {
  const lan = await openInvite({ canInvite: true, outside: false, desktop: false });
  assert.ok(lan.includes("Make invite link"));
  assert.ok(lan.includes(SAME_NETWORK), lan);
  assert.equal(lan.includes("home network"), false);
  assert.equal(lan.includes("Remote access is not turned on."), false);
  const outside = await openInvite({ canInvite: true, outside: true, desktop: false });
  assert.ok(outside.includes("Make invite link"));
  assert.equal(outside.includes("from the same network"), false);
});

async function renderInvite(state: { invitingAllowed: boolean; yourName?: string | null }) {
  const { PeopleInvite } = await import("./people-invite.tsx");
  doc.body.innerHTML = '<div id="root"></div>';
  const container = doc.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <PeopleInvite
        canInvite
        desktop={false}
        outside
        passwordSet
        state={{ hasOutsideAddress: true, signInName: "sam", ...state }}
      />
    )
  );
  // The last match: the open step's button, not the trigger behind the dialog.
  const click = async (text: string) => {
    const button = [...doc.querySelectorAll("button")].findLast((candidate) => candidate.textContent === text);
    assert.ok(button, `the ${text} button`);
    await act(async () => button.click());
  };
  const type = async (id: string, value: string) => {
    const input = doc.getElementById(id);
    assert.ok(input instanceof dom.window.HTMLInputElement, `#${id} is a text box`);
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    assert.ok(setValue);
    await act(async () => {
      setValue.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const submit = async (text: string) => {
    const button = [...doc.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
    const form = button?.closest("form");
    assert.ok(button && form, `the form with ${text}`);
    await act(async () => form.requestSubmit(button));
  };
  /** The text box the "Your name" label points at, and the form it is in; null when the step does not ask. */
  const yourNameBox = () => {
    const label = [...doc.querySelectorAll("label")].find((candidate) => candidate.textContent === "Your name");
    if (!label) return null;
    const box = doc.getElementById(label.htmlFor);
    assert.ok(box instanceof dom.window.HTMLInputElement, "the label names a text box");
    assert.equal(box.required, true);
    return box;
  };
  return { click, type, submit, yourNameBox, unmount: () => act(async () => root.unmount()) };
}

test("an admin with no name is asked for it with their sign-in name, and the name is sent before the check", async () => {
  sent.length = 0;
  const dialog = await renderInvite({ invitingAllowed: false, yourName: null });
  await dialog.click("Invite someone");
  const box = dialog.yourNameBox();
  assert.ok(box, "the step asks for Your name");
  assert.equal(box.form, doc.getElementById("invite-sign-in-name")?.closest("form"), "in the same step as the sign-in name");
  await dialog.type(box.id, "Sam Rivera");
  await dialog.submit("Check what is already here");
  assert.deepEqual(sent, [{ action: "check", args: ["sam", "Sam Rivera"] }]);

  // Saved: the next step does not ask again.
  await dialog.click("Invite someone");
  assert.equal(dialog.yourNameBox(), null);
  await dialog.unmount();
});

test("an admin with no name who already passed the check is asked for it with the person's name", async () => {
  sent.length = 0;
  const dialog = await renderInvite({ invitingAllowed: true, yourName: null });
  await dialog.click("Invite someone");
  const box = dialog.yourNameBox();
  assert.ok(box, "the step asks for Your name");
  assert.equal(box.form, doc.getElementById("invite-person-name")?.closest("form"), "in the same form as the person's name");
  await dialog.type(box.id, "Sam Rivera");
  await dialog.type("invite-person-name", "Robin");
  await dialog.submit("Make invite link");
  assert.deepEqual(sent, [{ action: "create", args: ["Robin", "Sam Rivera"] }]);
  await dialog.unmount();
});

test("an admin with a name is not asked again", async () => {
  sent.length = 0;
  const dialog = await renderInvite({ invitingAllowed: true, yourName: "Sam" });
  await dialog.click("Invite someone");
  assert.equal(dialog.yourNameBox(), null);
  await dialog.type("invite-person-name", "Robin");
  await dialog.submit("Make invite link");
  assert.deepEqual(sent, [{ action: "create", args: ["Robin", undefined] }]);
  await dialog.unmount();
});

test("an older server's first-invite answer has no yourName: People still opens and the step does not ask", async () => {
  const { firstInviteState } = await import("./people-model.ts");
  const parsed = firstInviteState.safeParse({ invitingAllowed: true, hasOutsideAddress: true, signInName: "sam" });
  assert.ok(parsed.success, "the answer is accepted");
  sent.length = 0;
  const dialog = await renderInvite(parsed.data);
  await dialog.click("Invite someone");
  assert.equal(dialog.yourNameBox(), null);
  await dialog.type("invite-person-name", "Robin");
  await dialog.submit("Make invite link");
  assert.deepEqual(sent, [{ action: "create", args: ["Robin", undefined] }]);
  await dialog.unmount();
});
