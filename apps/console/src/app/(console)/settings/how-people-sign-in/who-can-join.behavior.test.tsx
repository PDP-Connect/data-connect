// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
// The not-ready reason links to People; the router behind a real link is not part of what these tests read.
mock.module("next/link", { defaultExport: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> });

type Respond = (path: string, init: RequestInit) => Response;

const admission = {
  revision: "rev-1",
  label: "Hearth",
  rule: { kind: "invite" },
  groupsClaim: "groups",
  groupsSent: "sent",
  seenGroups: ["family", "friends"],
  turnedAway: [{ name: "Alex Kim", reason: "not_in_group", groups: ["family"], at: "2026-12-08T12:00:00.000Z" }],
  notLetBack: [{ id: "sub-jo", name: "Jo Rivera", removedAt: "2026-12-07T12:00:00.000Z" }],
  joiningReady: true,
};

async function withSection(respond: Respond, check: (root: HTMLElement) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example.test/settings/how-people-sign-in" });
  const globals = {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    fetch: (path: string, init: RequestInit) => {
      assert.equal(init.credentials, "same-origin");
      return Promise.resolve(respond(path, init));
    },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  // react-dom decides at load time whether the DOM supports input events, so it loads after the globals.
  const { createRoot } = await import("react-dom/client");
  const { WhoCanJoin } = await import("./who-can-join.tsx");
  const container = dom.window.document.querySelector<HTMLElement>("#root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<WhoCanJoin />));
    await check(container);
  } finally {
    await act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
}

function radio(root: HTMLElement, label: string): HTMLInputElement {
  const found = [...root.querySelectorAll("label")].find((item) => item.textContent === label)?.querySelector("input");
  assert.ok(found, `Expected the choice ${label}`);
  return found as HTMLInputElement;
}

function button(root: HTMLElement, label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")].find((item) => item.textContent === label);
  assert.ok(found, `Expected the button ${label}`);
  return found;
}

async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new input.ownerDocument.defaultView!.Event("input", { bubbles: true }));
  });
}

test("three choices, the standing sentence, who was turned away and who is not let back in", async () => {
  await withSection(
    () => Response.json(admission),
    async (root) => {
      assert.equal(radio(root, "Only people I invite").checked, true);
      assert.equal(radio(root, "People in a group at Hearth").disabled, false);
      assert.equal(radio(root, "Anyone Hearth lets in").checked, false);
      assert.equal(root.querySelector('a[href="/settings/people"]')?.textContent, "People");
      const text = root.textContent ?? "";
      assert.match(text, /People who already have a DataConnect here keep it\. To end someone’s access, pause or remove them in People\./u);
      // Each is a row: the name, then when (the shared date words: the year only when it is not this one) and why. The date's no-break spaces read as plain ones here.
      const row = (name: string) =>
        [...root.querySelectorAll(".rr-g-row")].find((item) => item.textContent?.includes(name))?.textContent?.replaceAll("\u00a0", " ") ?? "";
      assert.match(row("Alex Kim"), /Dec 8(, 2026)? · not in family/u);
      assert.match(row("Jo Rivera"), /Dec 7(, 2026)?/u);
      assert.ok(button(root, "Allow again"));
    }
  );
});

test("when the service sends no groups, the group choice is unavailable and says why", async () => {
  await withSection(
    () => Response.json({ ...admission, groupsSent: "not_sent", turnedAway: [], notLetBack: [] }),
    async (root) => {
      assert.equal(radio(root, "People in a group at Hearth").disabled, true);
      assert.match(root.textContent ?? "", /Hearth sent no groups DataConnect could read when you last signed in with it\./u);
      assert.match(root.textContent ?? "", /Nobody in the last 7 days\./u);
    }
  );
});

