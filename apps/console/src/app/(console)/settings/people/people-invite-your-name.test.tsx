// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The invite step's "Your name" part, through the real dialog and the real actions; only the server's answers are
 * stubbed. The name is saved only while the admin still has none (the server's `onlyIfUnnamed`), so a name chosen in
 * another tab since the dialog opened stays and the dialog says which name invitations show. Once that part is done,
 * the dialog stops asking and the account menu reads the account again, even when the rest of the step failed.
 */

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

// One window for the file, installed before the dialog library loads: it reads the browser globals when it is first imported.
const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true,
  url: "https://console.example.test/settings/people",
});
const globals: Record<string, unknown> = { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
for (const name of Object.getOwnPropertyNames(dom.window)) {
  if (!(name in globalThis) && !(name in globals)) globals[name] = (dom.window as unknown as Record<string, unknown>)[name];
}
// Node has its own FormData, which cannot read a form from this window.
globals.FormData = dom.window.FormData;
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}
const doc = dom.window.document;

/** What reached the server, in order: the name save (by fetch) and the people requests. */
const requested: { path: string; body: unknown }[] = [];
const answers: Record<string, () => Response> = {};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" }, status });

mock.module("next/navigation", {
  exports: {
    usePathname: () => "/settings/people",
    useRouter: () => ({ prefetch: () => undefined, push: () => undefined, refresh: () => undefined }),
    useSearchParams: () => new URLSearchParams(),
  },
});
mock.module("next/cache", { exports: { revalidatePath: () => undefined } });
mock.module("../../lib/dashboard-access.ts", { exports: { requireDashboardAccess: async () => undefined } });
mock.module("../../lib/login-redirect.ts", { exports: { redirectToOwnerLogin: async () => undefined } });
mock.module("../../lib/owner-token.ts", {
  exports: {
    getAsInternalUrl: () => "http://reference.invalid",
    toReferencePublicUrl: (value: string) => value,
    withOwnerSessionCookie: async (init: RequestInit) => init,
  },
});
mock.module("./people-data.ts", {
  exports: {
    peopleInviteTarget: async () => ({ kind: "server", outside: true }),
    requestPeople: async (path: string, body?: object) => {
      requested.push({ path, body });
      return answers[path]?.() ?? new Response(null, { status: 500 });
    },
  },
});
mock.module("../owner-password-first-setup-actions.ts", {
  exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module("../password-gate.ts", { exports: { usePasswordWindow: () => ({ openWindow: async () => ({ ok: true }) }) } });
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input)).pathname;
  requested.push({ path, body: JSON.parse(String(init?.body ?? "null")) });
  return answers[path]?.() ?? new Response(null, { status: 500 });
};

let rechecks = 0;
dom.window.addEventListener("pdpp:owner-account-recheck", () => {
  rechecks += 1;
});

/** The dialog for an admin with no name who already passed the check: the step asks "Your name" and the person's name. */
async function openUnnamedInviteStep() {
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
        state={{ hasOutsideAddress: true, invitingAllowed: true, signInName: "sam", yourName: null }}
      />,
    ),
  );
  const opener = [...doc.querySelectorAll("button")].find((button) => button.textContent === "Invite someone");
  assert.ok(opener);
  await act(async () => opener.click());
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
  assert.ok(setValue);
  const type = async (id: string, value: string) => {
    const input = doc.getElementById(id);
    assert.ok(input instanceof dom.window.HTMLInputElement, `#${id} is a text box`);
    await act(async () => {
      setValue.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const asksYourName = () => doc.getElementById("invite-your-name") !== null;
  const alert = () => doc.querySelector('[role="alert"]')?.textContent ?? "";
  /** Send the step and let the actions answer: zero-delay turns until the dialog stops being busy. */
  const send = async () => {
    const button = [...doc.querySelectorAll("button")].find((candidate) => candidate.textContent === "Make invite link");
    const form = button?.closest("form");
    assert.ok(button && form, "the invite form");
    const before = requested.length;
    await act(async () => form.requestSubmit(button));
    for (let turn = 0; turn < 50 && (requested.length === before || button.disabled); turn += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  };
  return { asksYourName, alert, send, type, unmount: () => act(async () => root.unmount()) };
}

test("a name chosen in another tab since the dialog opened stays, and the dialog says which name invitations show", async () => {
  requested.length = 0;
  rechecks = 0;
  answers["/owner/me/name"] = () =>
    json(409, {
      error: { code: "name_already_chosen", message: 'Your name is already saved as "Ada Lovelace". Invitations show that name.' },
    });
  answers["/owner/people/invites"] = () => json(201, { link: "https://dc.example.test/owner/invite#token=t", hasOutsideAddress: true });
  const dialog = await openUnnamedInviteStep();
  try {
    assert.ok(dialog.asksYourName(), "the step asks for Your name");
    await dialog.type("invite-your-name", "Ada");
    await dialog.type("invite-person-name", "Robin");
    await dialog.send();
    assert.deepEqual(requested, [{ path: "/owner/me/name", body: { name: "Ada", onlyIfUnnamed: true } }], "no invitation yet");
    assert.equal(dialog.alert(), 'Your name is already saved as "Ada Lovelace". Invitations show that name.');
    assert.equal(dialog.asksYourName(), false, "the dialog stops asking");
    assert.equal(rechecks, 1, "the account menu reads the account again");

    // Sending again makes the invitation under the saved name, without another name save.
    await dialog.send();
    assert.deepEqual(requested.slice(1), [{ path: "/owner/people/invites", body: { name: "Robin" } }]);
  } finally {
    await dialog.unmount();
  }
});

test("a saved name stays saved when the rest of the step fails: no second ask, and the account menu updates", async () => {
  requested.length = 0;
  rechecks = 0;
  answers["/owner/me/name"] = () => new Response(null, { status: 204 });
  answers["/owner/people/invites"] = () =>
    json(503, { error: { code: "people_busy", message: "Could not create an invitation. Try again." } });
  const dialog = await openUnnamedInviteStep();
  try {
    await dialog.type("invite-your-name", "Ada");
    await dialog.type("invite-person-name", "Robin");
    await dialog.send();
    assert.deepEqual(requested, [
      { path: "/owner/me/name", body: { name: "Ada", onlyIfUnnamed: true } },
      { path: "/owner/people/invites", body: { name: "Robin" } },
    ]);
    assert.equal(dialog.alert(), "Could not create an invitation. Try again.");
    assert.equal(dialog.asksYourName(), false, "the saved name is not asked for again");
    assert.equal(rechecks, 1, "the account menu reads the account again");

    await dialog.send();
    assert.deepEqual(requested.slice(2), [{ path: "/owner/people/invites", body: { name: "Robin" } }]);
  } finally {
    await dialog.unmount();
  }
});
