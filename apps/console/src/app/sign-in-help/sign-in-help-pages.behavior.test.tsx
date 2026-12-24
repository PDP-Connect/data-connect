// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The words a person reads about admin help, on the real pages, against a real server: the setting in
// Settings › My sign-in, and the page a help link opens when it is opened in another browser or at an
// address other than the one where help was turned on. Only the browser around the link page is a stand-in (JSDOM); its calls go to
// the real server with the cookie and the address that browser would send.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

Object.assign(globalThis, { React });
let cookie = "";
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({
      get: (name: string) => cookie.startsWith(`${name}=`) ? { name, value: cookie.slice(name.length + 1) } : undefined,
    }),
    headers: async () => new Headers({ host: "localhost" }),
  },
});

let words: typeof import("../(console)/settings/sign-in-help/sign-in-help-words.ts");

interface World {
  asUrl: string;
  rsUrl: string;
  backend: "sqlite" | "postgres";
  close(): Promise<void>;
  people: Record<"A" | "B", { sessionCookie: string }>;
}

/** The link page in a browser at `origin` holding `browserCookie`; its calls reach the real server. */
async function openLink(world: World, link: string, origin: string, browserCookie: string) {
  const dom = new JSDOM('<div id="root"></div>', { url: `${origin}/sign-in-help${new URL(link).hash}` });
  const serverFetch = globalThis.fetch;
  const inflight: Promise<Response>[] = [];
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, FormData: dom.window.FormData, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals, {
    // Each answer is read in full before the page gets it, so awaiting `inflight` means the page has its answer.
    fetch: (path: string, init: RequestInit) => {
      const answer = serverFetch(new URL(path, world.asUrl), {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Origin: origin, ...(browserCookie ? { Cookie: browserCookie } : {}) },
      }).then(async (response) => new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers }));
      inflight.push(answer);
      return answer;
    },
  });
  const container = dom.window.document.querySelector<HTMLElement>("#root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    const { SignInHelpFlow } = await import("./sign-in-help-flow.tsx");
    await act(async () => root.render(<SignInHelpFlow />));
    // The page's own signal: its "Checking your link…" status stays until the server's answer is drawn.
    const checking = () => container.querySelector('[role="status"]')?.textContent === "Checking your link…";
    for (let round = 0; round < 20 && checking(); round += 1) {
      await act(async () => {
        await Promise.allSettled(inflight);
        await new Promise((resolve) => setImmediate(resolve));
      });
    }
    assert.equal(checking(), false, "the page finished checking the link");
    return {
      text: container.textContent ?? "",
      actions: [...container.querySelectorAll("a, button")].map((action) => ({
        href: action.getAttribute("href"), label: action.textContent,
      })),
      hasPasswordField: container.querySelector('input[type="password"]') !== null,
    };
  } finally {
    await act(async () => root.unmount());
    for (const key of [...Object.keys(globals), "fetch"]) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
}