test("anyone needs a second press on a button that says what it does", async () => {
  const saved: unknown[] = [];
  await withSection(
    (path, init) => {
      if (path === "/owner/provider/admission" && init.method === "POST") {
        saved.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      if (path === "/owner/provider/admission/preview") {
        return Response.json({ preview: { you: null, joins: [], not: [], unknown: [] }, suggestions: [] });
      }
      return Response.json(admission);
    },
    async (root) => {
      await act(async () => radio(root, "Anyone Hearth lets in").click());
      assert.match(root.textContent ?? "", /Everyone who can sign in to Hearth can join, unless you limit DataConnect to certain people in Hearth itself\./u);
      await act(async () => button(root, "Save").click());
      assert.deepEqual(saved, [], "the first press only asks");
      await act(async () => button(root, "Let anyone from Hearth join").click());
      assert.deepEqual(saved, [{ revision: "rev-1", groupsClaim: "groups", rule: "anyone", confirmAnyone: true }]);
    }
  );
});

test("typed group names get the server's preview and a Did you mean for a near miss", async () => {
  const previews: unknown[] = [];
  await withSection(
    (path, init) => {
      if (path === "/owner/provider/admission/preview") {
        const body = JSON.parse(String(init.body)) as { groups: string[] };
        previews.push(body);
        return Response.json({
          preview: { you: "joins", joins: ["Maya"], not: ["Alex"], unknown: [] },
          suggestions: body.groups.includes("/Family") ? [{ typed: "/Family", seen: "family" }] : [],
        });
      }
      return Response.json(admission);
    },
    async (root) => {
      await act(async () => radio(root, "People in a group at Hearth").click());
      const input = root.querySelector<HTMLInputElement>("#who-can-join-groups");
      assert.ok(input);
      await type(input, "/Family");
      assert.deepEqual(previews.at(-1), { rule: "groups", groups: ["/Family"], groupsClaim: "groups" });
      const text = root.textContent ?? "";
      assert.match(text, /You are in \/Family\./u);
      assert.match(text, /Maya is in \/Family\./u);
      assert.match(text, /Alex is not\./u);
      await act(async () => button(root, "Did you mean family?").click());
      assert.equal(input.value, "family");
    }
  );
});

test("before the owner's check under People, only invitations are open, and the section says what to do first", async () => {
  await withSection(
    () => Response.json({ ...admission, joiningReady: false }),
    async (root) => {
      assert.equal(radio(root, "Only people I invite").disabled, false);
      assert.equal(radio(root, "People in a group at Hearth").disabled, true);
      assert.equal(radio(root, "Anyone Hearth lets in").disabled, true);
      // The closed choices also look closed, and the open one does not.
      assert.doesNotMatch(radio(root, "Only people I invite").closest("label")?.className ?? "", /opacity-60/u);
      assert.match(radio(root, "People in a group at Hearth").closest("label")?.className ?? "", /opacity-60/u);
      assert.match(radio(root, "Anyone Hearth lets in").closest("label")?.className ?? "", /opacity-60/u);
      // The reason sits directly under the group, with the way to People.
      const reason = root.querySelector("#who-can-join-not-ready");
      assert.ok(reason);
      const group = root.querySelector("fieldset");
      assert.ok(group?.lastElementChild === reason, "the reason comes after the choices inside the group");
      assert.equal(group.getAttribute("aria-describedby"), reason.id);
      assert.match(reason.textContent ?? "", /You can choose these after you invite your first person\./u);
      const link = reason.querySelector('a[href="/settings/people"]');
      assert.equal(link?.textContent, "Go to People");
    }
  );
});

test("a new claim name sends the preview for that name, and groups under it are not known until a sign-in", async () => {
  const previews: unknown[] = [];
  await withSection(
    (path, init) => {
      if (path === "/owner/provider/admission/preview") {
        previews.push(JSON.parse(String(init.body)));
        return Response.json({ preview: { you: "unknown", joins: [], not: [], unknown: ["Maya"] }, suggestions: [] });
      }
      return Response.json({ ...admission, rule: { kind: "groups", groups: ["family"] } });
    },
    async (root) => {
      const claim = root.querySelector<HTMLInputElement>("#who-can-join-claim");
      assert.ok(claim);
      await type(claim, "roles");
      assert.deepEqual(previews.at(-1), { rule: "groups", groups: ["family"], groupsClaim: "roles" });
      assert.match(root.textContent ?? "", /Save this claim name, then sign out and sign in with Hearth once/u);
    }
  );
});

test("Allow again names the service the page showed", async () => {
  const sent: unknown[] = [];
  await withSection(
    (path, init) => {
      if (path === "/owner/provider/admission/allow-again") {
        sent.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      return Response.json(admission);
    },
    async (root) => {
      await act(async () => button(root, "Allow again").click());
      assert.deepEqual(sent, [{ id: "sub-jo", revision: "rev-1" }]);
    }
  );
});
