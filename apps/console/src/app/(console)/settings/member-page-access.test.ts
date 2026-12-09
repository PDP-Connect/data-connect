// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { recordFetches } from "../lib/owner-token-admission.harness.ts";

Object.assign(globalThis, { React });

/** The browser's Cookie header: "name=value" pairs joined by "; ". */
let cookie = "";
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({
      get: (name: string) => {
        const entry = cookie.split("; ").find((pair) => pair.startsWith(`${name}=`));
        return entry ? { name, value: entry.slice(name.length + 1) } : undefined;
      },
    }),
    headers: async () => new Headers({ host: "localhost" }),
  },
});

// The rendered pages below keep their real data reads and the caller's real session; only the shell and the
// interactive widgets, which need the browser runtime, are replaced by markers.
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
const widget = (path: string, exportName: string, marker: string) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports: { [exportName]: () => React.createElement("div", { "data-widget": marker }) } });
widget("./remote-access-setting.tsx", "RemoteAccessSetting", "remote-access");
widget("./desktop-pairing-setting.tsx", "DesktopPairingSetting", "desktop-pairing");
widget("./signed-in-sessions.tsx", "SignedInSessions", "owner-sessions");
widget("./owner-password-setting.tsx", "OwnerPasswordSetting", "owner-password");
widget("./desktop-settings-setting.tsx", "DesktopSettingsSetting", "desktop-settings");
widget("./developer-mode-setting.tsx", "DeveloperModeSetting", "developer-mode");

const pages = [
  ["/settings/people", () => import("./people/page.tsx")],
  ["/settings/data-source-updates", () => import("./data-source-updates/page.tsx")],
  ["/settings/how-people-sign-in", () => import("./how-people-sign-in/page.tsx")],
  ["/settings/remote-access", () => import("./remote-access/page.tsx")],
  ["/server-checks", () => import("../server-checks/page.tsx")],
  ["/server-checks/technical", () => import("../server-checks/technical/page.tsx")],
  ["/server-checks/sign-in-apps-for-data-sources", () => import("../server-checks/sign-in-apps-for-data-sources/page.tsx")],
  ["/server-checks/access-for-scripts-and-tools/technical", () => import("../server-checks/access-for-scripts-and-tools/technical/page.tsx")],
] as const;

async function openPage(load: typeof pages[number][1]) {
  const { default: Page } = await load();
  return Page({ searchParams: Promise.resolve({}) });
}

