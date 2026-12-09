// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";

// What the Invite someone box says about the address a link would carry. One window for the file, installed
// before the dialog library loads: it reads the browser globals when it is first imported.
const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/settings/people" });
const globals: Record<string, unknown> = { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
for (const name of Object.getOwnPropertyNames(dom.window)) {
  if (!(name in globalThis) && !(name in globals)) globals[name] = (dom.window as unknown as Record<string, unknown>)[name];
}
for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });

mock.module("next/navigation", {
  namedExports: { usePathname: () => "/settings/people", useRouter: () => ({ refresh: () => undefined }), useSearchParams: () => new URLSearchParams() },
});
mock.module("next/link", {
  defaultExport: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
});
mock.module(new URL("./people-actions.ts", import.meta.url).href, {
  namedExports: { checkFirstInvite: async () => ({ ok: false, message: "unused" }), createInvite: async () => ({ ok: false, message: "unused" }) },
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
        invitingAllowed
        inviterId="per_admin"
        outside={props.outside}
        startOpen={false}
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

async function render(invitingAllowed: boolean) {
  const { PeopleInvite } = await import("./people-invite.tsx");
  const { document: page } = new JSDOM(
    renderToStaticMarkup(<PeopleInvite
        canInvite
        desktop={false}
        invitingAllowed={invitingAllowed}
        inviterId="per_admin"
        outside
        startOpen={false}
      />)
  ).window;
  return page;
}

test("Invite someone leads to the first-invite check until it has passed", async () => {
  const document = await render(false);
  const link = document.querySelector("a");
  assert.equal(link?.textContent, "Invite someone");
  assert.equal(link?.getAttribute("href"), "/settings/people/before-invite");
});

test("Invite someone opens the invitation dialog once the check has passed", async () => {
  const document = await render(true);
  assert.equal(document.querySelector("a"), null);
  assert.equal(document.querySelector("button")?.textContent, "Invite someone");
});

test("closing from the check drops only invite=1: other keys, repeated keys, their order, encoded values and the hash stay", async () => {
  const { withoutInviteParameter } = await import("./people-invite.tsx");
  assert.equal(withoutInviteParameter("https://home.example/settings/people?invite=1"), "/settings/people");
  assert.equal(
    withoutInviteParameter("https://home.example/settings/people?a=1&invite=1&b=x%20y&a=2#tab"),
    "/settings/people?a=1&b=x+y&a=2#tab"
  );
  assert.equal(withoutInviteParameter("https://home.example/settings/people?keep=1#only-hash"), "/settings/people?keep=1#only-hash");
});