test("the admin-help words, on the real setting and link pages", async (t) => {
  words = await import("../(console)/settings/sign-in-help/sign-in-help-words.ts");
  const worldModule: string = "../../../../../reference-implementation/test/helpers/people/world.ts";
  const { startPeopleWorld, B_PASSWORD } = await import(worldModule) as {
    startPeopleWorld(opts: { appManagedPassword: true }): Promise<World>;
    B_PASSWORD: string;
  };
  const world = await startPeopleWorld({ appManagedPassword: true });
  t.after(() => world.close());
  t.diagnostic(`Admin-help pages exercised on ${world.backend}`);
  process.env.PDPP_AS_URL = world.asUrl;
  process.env.PDPP_RS_URL = world.rsUrl;
  const here = new URL(world.asUrl).origin;
  const post = (path: string, body: object, session: string) => fetch(new URL(path, world.asUrl), {
    method: "POST",
    body: JSON.stringify(body),
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: session, Origin: here },
  });

  const settingsText = async () => {
    cookie = world.people.B.sessionCookie;
    const { default: Password } = await import("../(console)/settings/password-and-sign-in/page.tsx");
    const page = await Password({}) as React.ReactElement<{ children?: React.ReactNode }>;
    const markup = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never }, page.props.children));
    return new JSDOM(markup).window.document.body.textContent ?? "";
  };
  const ON_WITHOUT_CODE = "On. An admin can make a one-use link that lets you choose a new password. It works only in the browser where you turned this on, for whoever is using it. If the link is used, you see a notice the next time you sign in.";
  const ON_WITH_CODE = "On. An admin can make a one-use link that lets you choose a new password. It works only in the browser where you turned this on, for whoever is using it. Anywhere else, use your recovery code. If the link is used, you see a notice the next time you sign in.";

  await t.test("before help is on, Settings says what it does and to turn it on only in a browser that is yours alone", async () => {
    const text = await settingsText();
    assert.ok(text.includes("If you lose your password, an admin can make a one-use link that lets you choose a new one. The link works only in this browser, for whoever is using it. Turn this on only in a browser that is yours alone."), text.slice(0, 600));
    assert.ok(!/recovery code/i.test(text), "B has no recovery code, so the page does not name one");
  });

  const turnedOn = await post("/owner/sign-in-help", { on: true, currentPassword: B_PASSWORD }, world.people.B.sessionCookie);
  assert.equal(turnedOn.status, 204);
  const bBrowser = turnedOn.headers.getSetCookie().find((value) => value.startsWith("pdpp_sign_in_help_device_"))?.split(";", 1)[0];
  assert.ok(bBrowser);

  const roster = await (await fetch(new URL("/owner/people?view=management", world.asUrl), {
    headers: { Accept: "application/json", Cookie: world.people.A.sessionCookie },
  })).json() as { people: { id: string; signInName: string | null }[] };
  const b = roster.people.find((person) => person.signInName === "bea");
  assert.ok(b);
  const made = await post(`/owner/people/${encodeURIComponent(b.id)}/sign-in-help`, { answersAt: [here] }, world.people.A.sessionCookie);
  assert.equal(made.status, 201);
  const { link } = await made.json() as { link: string };


  // With no recovery code yet, the link pages point to the other ways back in, not to a code.
  const otherWays = [{ href: "/owner/recover", label: "Other ways back in" }];
  await t.test("with no recovery code yet, the link pages send the person to the other ways back in, never to a code", async () => {
    const elsewhere = await openLink(world, link, here, "");
    assert.ok(elsewhere.text.includes("This link works only in the browser where you turned on sign-in help. Open it there."), elsewhere.text);
    assert.ok(!elsewhere.text.includes("recovery code"), elsewhere.text);
    assert.deepEqual(elsewhere.actions, otherWays);
    const moved = await openLink(world, link, "https://a-new-address.example", bBrowser);
    assert.ok(moved.text.includes("This link works only at the address where you turned on sign-in help. Open it there."), moved.text);
    assert.ok(!moved.text.includes("recovery code"), moved.text);
    assert.deepEqual(moved.actions, otherWays);
  });

  await t.test("with help on, Settings shows the ruled On text, and sends to the recovery code only once one exists", async () => {
    const withoutCode = await settingsText();
    assert.ok(withoutCode.includes(ON_WITHOUT_CODE), withoutCode.slice(0, 600));
    assert.ok(!withoutCode.includes("use your recovery code"), "B has no recovery code yet");
    const made = await post("/owner/recovery-code", { currentPassword: B_PASSWORD }, world.people.B.sessionCookie);
    assert.ok(made.status < 400, `B makes a recovery code (${made.status})`);
    assert.ok((await settingsText()).includes(ON_WITH_CODE));
    const { settingOff } = words;
    assert.match(settingOff({ hasRecoveryCode: true }), /^Off\. Only your recovery code/);
  });

  const onlyRecovery = [{ href: "/owner/recover", label: words.LINK_USE_RECOVERY_CODE }];
  await t.test("opened in another browser: the ruled sentence and one way on, the recovery code", async () => {
    const page = await openLink(world, link, here, "");
    assert.ok(page.text.includes(words.LINK_OTHER_BROWSER), page.text);
    assert.equal(words.LINK_OTHER_BROWSER, "This link works only in the browser where you turned on sign-in help. Open it there, or use your recovery code.");
    assert.deepEqual(page.actions, onlyRecovery);
    assert.equal(page.hasPasswordField, false);
  });

  await t.test("opened at an address other than the one help was turned on at: the ruled sentence and one way on, the recovery code", async () => {
    const page = await openLink(world, link, "https://a-new-address.example", bBrowser);
    assert.ok(page.text.includes(words.LINK_ADDRESS_CHANGED), page.text);
    assert.equal(words.LINK_ADDRESS_CHANGED, "This link works only at the address where you turned on sign-in help. Open it there, or use your recovery code to sign in.");
    assert.deepEqual(page.actions, onlyRecovery);
    assert.equal(page.hasPasswordField, false);
  });

  await t.test("in B's own browser at B's address, the same link asks for the new password", async () => {
    const page = await openLink(world, link, here, bBrowser);
    assert.equal(page.hasPasswordField, true, page.text);
    assert.ok(!page.text.includes(words.LINK_OTHER_BROWSER) && !page.text.includes(words.LINK_ADDRESS_CHANGED));
  });
});
