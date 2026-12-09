// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The first-invite check when the server answers that it could not finish in
 * time (HTTP 503 with Retry-After and its own "try again" words, from
 * test/people-fence-busy-routes.test.ts in the reference implementation). The
 * real action turns that answer into the dialog's message, and the sign-in name
 * the person typed is still in the field, ready to send again. A person action
 * gets its own words the same way.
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

const BUSY_BODY = {
  error: { code: "people_busy", message: "Couldn't turn on invitations. Try again." },
};
const requested: { path: string; body: unknown }[] = [];
let answer: () => Response = () => new Response(null, { status: 500 });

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
    peopleInviteTarget: async () => ({ kind: "unavailable" }),
    requestPeople: async (path: string, body?: object) => {
      requested.push({ path, body });
      return answer();
    },
  },
});
mock.module("../owner-password-first-setup-actions.ts", {
  exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module("../password-gate.ts", { exports: { usePasswordWindow: () => ({ openWindow: async () => ({ ok: true }) }) } });

function busy(): Response {
  return new Response(JSON.stringify(BUSY_BODY), {
    headers: { "Content-Type": "application/json", "Retry-After": "2" },
    status: 503,
  });
}

test("a person action gets its own try-again words from a busy answer", async () => {
  const { changePerson } = await import("./people-actions.ts");
  answer = () =>
    new Response(
      JSON.stringify({ error: { code: "people_busy", message: "Could not update this person. Try again." } }),
      { headers: { "Content-Type": "application/json", "Retry-After": "2" }, status: 503 },
    );
  assert.deepEqual(await changePerson("person_1", "pause"), {
    ok: false,
    message: "Could not update this person. Try again.",
  });
});

test("a busy answer to the first-invite check shows its words and keeps the typed sign-in name", async () => {
  const { PeopleInvite } = await import("./people-invite.tsx");
  answer = busy;
  requested.length = 0;
  doc.body.innerHTML = '<div id="root"></div>';
  const container = doc.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  try {
    await act(async () =>
      root.render(
        <PeopleInvite
          canInvite
          desktop={false}
          outside
          passwordSet
          state={{ hasOutsideAddress: true, invitingAllowed: false, signInName: null, yourName: "Ada" }}
        />,
      ),
    );
    const opener = [...doc.querySelectorAll("button")].find((button) => button.textContent === "Invite someone");
    assert.ok(opener);
    await act(async () => opener.click());
    await settle();
    const input = doc.querySelector<HTMLInputElement>("#invite-sign-in-name");
    assert.ok(input, "the check form is open");
    // Type the name the way a person does, so the field holds it.
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    assert.ok(setValue);
    await act(async () => {
      setValue.call(input, "ada");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const submit = [...doc.querySelectorAll("button")].find(
      (button) => button.textContent === "Check what is already here",
    );
    assert.ok(submit);
    const form = submit.closest("form");
    assert.ok(form);
    await act(async () => form.requestSubmit(submit));
    await settle();
    assert.deepEqual(
      requested.at(-1),
      { path: "/owner/people/first-invite", body: { signInName: "ada" } },
      `dialog: ${doc.body.textContent}`,
    );
    assert.equal(doc.querySelector('[role="alert"]')?.textContent, "Couldn't turn on invitations. Try again.");
    assert.equal(doc.querySelector<HTMLInputElement>("#invite-sign-in-name")?.value, "ada");
    assert.ok(
      [...doc.querySelectorAll("button")].some(
        (button) => button.textContent === "Check what is already here" && !button.disabled,
      ),
      "the person can send it again",
    );
  } finally {
    await act(async () => root.unmount());
  }
});