test("each server management page opens for the admin and answers Page not found to the person they invited", async (t) => {
  // Keep the reference server outside the console's TypeScript program, as in
  // owner-token-admission.harness.ts.
  const worldModule: string = "../../../../../../reference-implementation/test/helpers/people/world.ts";
  const { startPeopleWorld } = await import(worldModule) as {
    startPeopleWorld(opts: { soloOwner: true }): Promise<{
      asUrl: string;
      backend: "sqlite" | "postgres";
      rsUrl: string;
      close(): Promise<void>;
      people: { A: { sessionCookie: string } };
    }>;
  };
  const world = await startPeopleWorld({ soloOwner: true });
  t.after(() => world.close());
  assert.equal(world.backend, process.env.PDPP_TEST_POSTGRES_URL ? "postgres" : "sqlite");
  t.diagnostic(`Page guards exercised on ${world.backend}`);
  process.env.PDPP_AS_URL = world.asUrl;
  process.env.PDPP_RS_URL = world.rsUrl;

  const admin = world.people.A.sessionCookie;
  const post = (path: string, body: object, session?: string) =>
    fetch(new URL(path, world.asUrl), {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(session ? { Cookie: session } : {}),
      },
      redirect: "manual",
    });
  const first = await post("/owner/people/first-invite", { signInName: "ada" }, admin);
  assert.equal(first.status, 200);
  assert.equal((await first.json() as { invitingAllowed: boolean }).invitingAllowed, true);
  cookie = admin;
  for (const [, load] of pages.slice(0, 3)) {
    assert.ok(React.isValidElement(await openPage(load)), "the sole signed-in admin can open this page");
  }
  // The admin has no name of their own yet: an invitation, which shows who sent it, waits for one.
  const unnamed = await post("/owner/people/invites", { name: "Bea" }, admin);
  assert.equal(unnamed.status, 409);
  assert.equal((await unnamed.json() as { error: { code: string } }).error.code, "your_name_required");
  assert.equal((await post("/owner/me/name", { name: "Ada" }, admin)).status, 204);
  const invite = await post("/owner/people/invites", { name: "Bea" }, admin);
  assert.equal(invite.status, 201);
  const { link } = await invite.json() as { link: string };
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
  assert.ok(token);
  const preview = await post("/owner/invite/preview", { token });
  assert.equal(preview.status, 200);
  assert.equal((await preview.json() as { invitedBy: unknown }).invitedBy, "Ada", "the invitation names Ada");
  const accepted = await post("/owner/invite/accept", {
    token, signInName: "bea", password: "a password specific to the invited person",
  });
  assert.equal(accepted.status, 201);
  const member = accepted.headers.getSetCookie()
    .find((entry) => entry.startsWith("pdpp_owner_session="))?.split(";", 1)[0];
  assert.ok(member);

  await t.test("People and the account menu show the admin's own name; Admin is only the badge", async () => {
    // The browser holds the CSRF cookie the server minted on its first account read; the header's read forwards it.
    const account = await fetch(new URL("/owner/sessions?view=account", world.asUrl), {
      headers: { Accept: "application/json", Cookie: admin },
    });
    assert.equal(account.status, 200);
    const csrf = account.headers.getSetCookie().find((entry) => entry.startsWith("pdpp_owner_csrf="))?.split(";", 1)[0];
    assert.ok(csrf, "the server minted the browser's CSRF cookie");
    cookie = `${admin}; ${csrf}`;
    const { default: People } = await import("./people/page.tsx");
    // The roster's actions read the app router; the page itself is rendered as the server renders it.
    const people = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} as never },
      await People() as React.ReactElement));
    assert.match(people, />Ada<span[^>]*>Admin<\/span>/, "the admin's row: their name, then the role badge");
    assert.equal(people.match(/>Admin</g)?.length, 1, "Admin appears once, as the badge");

    const { readDashboardOwnerAccount } = await import("../lib/owner-account-scope.ts");
    const { payload, scope } = await readDashboardOwnerAccount();
    const { OwnerAccountProvider, OwnerAccountScopeBoundary, ShellAccountHeader } = await import("../components/shell-account.tsx");
    const header = renderToStaticMarkup(React.createElement(OwnerAccountScopeBoundary, { answer: payload, scope,
      children: React.createElement(OwnerAccountProvider, { children: React.createElement(ShellAccountHeader) }),
    }));
    assert.match(header, /Ada/);
    assert.doesNotMatch(header, /Admin|Account/);
  });

  const signInRequired = (error: { digest?: string }) =>
    Boolean(error.digest?.startsWith("NEXT_REDIRECT;") && error.digest.includes("/owner/login"));

  for (const [path, load] of pages) {
    await t.test(path, async () => {
      const open = () => openPage(load);
      cookie = member;
      const fetches = recordFetches();
      try {
        await assert.rejects(open, { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
        const paths = fetches.calls.map((url) => new URL(url).pathname);
        assert.ok(paths.includes("/owner/sessions"), "the console read the caller's role");
        assert.deepEqual(paths.filter((path) => path !== "/owner/session" && path !== "/owner/sessions"), []);
      } finally {
        fetches.restore();
      }
      cookie = "";
      await assert.rejects(open, signInRequired);
      cookie = admin;
      assert.ok(React.isValidElement(await open()));
    });
  }

  await t.test("Settings, For developers and Technical, read with the invited person's own session, hide the server rows", async () => {
    const render = async (session: string, load: () => Promise<{ default: (props: { searchParams: Promise<object> }) => Promise<React.ReactElement> }>) => {
      cookie = session;
      const { default: Page } = await load();
      return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
    };
    const settings = () => import("./page.tsx");
    const developers = () => import("./for-developers/page.tsx") as never;
    const technical = () => import("./technical/page.tsx") as never;

    const memberSettings = await render(member, settings);
    assert.doesNotMatch(memberSettings, /Data source updates/);
    assert.doesNotMatch(memberSettings, /How people sign in/);
    assert.match(memberSettings, /Tokens, webhooks and early features/);
    assert.doesNotMatch(memberSettings, /server checks/);
    const adminSettings = await render(admin, settings);
    assert.match(adminSettings, /Data source updates/);
    assert.match(adminSettings, /How people sign in/);
    assert.match(adminSettings, /Tokens, webhooks, server checks and early features/);

    const memberDevelopers = await render(member, developers);
    assert.doesNotMatch(memberDevelopers, /Server checks/);
    assert.doesNotMatch(memberDevelopers, /Sign-in apps for data sources/);
    assert.match(memberDevelopers, /Webhooks/);
    const adminDevelopers = await render(admin, developers);
    assert.match(adminDevelopers, /Server checks/);
    assert.match(adminDevelopers, /Sign-in apps for data sources/);

    const memberTechnical = await render(member, technical);
    assert.doesNotMatch(memberTechnical, /data-widget="remote-access"/);
    assert.match(memberTechnical, /Versions/);
    assert.match(await render(admin, technical), /data-widget="remote-access"/);
  });

  const roster = await fetch(new URL("/owner/people?view=management", world.asUrl), {
    headers: { Accept: "application/json", Cookie: admin },
  });
  assert.equal(roster.status, 200);
  const { people } = await roster.json() as { people: { id: string; signInName: string }[] };
  const person = people.find(({ signInName }) => signInName === "bea");
  assert.ok(person);
  for (const action of ["pause", "remove"]) {
    const changed = await post(`/owner/people/${person.id}/access`, { action }, admin);
    assert.equal(changed.status, 204);
    cookie = member;
    for (const [path, load] of pages) {
      await assert.rejects(() => openPage(load), signInRequired, `${action}: ${path}`);
    }
  }
});
