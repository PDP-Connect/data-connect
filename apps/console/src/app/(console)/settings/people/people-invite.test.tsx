// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("next/navigation", {
  exports: { usePathname: () => "/settings/people", useRouter: () => ({ refresh: () => undefined }) },
});
mock.module("./people-actions.ts", { exports: { createInvite: async () => ({ ok: false, message: "unused" }) } });

async function render(invitingAllowed: boolean) {
  const { PeopleInvite } = await import("./people-invite.tsx");
  const { document } = new JSDOM(
    renderToStaticMarkup(<PeopleInvite
        canInvite
        desktop={false}
        invitingAllowed={invitingAllowed}
        knownInviteIds={[]}
        outside
        startOpen={false}
      />)
  ).window;
  return document;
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
