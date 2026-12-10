// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * On a phone, every People confirmation and invite step is one bottom sheet over one dimmed page:
 * the invite steps, the Pause and Remove confirmations, and the sign-in help link. "Before you invite
 * someone" is its own page in the People stream, not a dialog.
 * jsdom applies no CSS, so these tests pin the declared mode and the shared backdrop; the narrow-screen
 * rule itself is pinned in the brand-react dialog test, and the picture is judged in the phone scenes.
 */

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { PeopleRosterModel } from "./people-model.ts";

// One window for the file, installed before the dialog library loads: it reads the browser globals when it is first imported.
const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/settings/people" });
const globals: Record<string, unknown> = { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
for (const name of Object.getOwnPropertyNames(dom.window)) {
  if (!(name in globalThis) && !(name in globals)) globals[name] = (dom.window as unknown as Record<string, unknown>)[name];
}
// Node has its own FormData, which cannot read a form from this window.
globals.FormData = dom.window.FormData;
for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
const doc = dom.window.document;

mock.module("next/navigation", {
  exports: { usePathname: () => "/settings/people", useRouter: () => ({ refresh: () => undefined }), useSearchParams: () => new URLSearchParams() },
});
mock.module("next/link", { defaultExport: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> });
mock.module(new URL("./people-actions.ts", import.meta.url).href, {
  namedExports: {
    checkFirstInvite: async () => ({ ok: false, message: "unused" }),
    createInvite: async () => ({ ok: true, link: "https://home.example.net/invite#token=abc" }),
  },
});
mock.module(new URL("../owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module("../password-gate.ts", { exports: { usePasswordWindow: () => ({ openWindow: async () => ({ ok: true }) }) } });

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 30))));

/** The one popup that is open, and whether the shared backdrop sits beside it in the same portal. */
function openSheet() {
  const popups = doc.querySelectorAll('[data-slot="dialog-popup"]');
  assert.equal(popups.length, 1, "exactly one modal is open");
  const popup = popups[0] as HTMLElement;
  const backdrop = popup.parentElement?.querySelector(':scope > [data-slot="dialog-backdrop"]');
  return { popup, backdrop };
}

function assertSharedPhoneSheet(label: string) {
  const { popup, backdrop } = openSheet();
  assert.ok(backdrop, `${label}: the page is dimmed by the shared backdrop`);
  assert.ok(popup.classList.contains("pdpp-dialog"), `${label}: it is the shared dialog`);
  assert.ok(popup.classList.contains("pdpp-dialog--sheet"), `${label}: it takes the shared phone sheet mode`);
}

async function mountInvite() {
  const { PeopleInvite } = await import("./people-invite.tsx");
  doc.body.innerHTML = '<div id="root"></div>';
  const root = createRoot(doc.getElementById("root") as HTMLElement);
  await act(async () =>
    root.render(<PeopleInvite canInvite desktop={false} invitingAllowed inviterId="per_admin" outside startOpen={false} />)
  );
  const trigger = [...doc.querySelectorAll("button")].find((button) => button.textContent === "Invite someone");
  assert.ok(trigger);
  await act(async () => trigger.click());
  await settle();
  return { root, trigger };
}

