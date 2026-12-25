// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { recordFetches } from "../lib/owner-token-admission.harness.ts";

Object.assign(globalThis, { React });

let cookie = "";
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({
      get: (name: string) => cookie.startsWith(`${name}=`)
        ? { name, value: cookie.slice(name.length + 1) }
        : undefined,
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

const pages = [
  ["/settings/people", () => import("./people/page.tsx")],
  ["/settings/storage", () => import("./storage/page.tsx")],
  ["/settings/data-source-updates", () => import("./data-source-updates/page.tsx")],
  ["/settings/how-people-sign-in", () => import("./how-people-sign-in/page.tsx")],
  ["/settings/remote-access", () => import("./remote-access/page.tsx")],
  ["/settings/troubleshooting", () => import("./troubleshooting/page.tsx")],
  ["/server-checks/technical", () => import("../server-checks/technical/page.tsx")],
  ["/server-checks/sign-in-apps-for-data-sources", () => import("../server-checks/sign-in-apps-for-data-sources/page.tsx")],
  ["/server-checks/access-for-scripts-and-tools/technical", () => import("../server-checks/access-for-scripts-and-tools/technical/page.tsx")],
] as const;

async function openPage(load: typeof pages[number][1]) {
  const { default: Page } = await load();
  return Page({ searchParams: Promise.resolve({}) });
}

type Row = { group: string; connectorKey: string };
type ListModel = { blocked: Row[]; rows: Row[] };
type AddSourceList = { completeModel?: Promise<{ kind: string; model?: ListModel }>; model: ListModel };

/** What the Add data page hands its list: the model it shows first, and the one that follows when the install status settles. */
function addSourceList(page: React.ReactNode, boundary: unknown): AddSourceList {
  const found: AddSourceList[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!React.isValidElement(node)) return;
    const props = node.props as { children?: unknown } & Partial<AddSourceList>;
    if (node.type === boundary && props.model) found.push({ completeModel: props.completeModel, model: props.model });
    visit(props.children);
  };
  visit(page);
  const [list, ...more] = found;
  assert.ok(list && more.length === 0, "the page renders one list");
  return list;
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
  const first = await post("/owner/people/first-invite", { name: "Ada", signInName: "ada" }, admin);
  assert.equal(first.status, 200);
  assert.equal((await first.json() as { invitingAllowed: boolean }).invitingAllowed, true);
  cookie = admin;
  for (const [, load] of pages.slice(0, 4)) {
    assert.ok(React.isValidElement(await openPage(load)), "the sole signed-in admin can open this page");
  }
  const invite = await post("/owner/people/invites", { name: "Bea" }, admin);
  assert.equal(invite.status, 201);
  const { link } = await invite.json() as { link: string };
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
  assert.ok(token);
  const accepted = await post("/owner/invite/accept", {
    token, signInName: "bea", password: "a password specific to the invited person",
  });
  assert.equal(accepted.status, 201);
  const member = accepted.headers.getSetCookie()
    .find((entry) => entry.startsWith("pdpp_owner_session="))?.split(";", 1)[0];
  assert.ok(member);

  await t.test("the real early-feature routes allow a member to read, not write; an admin write is visible in the other session", async () => {
    const { readEarlyFeatures, saveEarlyFeature } = await import("../lib/ref-client.ts");
    cookie = member;
    assert.equal((await readEarlyFeatures())?.developmentSources, false);
    await assert.rejects(saveEarlyFeature("developmentSources", true), { status: 403 });
    assert.equal((await readEarlyFeatures())?.developmentSources, false);
    cookie = admin;
    assert.equal((await saveEarlyFeature("developmentSources", true)).developmentSources, true);
    cookie = member;
    assert.equal((await readEarlyFeatures())?.developmentSources, true);
    cookie = admin;
    await saveEarlyFeature("developmentSources", false);
  });
  await t.test("Add a data source offers sources set up on this computer to the admin only", async () => {
    const { default: AddSource } = await import("../data-sources/add/page.tsx");
    const { ADD_SOURCE_COPY } = await import("../sources/add/add-source-list-model.ts");
    const { AddSourceStatusBoundary } = await import("../sources/add/add-source-status-boundary.tsx");
    const draw = async () => {
      const page = await AddSource({ searchParams: Promise.resolve({}) }) as React.ReactElement<{ children?: React.ReactNode }>;
      // The list is drawn before the install status has settled. Wait for it: its last reads must not end in the next test's recording.
      await addSourceList(page, AddSourceStatusBoundary).completeModel;
      return renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never }, page.props.children));
    };
    cookie = admin;
    assert.ok((await draw()).includes(ADD_SOURCE_COPY.computerSetupNote), "the admin is offered this computer's sources");
    cookie = member;
    const fetches = recordFetches();
    try {
      const markup = await draw();
      assert.match(markup, /Add a data source/);
      assert.ok(!markup.includes(ADD_SOURCE_COPY.computerSetupNote), "the invited person is not");
      assert.ok(fetches.calls.some((url) => new URL(url).pathname === "/owner/sessions"), "from the server's answer about the caller");
    } finally {
      fetches.restore();
    }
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

  await t.test("Settings, For developers and Troubleshooting, read with the invited person's own session, hide the server rows", async () => {
    const render = async (session: string, load: () => Promise<{ default: (props: { searchParams: Promise<object> }) => Promise<React.ReactElement> }>) => {
      cookie = session;
      const { default: Page } = await load();
      return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
    };
    const settings = () => import("./page.tsx");
    const developers = () => import("./for-developers/page.tsx") as never;
    const troubleshooting = () => import("./troubleshooting/page.tsx") as never;

    const memberSettings = await render(member, settings);
    assert.doesNotMatch(memberSettings, /href="\/settings\/data-source-updates"/u);
    assert.doesNotMatch(memberSettings, /How people sign in/);
    assert.match(memberSettings, /For developers/);
    assert.match(memberSettings, /Only a server admin can change these settings/);
    assert.doesNotMatch(memberSettings, /Troubleshooting/);
    const adminSettings = await render(admin, settings);
    assert.match(adminSettings, /href="\/settings\/data-source-updates"/u);
    assert.match(adminSettings, /How people sign in/);
    assert.match(adminSettings, /Troubleshooting/);

    const memberDevelopers = await render(member, developers);
    assert.doesNotMatch(memberDevelopers, /Troubleshooting/);
    assert.doesNotMatch(memberDevelopers, /Sign-in apps for data sources/);
    assert.match(memberDevelopers, /Webhooks/);
    const adminDevelopers = await render(admin, developers);
    assert.doesNotMatch(adminDevelopers, /Troubleshooting/);
    assert.match(adminDevelopers, /Sign-in apps for data sources/);

    // The person they invited gets Page not found from the pages list above; the admin gets the one page.
    const adminTroubleshooting = await render(admin, troubleshooting);
    for (const group of ["What is running", "Remote access", "Measuring and rebuilding"]) assert.match(adminTroubleshooting, new RegExp(group));
  });

  // Add a data source opens for both; only what it lists differs.
  await t.test("/data-sources/add", async () => {
    const { default: AddPage } = await import("../data-sources/add/page.tsx");
    const { AddSourceStatusBoundary } = await import("../sources/add/add-source-status-boundary.tsx");
    // The services the page hands its list, offered or not: the page's own catalog read and role read, against the
    // real server. Offered and not offered together, because whether a service's package is confirmed can differ
    // between two catalog reads (a bounded read that runs out of time keeps the service offered). The page hands
    // its list to the status boundary: the first read's list, and the list once install status settles, when it
    // is still on its way. Both are checked, as either can be the one shown.
    const rowsFor = async (session: string) => {
      cookie = session;
      const list = addSourceList(await AddPage({ searchParams: Promise.resolve({}) }), AddSourceStatusBoundary);
      const settled = await list.completeModel;
      const models = settled?.kind === "ready" && settled.model ? [list.model, settled.model] : [list.model];
      const rows = new Map<string, Row>();
      for (const model of models) for (const row of [...model.rows, ...model.blocked]) rows.set(`${row.group}:${row.connectorKey}`, row);
      return [...rows.values()];
    };
    const adminRows = await rowsFor(admin);
    const memberRows = await rowsFor(member);
    assert.ok(adminRows.some((row) => row.group === "computer"), "the admin is offered a service set up on this computer");
    assert.ok(memberRows.length > 0, "the invited person is offered services");
    assert.deepEqual(memberRows.filter((row) => row.group === "computer"), [], "the invited person is offered none set up on this computer");
    assert.deepEqual(
      memberRows.map((row) => row.connectorKey).sort(),
      adminRows.filter((row) => row.group !== "computer").map((row) => row.connectorKey).sort(),
      "and every other service the admin is offered",
    );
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
