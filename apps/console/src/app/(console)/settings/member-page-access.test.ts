// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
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

  // Add a data source opens for both; only what it lists differs.
  await t.test("/data-sources/add", async () => {
    const { default: AddPage } = await import("../data-sources/add/page.tsx");
    const { AddSourceList } = await import("../sources/add/add-source-list.tsx");
    // The services the page hands its list, offered or not: the page's own catalog read and role read, against the
    // real server. Offered and not offered together, because whether a service's package is confirmed can differ
    // between two catalog reads (a bounded read that runs out of time keeps the service offered).
    const rowsFor = async (session: string) => {
      cookie = session;
      const found: { group: string; connectorKey: string }[][] = [];
      const visit = (node: unknown): void => {
        if (Array.isArray(node)) { node.forEach(visit); return; }
        if (!React.isValidElement(node)) return;
        type Row = { group: string; connectorKey: string };
        const props = node.props as { children?: unknown; model?: { blocked: Row[]; rows: Row[] } };
        if (node.type === AddSourceList && props.model) found.push([...props.model.rows, ...props.model.blocked]);
        visit(props.children);
      };
      visit(await AddPage({ searchParams: Promise.resolve({}) }));
      const [rows, ...more] = found;
      assert.ok(rows && more.length === 0, "the page renders one list");
      return rows;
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