test("the invite name step and the made link are the same phone sheet, and Done closes it returning focus to the trigger", async () => {
  const { root, trigger } = await mountInvite();
  assertSharedPhoneSheet("invite name step");
  const input = doc.querySelector<HTMLInputElement>("#invite-person-name");
  assert.ok(input, "the name step is open");
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
  assert.ok(setValue);
  await act(async () => {
    setValue.call(input, "Maya Rivera");
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  const form = input.closest("form");
  assert.ok(form);
  await act(async () => form.requestSubmit());
  await settle();
  // The link step names the person by first name ("Invite Maya").
  assert.ok(doc.body.textContent?.includes("Invite MayaSend it only to Maya."), doc.body.textContent ?? "");
  assertSharedPhoneSheet("invite-link");
  const done = [...doc.querySelectorAll("button")].find((b) => b.textContent === "Done");
  assert.ok(done);
  await act(async () => done.click());
  await settle();
  assert.equal(doc.querySelectorAll('[data-slot="dialog-popup"]').length, 0, "Done closes the sheet");
  assert.equal(doc.activeElement, trigger, "focus returns to the button that opened the sheet");
  await act(async () => root.unmount());
});

const roster: PeopleRosterModel = {
  now: 1_000_000,
  people: [
    { id: "owner", current: true, canHelpSignIn: false, canRestore: false, name: "Sam Rivera", signInName: "sam", signInContact: null, signInMethod: "Password", role: "admin", state: "active", storageBytes: 1 },
    { id: "maya", current: false, canHelpSignIn: true, canRestore: false, name: "Maya Rivera", signInName: "maya", signInContact: null, signInMethod: "Password", role: "person", state: "active", storageBytes: 1 },
  ],
  invites: [],
};

async function mountRoster(changes: string[], model: PeopleRosterModel = roster) {
  const { PeopleRoster } = await import("./people-roster.tsx");
  doc.body.innerHTML = '<div id="root"></div>';
  const root = createRoot(doc.getElementById("root") as HTMLElement);
  await act(async () =>
    root.render(
      <PeopleRoster
        cancelInvite={async () => ({ ok: true })}
        changePerson={async (id, change) => {
          changes.push(`${id}:${change}`);
          return { ok: true };
        }}
        helpSignIn={async () => ({ ok: true as const, expiresAt: 2_000_000, link: "https://home.example.net/owner/sign-in-help#token=abc", onPersonsAddress: true })}
        inviteAction={<button type="button">Invite someone</button>}
        inviteOffered
        roster={model}
      />
    )
  );
  return root;
}

async function chooseFromMenu(choice: string, name = "Maya Rivera") {
  const menu = doc.querySelector(`button[aria-label="More actions for ${name}"]`) as HTMLElement | null;
  assert.ok(menu);
  await act(async () => {
    menu.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
    menu.click();
  });
  await settle();
  const item = [...doc.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent === choice) as HTMLElement | undefined;
  assert.ok(item, `the ${choice} menu item is there`);
  await act(async () => item.click());
  await settle();
}

test("Invite someone leads to the before-invite page until the check has passed, with no sheet", async () => {
  const { PeopleInvite } = await import("./people-invite.tsx");
  doc.body.innerHTML = '<div id="root"></div>';
  const root = createRoot(doc.getElementById("root") as HTMLElement);
  await act(async () =>
    root.render(<PeopleInvite canInvite desktop={false} invitingAllowed={false} inviterId="per_admin" outside startOpen={false} />)
  );
  const link = [...doc.querySelectorAll("a")].find((a) => a.textContent === "Invite someone");
  assert.ok(link, "Invite someone is a link");
  assert.equal(doc.querySelectorAll('[data-slot="dialog-popup"]').length, 0);
  await act(async () => root.unmount());
});

test("the sign-in help link is the shared phone sheet; Done closes it", async () => {
  const root = await mountRoster([]);
  await chooseFromMenu("Help Maya Rivera sign in again");
  assertSharedPhoneSheet("sign-in help link");
  const done = [...doc.querySelectorAll("button")].find((b) => b.textContent === "Done");
  assert.ok(done);
  await act(async () => done.click());
  await settle();
  assert.equal(doc.querySelectorAll('[data-slot="dialog-popup"]').length, 0, "Done closes the sheet");
  await act(async () => root.unmount());
});

for (const choice of ["Pause", "Remove"] as const) {
  test(`${choice} confirmation is the shared phone sheet; Cancel closes it and nothing was changed`, async () => {
    const changes: string[] = [];
    const root = await mountRoster(changes);
    await chooseFromMenu(choice);
    assert.ok(doc.body.textContent?.includes(`${choice} Maya Rivera?`));
    assertSharedPhoneSheet(choice);
    const cancel = [...doc.querySelectorAll("button")].find((b) => b.textContent === "Cancel");
    assert.ok(cancel);
    await act(async () => cancel.click());
    await settle();
    assert.equal(doc.querySelectorAll('[data-slot="dialog-popup"]').length, 0, "Cancel closes the sheet");
    assert.deepEqual(changes, [], "cancelling changed nobody");
    await act(async () => root.unmount());
  });
}

// Sweep row 7: the scene showed another person changed after a dialog that named Maya. The dialog names the person and
// holds that person's id together, so the one pressed is the one named; this fails if the id and the name ever part.
const withJo: PeopleRosterModel = {
  ...roster,
  people: [
    ...roster.people,
    { id: "jo", current: false, canHelpSignIn: false, canRestore: false, name: "Jo Park", signInName: "jo", signInContact: null, signInMethod: "Password", role: "person", state: "active", storageBytes: 1 },
  ],
};

for (const [choice, change] of [["Pause", "pause"], ["Remove", "remove"]] as const) {
  for (const [name, id, other] of [["Maya Rivera", "maya", "jo"], ["Jo Park", "jo", "maya"]] as const) {
    test(`${choice} for ${name}: the dialog names ${name}, and confirming changes ${name} and nobody else`, async () => {
      const changes: string[] = [];
      const root = await mountRoster(changes, withJo);
      await chooseFromMenu(choice, name);
      assert.ok(doc.body.textContent?.includes(`${choice} ${name}?`));
      const confirm = [...doc.querySelectorAll("button")].find((b) => b.textContent === `${choice} ${name}`);
      assert.ok(confirm, `the dialog's button names ${name}`);
      await act(async () => confirm.click());
      await settle();
      assert.deepEqual(changes, [`${id}:${change}`], `only ${name} was changed, not ${other}`);
      await act(async () => root.unmount());
    });
  }
}

// base-ui draws no backdrop for a dialog that sits inside another dialog's root, and the app shell wraps every
// page in its navigation dialog. jsdom has no shell, so the DOM tests above cannot show the dim going missing;
// this pins that each caller asks for the backdrop outright, which is what puts the dim on the real page.
test("both callers force the shared backdrop, so the shell's own dialog cannot take the dim away", async () => {
  const { readFileSync } = await import("node:fs");
  for (const [file, backdrop, popup] of [
    ["./people-invite.tsx", "<IcDialogBackdrop forceRender />", '<IcDialogPopup presentation="sheet">'],
    ["./people-roster.tsx", "<DialogBackdrop forceRender />", '<DialogPopup presentation="sheet">'],
  ] as const) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(source.includes(`${backdrop}\n`) && source.includes(popup), `${file} declares the forced backdrop and the sheet`);
  }
});
